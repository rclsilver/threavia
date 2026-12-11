# Indicateur « Thinking… » pendant la réflexion de l'agent

Date : 2026-12-11 — statut : approuvée par Thomas le 2026-12-11

Écart à l'implémentation : une icône (`Brain` dans le web, `sparkle` dans VS Code)
remplace le glyphe ✻, parce que `DESIGN.md` veut un état porté par une icône ou
un mot.

## Intention

Pendant qu'un agent réfléchit, parfois plusieurs minutes avec un effort élevé,
rien n'apparaît dans la session : on ne sait pas si ça avance. Une ligne vivante
en bas de la conversation, `✻ Thinking… 45s`, le montre tant que l'agent
réfléchit, dans le web (ordinateur et téléphone) et dans VS Code.

## Constat

- Un canal de signes de vie existe déjà de bout en bout.
  - Un runner appelle `sink.Progress(kind, detail)`.
  - Core publie un `events.Envelope{Type: kind}` sur le flux SSE `ephemeral`.
    Il n'est jamais stocké, et le `detail` est abandonné.
  - Le web (`StreamProvider.activity`, durée de vie 15 s) et VS Code
    (`conversation/panel.ts`, `ACTIVITY_FOR` 30 s) l'affichent en petit dans
    l'en-tête (`agent.working…`), seulement si le job est RUNNING.
  - Sur téléphone, dans le web, cet en-tête est replié par défaut : le signe de
    vie y est invisible.
- Le runner Claude n'envoie qu'un signal, `agent.working`, à `system/init`.
  - Il ignore les trames `system/thinking_tokens` que Claude Code émet pendant
    la réflexion (`estimated_tokens` cumulés).
  - Cadence mesurée avec le CLI 2.1.326 : une trame toutes les ~1,2 s pendant
    une réflexion de 36 s.
  - Il ignore aussi les blocs `thinking`. Leur texte est vide dans 82 % des cas
    (911 sur 1109 dans une session réelle) ; sinon, c'est un résumé de 200 à
    400 caractères.
- Le runner Codex envoie `item/reasoning/summaryTextDelta` sous le type
  `provider_output`.

## Objectifs

- Voir `✻ Thinking… 45s` en bas de la conversation pendant que l'agent
  réfléchit, avec une durée qui avance chaque seconde.
- La ligne disparaît dès que l'agent passe à autre chose (texte, outil), ou que
  le job n'est plus RUNNING.

## Non-objectifs

- Afficher le texte de la réflexion.
- Garder une trace de la réflexion dans l'historique.
- Donner la durée exacte à un client qui ouvre la session au milieu d'une
  réflexion : son compteur part de son premier signal.

## Anti-objectifs

- Une ligne « Thinking… » qui reste affichée alors que l'agent fait autre chose
  ou que le job est terminé.
- Un flot de signaux vers Core : pas plus d'un toutes les 5 s par job.

## Approches

- **A, retenue** : un signal éphémère `thinking` relayé par les runners. Chaque
  client compte la durée depuis le premier signal de la série. Aucun changement
  dans Core ni dans l'API.
- **B** : l'heure de début est transmise avec le signal, et Core la fait suivre.
  La durée est exacte même en ouvrant la session en cours de route, mais il faut
  un champ de plus dans Core, dans le schéma de l'API et dans les deux clients.
- **C** : des événements stockés, « Thought for 45s ». Ils ajoutent du bruit à
  chaque tour et un nouveau type d'événement persisté, sans servir le besoin
  (voir que ça avance maintenant).

Thomas a choisi A.

## Conception

### Backends

- **Runner Claude** (`internal/backends/claude/runner/stream.go`) :
  - Sur `system/thinking_tokens`, il appelle `sink.Progress("thinking", "")`.
    Le premier signal d'une série part tout de suite, les suivants au plus une
    fois toutes les 5 s.
  - Sur un message assistant qui contient du texte ou un `tool_use` après une
    série `thinking`, il appelle `sink.Progress("agent.working", "")`. Ça clôt
    la série sans attendre l'expiration côté client.
- **Runner Codex** (choix de Claude) : `item/reasoning/summaryTextDelta` part
  sous le type `thinking` au lieu de `provider_output`. Les deltas de message et
  de commande restent en `provider_output`, ce qui clôt la série. La même limite
  de 5 s s'applique aux signaux `thinking`.

### Clients

- **Web** :
  - `StreamProvider` retient, par session, le début de la série `thinking` en
    cours. La série commence au premier signal `thinking` qui ne suit pas un
    autre signal `thinking` encore frais, et finit quand un autre type arrive ou
    que le signal expire.
  - La vue de session affiche la ligne sous la timeline, avant le panneau des
    questions en attente, quand le job actif est RUNNING et que le dernier
    signal frais est `thinking`. Elle est hors de l'en-tête repliable, donc
    visible aussi sur téléphone.
  - Durée en secondes entières (`45s`, `2m 05s`), rafraîchie chaque seconde.
- **VS Code** :
  - Même logique de série dans `conversation/panel.ts`, transmise à la webview
    sous forme de durée (`thinkingFor`) et non d'heure de début : la webview
    peut tourner sur une autre machine que l'extension (Remote-SSH, WSL), avec
    une autre horloge.
  - La webview affiche la ligne en bas de la timeline, avec son propre minuteur
    d'une seconde.
- **En-tête** (choix de Claude) : inchangé, dans les deux clients. Il affichera
  aussi `thinking…`, comme il affiche déjà les autres signes de vie.

### Tests

- **Runner Claude** : un flux simulé avec plusieurs `thinking_tokens` rapprochés
  donne un seul signal `thinking` dans la fenêtre de 5 s. Un `tool_use` qui suit
  donne `agent.working`.
- **Runner Codex** : un delta de réflexion donne `thinking`.
- **VS Code** : la logique de série (début, poursuite, fin au changement de type
  ou à l'expiration) est une fonction pure testée avec vitest.
- **Web** : pas de banc de tests unitaires. Vérification par `typecheck`,
  `lint`, `build` et un contrôle visuel.

## Laissé au constructeur

- La mise en forme exacte de la ligne, avec les styles existants (couleur
  d'accent, symbole animé ou non).
- Partager ou non la logique de série entre les deux clients, via
  `clients/shared`.
