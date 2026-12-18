# Rétention du scratch des sessions

Date : 2026-12-18 — statut : approuvée par Thomas le 2026-12-18

Précisions apportées en écrivant le plan :
- Le SDK appelle `OnConnected` avant d'envoyer la réconciliation. Le premier
  inventaire part donc de `OnConnected`, sans attendre la réconciliation. L'ordre
  ne compte pas, puisque le verdict ne lit que les runs et les sessions.
- Garde-fou « job non terminé », révisé après la relecture finale :
  - Core ne désigne pas un Run archivé qui a encore un job non terminé dans sa
    propre base, qui fait foi ;
  - le backend garde le dossier d'un Run qui a un job en mémoire, ou dans lequel
    un job en cours d'une autre session travaille ;
  - l'état local n'est plus consulté. Un job annulé par Core pendant qu'il
    attendait le fournisseur y reste en WAITING_BACKEND pour toujours, et
    bloquerait le nettoyage.
- Core ne désigne pas non plus un Run dont le dossier contient le chemin d'un
  known directory lié à ce backend. Une session peut travailler dans un
  worktree rangé dans le scratch d'une autre.
- Le verdict est traité dans une goroutine, une suppression à la fois, pour qu'un
  gros dossier ne bloque pas le flux de contrôle.
- Décision de Thomas pendant l'implémentation : un Run inconnu de Core n'est
  supprimé que si Core a gardé la trace de sa suppression (voir « Core »).
- Garde-fous ajoutés à la relecture : le backend refuse un Run qui est un lien
  ou un point de montage, et ne supprime rien qui traverse un point de montage.
- `git worktree prune` est remplacé par la suppression de la seule entrée
  administrative du worktree supprimé. Prune retirait aussi les entrées
  d'autres worktrees du clone, sans rapport mais absents pour un temps
  (disque démonté), et perdait leur index et leur HEAD.

## Intention

`~/.threavia` fait 20 Go, entièrement dans `claude/scratch`, et `/home` est
plein à 96 % (7,9 Go libres). Le scratch d'un Run doit vivre aussi longtemps que
sa session sert encore. Il doit disparaître quand la session est supprimée, ou
une semaine après son archivage.

Le scratch est le brouillon de l'agent : worktrees, logs, binaires, caches Go,
copies des pièces jointes, config MCP. L'historique n'y est pas : messages,
artefacts et pièces jointes vivent dans Core (Postgres, Garage). Supprimer un
scratch n'empêche donc jamais de relire une session, archivée ou non. On perd
seulement les fichiers de travail de l'agent, si la session reprend.

## Constat

- Une rétention existe déjà : `SweepScratch`
  (`internal/backends/shared/runner/prompt.go:208`), appelée par les runners
  Claude (`claude.go:196`) et Codex/Ollama (`codex.go:134`). Elle supprime les
  dossiers dont la date de modification a plus de 7 jours. Elle a trois défauts :
  1. elle ne tourne qu'au démarrage du backend. Ce backend tourne depuis le
     11/12, et 28 dossiers (~13 Go) attendent ;
  2. `os.RemoveAll` échoue sur les dossiers en lecture seule : cache de modules
     Go, `kubectl` téléchargé par paas-sdev. Trois dossiers (~2 Go, d'octobre et
     novembre) ne partent jamais, avec un WARN à chaque démarrage ;
  3. elle ne regarde que la date du dossier de premier niveau, que le travail
     dans un worktree ne fait pas bouger. Elle peut donc effacer le scratch d'une
     session active.
- Répartition des 67 dossiers selon la base de Core :

  | Session | Dossiers | Taille |
  |---|---|---|
  | orpheline | 0 | 0 |
  | active | 34 | 14,8 Go |
  | archivée | 33 | 4,7 Go |

  Deux sessions actives sans activité depuis 10 à 14 jours pèsent 9 Go à elles
  deux.
- Le scratch contient environ 60 worktrees git, à cause de la règle de Thomas
  « les worktrees vont dans le scratch de la session ». Supprimer un worktree
  sans `git worktree prune` laisse une entrée dans le clone principal, et git
  croit alors la branche encore utilisée.
- Le chemin par défaut, `~/.threavia/<provider>/scratch`, est commun à tous les
  backends d'un même provider sur la machine, quel que soit le Core auquel ils
  sont branchés.
- Le backend garde dans son état local (`pkg/backend-sdk/state`, table `runs`)
  tous les Runs qu'il a servis. Il y en a 241, et chacun des 67 dossiers y
  figure.
- La suppression d'une session efface ses runs en cascade
  (`runs_session_id_fkey ON DELETE CASCADE`). Mais un run inconnu de Core ne
  vient pas forcément d'une session supprimée. Il peut aussi venir d'un autre
  Core, si le backend s'y est rebranché en gardant son fichier d'état, ou d'une
  base de Core restaurée ou réinitialisée. D'où les traces de suppression
  ci-dessous.

## Règle (choisie par Thomas : option A)

| État de la session du Run | Scratch |
|---|---|
| supprimée (Core a gardé la trace de la suppression du Run) | supprimé au prochain passage |
| archivée depuis 7 jours ou plus (`archived_at`) | supprimé |
| archivée depuis moins de 7 jours | gardé (délai en cas de désarchivage) |
| active | jamais touché |

Une session désarchivée après la suppression repart avec un scratch vide, que
`scratchFor` recrée à la demande.

## Objectifs

- Libérer le scratch des sessions supprimées et des sessions archivées depuis
  7 jours, même si le backend tourne pendant des semaines ou s'il était hors
  ligne au moment de l'archivage.
- Venir à bout des fichiers en lecture seule.
- Ne pas laisser d'entrées de worktree fantômes dans les clones.

## Non-objectifs

- Nettoyer le scratch des sessions actives, même inactives depuis longtemps
  (option B, écartée par Thomas). Archiver devient le geste de nettoyage.
- Un quota de taille.
- Les transcripts natifs (`~/.claude/projects`), Docker, l'historique de Core.

## Anti-objectifs

- Effacer le scratch d'une session active.
- Effacer le dossier d'une autre instance de backend qui partage le même chemin,
  par exemple un backend de test branché sur un autre Core.
- Supprimer quoi que ce soit sans verdict de Core : si Core est injoignable ou
  ne connaît pas le message, rien ne bouge.

## Approches

- **1, retenue : le backend envoie la liste, Core répond.** Le backend envoie la
  liste de ses dossiers de scratch. Core répond par la liste de ceux à
  supprimer, et le backend supprime. C'est le schéma des monitors
  (`MonitorReport.inventory_complete`, `service/monitors.go:172`). Un backend
  hors ligne rattrape tout à la reconnexion, les restes anciens sont traités, et
  la règle vit dans Core sans état à garder. En contrepartie, il faut deux
  messages de protocole.
- **2, écartée : Core envoie un ordre** à la suppression de la session, puis
  7 jours après l'archivage. L'ordre est perdu si le backend est hors ligne,
  sauf avec une file d'attente et des reprises dans Core. Les restes existants
  ne sont jamais traités. L'ordre doit partir avant la cascade qui efface les
  runs.
- **Règle locale au backend : impossible**, le backend ne connaît pas l'état
  des sessions.

## Conception

### Protocole (`api/proto/threavia/backend/v1`)

- `Welcome.scratch_retention = 8` (bool). Core annonce qu'il comprend
  l'inventaire. Sans lui, le backend n'envoie rien et ne supprime rien.
- `BackendToCore.scratch_inventory = 18` : `ScratchInventory { repeated string run_ids }`.
- `CoreToBackend.scratch_verdict = 20` : `ScratchVerdict { repeated string delete_run_ids }`.

### Backend (code partagé, donc Claude, Codex et Ollama)

- L'inventaire contient les dossiers de premier niveau de `ScratchPath` dont le
  nom est un Run de son état local. Les autres dossiers ne sont jamais
  annoncés ni supprimés, ce qui protège ceux d'une autre instance.
- Il est envoyé après chaque (re)connexion, une fois la réconciliation faite,
  puis toutes les heures.
- À réception du verdict, pour chaque run :
  1. repérer les worktrees du dossier (fichier `.git` qui contient
     `gitdir: <clone>/.git/worktrees/<nom>`) ;
  2. rendre l'arbre inscriptible (`chmod u+w` sur les dossiers), puis
     `os.RemoveAll` ;
  3. lancer `git -C <clone> worktree prune` pour chaque clone concerné. Un
     échec est journalisé et n'empêche pas la suite ;
  4. journaliser chaque suppression en INFO, avec le run et la taille libérée.
- Supprimer `SweepScratch` et la constante `scratchKept`, ainsi que leurs
  appels dans les runners.

### Core

Pour chaque `run_id` reçu :
- Run introuvable, mais dont Core a gardé la trace de suppression pour cette
  instance : à supprimer, puisque sa session a été supprimée.
- Run introuvable, sans trace : gardé. Ce Run vient d'un autre Core ou d'une
  base restaurée, pas d'une suppression.
- Run lié à une autre instance de backend : gardé, sans rien révéler.
- Run lié à cette instance, dont la session est `ARCHIVED` avec
  `archived_at <= now - 7 jours` : à supprimer.
- Sinon : gardé.

Une requête unique, `runs LEFT JOIN sessions` sur les identifiants reçus, plus
`EXISTS` sur les traces.

Les traces de suppression (choix de Thomas, 2026-12-18) vivent dans la table
`deleted_runs (run_id, backend_instance_id, deleted_at)`. Le trigger
`AFTER DELETE ON runs` la remplit, ce qui couvre aussi les suppressions en
cascade d'une session ou d'un projet. Les traces sont gardées indéfiniment : ce
sont deux UUID par Run. Les sessions supprimées avant le déploiement n'ont pas
de trace, et leur scratch n'est donc jamais nettoyé. Le 2026-12-18, il n'y en
avait aucune.
L'identifiant du backend est celui de la connexion authentifiée, jamais une
valeur fournie dans le message.

### Tests (ce qu'ils protègent)

- Core, table de verdicts. Une session active n'est jamais à supprimer, même
  très ancienne. Une session archivée hier non plus. Un run d'une autre instance
  non plus. Un run inconnu sans trace de suppression non plus. Un run supprimé
  par cette instance, si.
- Backend :
  - un dossier qui n'est pas dans l'état local survit à un verdict qui le
    nomme ;
  - un arbre en lecture seule (comme un cache Go) est supprimé ;
  - sans `Welcome.scratch_retention`, rien n'est envoyé ni supprimé ;
  - après suppression d'un worktree, la branche peut être extraite ailleurs
    (`git worktree prune` a tourné).

## Effet attendu sur cette machine

Au déploiement : 23 dossiers de sessions archivées depuis plus de 7 jours, soit
3,6 Go, dont les trois dossiers bloqués aujourd'hui. Dans la semaine qui suit :
1,1 Go de plus. Les 14,8 Go des sessions actives restent jusqu'à leur
archivage. Les deux plus grosses (9 Go) sont actives et sans activité depuis 10
à 14 jours.

## Choix laissés au builder

- Noms exacts des champs et des messages, période de l'inventaire (1 h
  proposée).
- Découpage de l'inventaire en plusieurs messages s'il dépasse quelques
  milliers de runs.
- Recherche des worktrees : premier niveau du dossier du run, ou parcours
  limité en profondeur.

## Choix faits sans Thomas (à vérifier)

- Le délai de 7 jours part de `archived_at`, pas de la dernière activité.
- Un ancien Run d'une session active passée sur un autre backend est gardé tant
  que la session est active.
- L'état local du backend n'est pas purgé de ses Runs quand leur scratch est
  supprimé.
- Les worktrees qui ont des modifications non commitées dans une session
  archivée depuis 7 jours sont supprimés comme le reste. Aujourd'hui, c'est le
  cas de deux worktrees, dans des sessions actives.
