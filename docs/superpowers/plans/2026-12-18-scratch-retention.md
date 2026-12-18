# Rétention du scratch des sessions — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Le scratch d'un Run est supprimé quand sa session est supprimée, ou 7 jours après son archivage. Celui d'une session active n'est jamais touché.

**Architecture:**
- Le backend envoie à Core la liste des dossiers de scratch de ses propres Runs, à la connexion puis toutes les heures (`ScratchInventory`).
- Core répond par la liste des Runs à supprimer (`ScratchVerdict`) : Run supprimé dont Core a gardé la trace pour cette instance (Task 3b), ou Run de cette instance dont la session est archivée depuis 7 jours.
- Le backend supprime les dossiers concernés, en rendant d'abord l'arbre inscriptible, puis lance `git worktree prune` sur les clones touchés.
- L'ancien nettoyage au démarrage (`SweepScratch`) disparaît.

**Tech Stack:** Go, protobuf/buf, PostgreSQL (pgx).

**Spec:** `docs/superpowers/specs/2026-12-18-scratch-retention-design.md`

## Global Constraints

- Délai : `7 * 24 * time.Hour` à partir de `sessions.archived_at`. Une session `ACTIVE` n'est jamais concernée, quel que soit son âge.
- Protobuf, ajouts seulement :
  - `Welcome.scratch_retention = 8` (bool) ;
  - `BackendToCore.scratch_inventory = 18` ;
  - `CoreToBackend.scratch_verdict = 20`.

  `make proto-breaking` doit passer.
- Période d'inventaire : `time.Hour`. Premier envoi dès `OnConnected`.
- Le backend ne supprime qu'un enfant direct de `ScratchPath`, à quatre conditions :
  - son nom est un Run de son état local (`state.Store.Runs`) ;
  - ce Run n'a aucun job local non terminé (statuts `QUEUED`, `RUNNING`, `WAITING_INPUT`, `WAITING_VALIDATION`, `WAITING_BACKEND`, `CANCELLING`) ;
  - la connexion courante a reçu `Welcome.scratch_retention` ;
  - Core l'a nommé dans un verdict.
- Rien n'est supprimé sans verdict. Un Core ancien, qui ignore l'inventaire, ne change donc rien.
- Côté Core, l'identité du backend est celle de la connexion authentifiée, jamais une valeur du message.
- Le code vit dans les parties partagées : il vaut pour les backends Claude, Codex et Ollama.
- Journaux :
  - INFO `scratch removed` avec `runId`, `path`, `freedBytes` ;
  - WARN `cannot remove scratch` ou `cannot prune worktrees`, avec `error`.
- Travail dans le worktree `feat/scratch-retention` (scratch de la session 9a3667d3). Aucun commit sans le feu vert de Thomas : chaque tâche se termine par le message de commit proposé, pas par un commit. Une fois le feu vert donné : commits non signés, avec l'email `thomas@betrancourt.net`, sans trailer `Co-Authored-By`.
- Tests base de données : sur un Postgres jetable, jamais celui de l'instance locale (`threavia-postgres-1`) :
  `docker run --rm -d --name threavia-test-pg -e POSTGRES_USER=threavia -e POSTGRES_PASSWORD=threavia -e POSTGRES_DB=threavia -p 55432:5432 postgres:17-alpine`,
  puis `THREAVIA_TEST_POSTGRES_URL='postgres://threavia:threavia@localhost:55432/threavia?sslmode=disable'`.
- Tests Go de l'adaptateur : `env -u THREAVIA_BACKEND_UNSANDBOXED_MONITORS`.
- Tests qui lancent git : `GIT_CONFIG_GLOBAL=/dev/null` et `GIT_CONFIG_NOSYSTEM=1` dans l'environnement de la commande (la config globale de Thomas signe les commits), plus `GIT_AUTHOR_*` et `GIT_COMMITTER_*` comme dans `workspace_test.go`.

## Review Focus

- **Un job tourne encore** dans un Run que Core désigne (session supprimée ou archivée pendant le travail). Le dossier doit rester. Test : Task 5, `TestVerdictDeletesOnlyKnownIdleRuns` (run C).
- **Un verdict nomme autre chose qu'un enfant direct** (`../outside`, `""`, `a/b`). Rien hors de `ScratchPath` n'est touché. Test : Task 5, même test (sentinelle `outside`).
- **Un lien symbolique dans le scratch pointe hors de lui**, par exemple vers un clone de `~/paas-sdev-src`. La cible doit survivre et ne pas changer de droits. Test : Task 4, `TestSymlinkTargetSurvives`.
- **Le clone principal d'un worktree n'existe plus.** `git worktree prune` échoue, mais le dossier est supprimé quand même. Test : Task 4, `TestMissingCloneDoesNotBlockRemoval`.
- **L'inventaire contient un nom qui n'est pas un UUID.** Core l'ignore et répond quand même pour les autres, au lieu de faire échouer la requête SQL sur le cast `uuid`. Test : Task 3, `TestScratchCandidates`.

---

### Task 1: Protocole et SDK

**Files:**
- Modify: `api/proto/threavia/backend/v1/backend.proto`
  - messages `ScratchInventory` et `ScratchVerdict`, à placer après `MonitorControl` ;
  - oneof `BackendToCore` : `scratch_inventory = 18` ;
  - oneof `CoreToBackend` : `scratch_verdict = 20`.
- Modify: `api/proto/threavia/backend/v1/commands.proto` : `Welcome.scratch_retention = 8`.
- Regenerate: `gen/threavia/backend/v1/*.pb.go` (`make generate`).
- Modify: `pkg/backend-sdk/client/handler.go` (interface), `pkg/backend-sdk/client/client.go` (dispatch + envoi).
- Modify: `docs/protocol.md`. Nouvelle sous-section `### Scratch retention` après `### Session-owned background monitors`, qui décrit le flag, les deux messages et la règle de Core.
- Test: `pkg/backend-sdk/client/client_test.go`.

**Interfaces:**
- Produces:
  - `message ScratchInventory { repeated string run_ids = 1; }` : chaque identifiant est un Run dont le backend garde un dossier de scratch.
  - `message ScratchVerdict { repeated string delete_run_ids = 1; }` : les Runs dont Core autorise la suppression du scratch.
  - Getters générés : `Welcome.GetScratchRetention() bool`, `BackendToCore.GetScratchInventory()`, `CoreToBackend.GetScratchVerdict()`. Wrappers : `BackendToCore_ScratchInventory`, `CoreToBackend_ScratchVerdict`.
  - `type ScratchManager interface { OnScratchVerdict(context.Context, *backendv1.ScratchVerdict) }` dans `handler.go`.
  - `func (c *Client) SendScratchInventory(ctx context.Context, runIDs []string) error`.

- [ ] **Step 1: Écrire les tests.**
  - `TestScratchVerdictReachesTheHandler` :
    - un handler qui embarque `client.BaseHandler` et dont `OnScratchVerdict` pousse le verdict dans un canal ;
    - `core.commands <- &backendv1.CoreToBackend{Message: &backendv1.CoreToBackend_ScratchVerdict{...DeleteRunIds: []string{"run-1"}}}` ;
    - le canal reçoit `["run-1"]` en moins de 2 s.
  - `TestScratchInventoryIsSent` : après le hello, `sdk.SendScratchInventory(ctx, []string{"run-1", "run-2"})`, puis `core.await` reçoit un message dont `GetScratchInventory().GetRunIds()` vaut `["run-1", "run-2"]`.
- [ ] **Step 2: Lancer** `go test ./pkg/backend-sdk/client/ -run 'TestScratch'` : échec de compilation, les types n'existent pas.
- [ ] **Step 3: Implémenter.**
  - Modifier les deux `.proto`.
  - Lancer `make generate`.
  - Dans `dispatch`, ajouter un `case *backendv1.CoreToBackend_ScratchVerdict`. Si le handler implémente `ScratchManager`, appeler `go manager.OnScratchVerdict(ctx, body.ScratchVerdict)` : une suppression peut durer, elle ne doit pas bloquer le flux de contrôle.
  - Écrire `SendScratchInventory` sur le modèle de `SendMonitorInventory`, avec `c.enqueue`.
  - Écrire la section de `docs/protocol.md`.
- [ ] **Step 4: Relancer** les tests : PASS. Puis `make proto-lint proto-breaking generate-check` : OK.
- [ ] **Step 5: Message de commit proposé :** `feat(protocol): scratch inventory and verdict between backend and Core`.

### Task 2: Core, la requête du verdict

**Files:**
- Create: `internal/core/storage/postgres/scratch.go`
- Test: `internal/core/storage/postgres/scratch_integration_test.go` (package `postgres_test`, `newTestStore` et `newFixture` de `testing_test.go`)

**Interfaces:**
- Produces: `func (s *Store) ScratchRunsToDelete(ctx context.Context, backendID domain.BackendInstanceID, runIDs []domain.RunID, archivedBefore time.Time) ([]domain.RunID, error)`.

  Elle renvoie, parmi `runIDs` :
  - les Runs absents de la table `runs` ;
  - les Runs dont `backend_instance_id = backendID` et dont la session a `status = 'ARCHIVED'` et `archived_at <= archivedBefore`.

  Une liste vide renvoie `nil, nil` sans requête. Les identifiants doivent déjà être des UUID valides (Task 3 filtre).

- [ ] **Step 1: Écrire `TestScratchRunsToDelete`.**
  - Préparation :
    - `f := newFixture(...)` : session active ;
    - `a := newFixture(...)` ;
    - `g := newFixture(...)` : autre backend ;
    - archiver `a.session` et `g.session` avec `store.SetSessionStatus(ctx, owner, id, domain.SessionArchived)` ;
    - `gone := domain.NewRunID()`, jamais créé.
  - Cas, chacun en sous-test :
    - `ScratchRunsToDelete(ctx, f.backend.ID, [f.run.ID], now+1h)` → vide (active, même « très ancienne ») ;
    - `ScratchRunsToDelete(ctx, a.backend.ID, [a.run.ID], now-7*24h)` → vide (archivée à l'instant, délai non écoulé) ;
    - `ScratchRunsToDelete(ctx, a.backend.ID, [a.run.ID], now+1m)` → `[a.run.ID]` ;
    - `ScratchRunsToDelete(ctx, a.backend.ID, [g.run.ID, gone], now+1m)` → `[gone]` seulement (le Run d'une autre instance est gardé) ;
    - `ScratchRunsToDelete(ctx, a.backend.ID, nil, now)` → vide, sans erreur.
  - Comparer les résultats triés.
- [ ] **Step 2: Lancer** avec la base jetable : `THREAVIA_TEST_POSTGRES_URL=... go test ./internal/core/storage/postgres/ -run TestScratchRunsToDelete` : échec de compilation.
- [ ] **Step 3: Implémenter** une seule requête : `unnest($1::uuid[])` des identifiants, `LEFT JOIN runs` puis `LEFT JOIN sessions`, avec la condition ci-dessus. Passer par `classify(err, "scratch runs to delete")` comme les autres méthodes.
- [ ] **Step 4: Relancer** : PASS.
- [ ] **Step 5: Message de commit proposé** (inclus dans celui de Task 3).

### Task 3: Core, réponse à l'inventaire

**Files:**
- Create: `internal/core/service/scratch.go`
- Modify: `internal/core/backendconn/server.go`
  - `Welcome` : `ScratchRetention: true` ;
  - `handle` : `case *backendv1.BackendToCore_ScratchInventory`, à côté de `MonitorReport`.
- Test: `internal/core/service/scratch_internal_test.go` (package `service`), `internal/core/backendconn/scratch_test.go` (package `backendconn`), `internal/core/backendconn/server_test.go` (`TestConnectHandshake`).

**Interfaces:**
- Consumes: `Store.ScratchRunsToDelete` (Task 2) ; types et getters de Task 1.
- Produces:
  - `const scratchArchiveGrace = 7 * 24 * time.Hour` ;
  - `func scratchCandidates(ids []string) []domain.RunID` : garde les UUID valides (`isUUID`), sans doublons, dans l'ordre reçu ;
  - `func (s *Service) ScratchInventory(ctx context.Context, backend domain.BackendInstanceID, inventory *backendv1.ScratchInventory) (*backendv1.ScratchVerdict, error)` : `scratchCandidates`, puis `ScratchRunsToDelete(ctx, backend, ids, s.now().Add(-scratchArchiveGrace))`.
  - Le serveur passe par une interface optionnelle, comme pour `MonitorReport` : `interface{ ScratchInventory(context.Context, domain.BackendInstanceID, *backendv1.ScratchInventory) (*backendv1.ScratchVerdict, error) }`. Il n'envoie un `CoreToBackend_ScratchVerdict` que si `len(DeleteRunIds) > 0`. En cas d'erreur, il journalise et n'envoie rien.

- [ ] **Step 1: Écrire les tests.**
  - `TestScratchCandidates` : l'entrée `["not-a-uuid", "", u1, u2, u1, "../x"]` donne `[u1, u2]`.
  - `TestScratchInventoryIsAnswered` :
    - un sink qui embarque `NopSink`, note l'instance reçue et renvoie `DeleteRunIds: ["r1"]` ;
    - `conn, _ := server.registry.Register("b1")` ;
    - `server.handle(ctx, "b1", conn, inventoryMsg, logger)` ;
    - `conn.Outbound()` livre un verdict `["r1"]`, et le sink a vu l'instance `"b1"`.
  - `TestEmptyScratchVerdictIsNotSent` : le sink renvoie un verdict vide, `conn.Outbound()` reste vide (un `select` avec `default`).
  - `TestConnectHandshake` : ajouter l'assertion `welcome.GetScratchRetention()` vaut true.
- [ ] **Step 2: Lancer** `go test ./internal/core/service/ -run TestScratchCandidates` et `go test ./internal/core/backendconn/` : échecs.
- [ ] **Step 3: Implémenter** `scratch.go`, puis le `case` et le flag dans `server.go`.
- [ ] **Step 4: Relancer** les deux paquets : PASS.
- [ ] **Step 5: Message de commit proposé :** `feat(core): tell a backend which scratch directories it may delete`, couvrant Task 2 et Task 3.

### Task 3b: Core, traces de suppression des Runs (ajoutée le 2026-12-18, décision de Thomas)

Pourquoi : un Run inconnu de Core ne vient pas forcément d'une session supprimée. Il peut aussi venir d'un backend rebranché sur un autre Core avec son ancien fichier d'état, ou d'une base de Core restaurée. Sans trace, le scratch de sessions actives serait effacé.

**Files:**
- Create: `migrations/000040_deleted_runs.up.sql`, `migrations/000040_deleted_runs.down.sql` (style de `000038_usage_metrics`).
- Modify: `internal/core/storage/postgres/scratch.go` (requête de `ScratchRunsToDelete`), `docs/protocol.md` (section `### Scratch retention`, règle du Run inconnu).
- Test: `internal/core/storage/postgres/scratch_integration_test.go` ; nouveau test d'intégration dans `internal/core/api` (harnais `setup(t)`).

**Interfaces:**
- Produces :
  - table `deleted_runs (run_id uuid PRIMARY KEY, backend_instance_id uuid NOT NULL REFERENCES backend_instances(id) ON DELETE CASCADE, deleted_at timestamptz NOT NULL DEFAULT now())` ;
  - fonction et trigger `AFTER DELETE ON runs FOR EACH ROW`, qui insèrent `(OLD.id, OLD.backend_instance_id)` avec `ON CONFLICT DO NOTHING` ;
  - le down supprime le trigger, la fonction et la table.
- Signature de `ScratchRunsToDelete` inchangée. La branche « Run absent » devient « Run absent ET une ligne `deleted_runs` avec ce `run_id` et `backend_instance_id = $2` ».

- [ ] **Step 1: Adapter `TestScratchRunsToDelete`.**
  - `gone` (jamais créé) est désormais gardé.
  - Nouveau sous-test : un Run de l'instance A dont la session est supprimée par `store.DeleteSession` est à supprimer.
  - Nouveau sous-test : un Run d'un projet supprimé par `store.DeleteProject` est à supprimer (la cascade passe par le trigger). Annuler d'abord le job en file, comme `TestDeletingAProjectKeepsTheBackend`.
  - Nouveau sous-test : le Run supprimé d'une autre instance, demandé par l'instance A, est gardé.
- [ ] **Step 2: Écrire `TestScratchVerdictHonoursTheArchiveGrace`** dans `internal/core/api`. Ce test fixe le délai de 7 jours côté service et le branchement réel du serveur.
  - Archiver une session par l'API.
  - Faire envoyer un `ScratchInventory` avec son Run par le SDK du `fakeBackend` du harnais : aucun verdict ne doit arriver. Si le harnais ne permet pas d'observer les messages reçus, appeler `ScratchInventory` du service avec l'identifiant du backend du harnais, et le dire dans le compte rendu.
  - Reculer `archived_at` de 8 jours par SQL brut : le verdict vaut `[run]`.
- [ ] **Step 3: Lancer** les deux tests sur la base jetable : échecs attendus (`gone` encore supprimé ; table absente).
- [ ] **Step 4: Implémenter** la migration et la requête, puis mettre à jour `docs/protocol.md`.
- [ ] **Step 5: Relancer** `go test -count=1 ./internal/core/storage/postgres/` (dont `TestMigrations*`, qui vérifie le down) et le test API, sur la base jetable avec `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1` : PASS.
- [ ] **Step 6: Message de commit proposé :** inclus dans celui de Task 3, qui devient `feat(core): tell a backend which scratch directories it may delete`, couvrant Task 2, 3 et 3b.

### Task 4: Backend, inventaire et suppression sur disque

**Files:**
- Create: `internal/backends/shared/adapter/scratch_files.go`
- Test: `internal/backends/shared/adapter/scratch_files_internal_test.go` (package `adapter`)

**Interfaces:**
- Produces:
  - `func scratchInventory(root string, known map[string]bool) ([]string, error)` :
    - renvoie les noms des sous-dossiers directs de `root` présents dans `known`, triés ;
    - un `root` absent donne `nil, nil` ;
    - les fichiers et les liens symboliques sont ignorés.
  - `func removeScratch(dir string, logger *slog.Logger) (freed int64, err error)`, en quatre temps :
    1. repérer les worktrees : fichiers `.git` à `dir/*/.git` et `dir/*/*/.git` dont le contenu commence par `gitdir: ` et contient `/worktrees/`. Le dossier commun du clone est le chemin avant `/worktrees/` ; les doublons sont retirés ;
    2. `filepath.WalkDir(dir)`, qui ne suit pas les liens : ajouter `0o700` aux droits de chaque dossier qui ne les a pas, et additionner la taille des fichiers réguliers dans `freed` ;
    3. `os.RemoveAll(dir)` ; son erreur est celle renvoyée ;
    4. pour chaque dossier commun : `git --git-dir <commun> worktree prune`. Un échec donne un WARN `cannot prune worktrees` et n'est pas renvoyé.

- [ ] **Step 1: Écrire les tests**, sur des `t.TempDir()`.
  - `TestInventoryListsOnlyKnownRuns` :
    - `root/A` est un dossier connu ;
    - `root/B` est un dossier inconnu ;
    - `root/C` est un fichier, nommé comme un run connu ;
    - `root/D` est un lien vers un dossier, nommé comme un run connu ;
    - le résultat vaut `["A"]`.
  - `TestReadOnlyScratchIsRemoved` :
    - `run/gomodcache/mod@v1/file.go`, avec le fichier en `0o444` puis les dossiers en `0o555`, du plus profond au plus haut ;
    - après `removeScratch`, `run` n'existe plus et `freed > 0`.
  - `TestRemovedWorktreeFreesItsBranch` :
    - un dépôt avec un commit ;
    - `git worktree add <scratch>/run/wt -b topic` ;
    - `removeScratch(<scratch>/run)` ;
    - `git -C <repo> worktree add <ailleurs> topic` réussit. Sans le prune, git refuse : la branche serait encore utilisée.
  - `TestMissingCloneDoesNotBlockRemoval` : même mise en place, puis `os.RemoveAll(repo)` avant `removeScratch`. Pas d'erreur, et `run` n'existe plus.
  - `TestSymlinkTargetSurvives` :
    - `run/link` pointe vers `outside/`, qui contient `keep.txt` et dont les droits sont `0o555` ;
    - après `removeScratch(run)`, `outside/keep.txt` existe toujours et `outside` a toujours ses droits `0o555`.
  - Les tests git se sautent si `git` est absent, comme `workspace_test.go`.
- [ ] **Step 2: Lancer** `env -u THREAVIA_BACKEND_UNSANDBOXED_MONITORS go test ./internal/backends/shared/adapter/ -run 'TestInventoryListsOnlyKnownRuns|TestReadOnlyScratchIsRemoved|TestRemovedWorktreeFreesItsBranch|TestMissingCloneDoesNotBlockRemoval|TestSymlinkTargetSurvives'` : échec de compilation.
- [ ] **Step 3: Implémenter** `scratch_files.go`.
- [ ] **Step 4: Relancer** : PASS.
- [ ] **Step 5: Message de commit proposé** (inclus dans celui de Task 5).

### Task 5: Backend, branchement sur la connexion et retrait de l'ancien nettoyage

**Files:**
- Create: `internal/backends/shared/adapter/scratch.go`
- Modify: `internal/backends/shared/adapter/adapter.go`
  - champs `scratchEnabled bool` et `scratchCancel context.CancelFunc`, sous `a.mu`, plus `scratchMu sync.Mutex` ;
  - `OnConnected` appelle `a.startScratchRetention(ctx, welcome.GetScratchRetention())` ;
  - `OnDisconnected` annule `scratchCancel` et remet `scratchEnabled` à false.
- Modify: `internal/backends/shared/runner/prompt.go` : supprimer `scratchKept` et `SweepScratch`, ainsi que les imports devenus inutiles.
- Modify: `internal/backends/claude/runner/claude.go` : supprimer l'appel ligne 235 et le wrapper `sweepScratch` lignes 247-248.
- Modify: `internal/backends/codex/runner/codex.go` : supprimer l'appel ligne 134.
- Test: `internal/backends/shared/adapter/scratch_internal_test.go` (package `adapter`) ; `internal/backends/claude/runner/claude_test.go`.

**Interfaces:**
- Consumes:
  - `scratchInventory` et `removeScratch` (Task 4) ;
  - `Client.SendScratchInventory` et l'interface `ScratchManager` (Task 1) ;
  - `a.store.Runs` et `a.store.Jobs`.
- Produces:
  - `const scratchInventoryEvery = time.Hour` ;
  - `func (a *Adapter) startScratchRetention(ctx context.Context, enabled bool)`, sur le modèle de `startMonitorReporting` : un envoi tout de suite, puis un par heure ;
  - `func (a *Adapter) reportScratch(ctx context.Context)` : il ne fait rien si `ScratchPath` est vide, si `a.sdk()` est nil ou si l'inventaire est vide ;
  - `func (a *Adapter) OnScratchVerdict(ctx context.Context, verdict *backendv1.ScratchVerdict)`, qui satisfait `client.ScratchManager`. Il tient `scratchMu` pendant tout le traitement. Il ne fait rien si `scratchEnabled` est faux. Pour chaque identifiant, il ignore :
    - un nom vide, `.`, `..`, ou différent de `filepath.Base(id)` ;
    - un Run absent de `a.store.Runs` ;
    - un Run qui a un job local non terminé (voir Global Constraints) ;
    - un chemin `filepath.Join(ScratchPath, id)` dont le `os.Lstat` n'est pas un dossier.

    Sinon, il appelle `removeScratch` et journalise.

- [ ] **Step 1: Écrire les tests.**
  - Helper `newScratchAdapter(t)`. Il renvoie `&Adapter{cfg: Config{Provider: ProviderConfig{ScratchPath: root}}, store: state.NewMemoryStore(), logger: <discard>}`, avec `scratchEnabled = true`.
  - `TestVerdictDeletesOnlyKnownIdleRuns`, avec des dossiers `root/A`, `root/B`, `root/C`, `root/D` et une sentinelle `<parent de root>/outside/keep.txt` :
    - A est un run connu sans job ;
    - B n'est pas dans l'état local ;
    - C est connu, avec un job `JOB_STATUS_RUNNING` ;
    - D est connu, avec un job `JOB_STATUS_COMPLETED` ;
    - verdict `[A, B, C, D, "../outside", "", "A/x"]` ;
    - A et D sont supprimés, B et C restent, `keep.txt` existe toujours.
  - `TestVerdictIsIgnoredWithoutRetention` : `scratchEnabled = false`, verdict `[A]`, A reste.
  - `TestVerdictAfterDisconnectIsIgnored` : `scratchEnabled = true`, puis `a.OnDisconnected(ctx, nil)`, puis verdict `[A]` : A reste.
  - `TestStartupKeepsOldScratch` dans `claude_test.go` :
    - `root/old-run/file`, avec une date de modification vieille de 30 jours (`os.Chtimes`) sur le fichier et sur les deux dossiers ;
    - `runner.NewClaude("claude", nil, runner.Options{Scratch: root}, logger)` ;
    - `root/old-run/file` existe toujours. C'est l'ancien comportement qui effaçait le scratch des sessions actives.
- [ ] **Step 2: Lancer** `env -u THREAVIA_BACKEND_UNSANDBOXED_MONITORS go test ./internal/backends/shared/adapter/ -run 'TestVerdict'` et `go test ./internal/backends/claude/runner/ -run TestStartupKeepsOldScratch` : échecs (compilation, puis `old-run` supprimé).
- [ ] **Step 3: Implémenter** `scratch.go`, le branchement dans `adapter.go` et les suppressions dans les runners. Vérifier que `grep -rn 'SweepScratch\|scratchKept' --include=*.go .` ne renvoie plus rien.
- [ ] **Step 4: Relancer** les deux paquets, puis `go test ./internal/backends/...` : PASS.
- [ ] **Step 5: Message de commit proposé :** `feat(backends): delete a Run's scratch once Core says its session is gone`, couvrant Task 4 et Task 5.

### Task 6: Vérification d'ensemble

- [ ] **Step 1:** `make verify` : OK. Si des échecs propres à cette machine existent aussi sur `origin/master`, les lister avec la preuve qu'ils y sont aussi.
- [ ] **Step 2:** `make test-db TEST_POSTGRES_URL='postgres://threavia:threavia@localhost:55432/threavia?sslmode=disable'` sur la base jetable : OK. Arrêter ensuite le conteneur (`docker stop threavia-test-pg`).
- [ ] **Step 3:** Revue de l'ensemble de la branche contre la spec et la section Review Focus.
- [ ] **Step 4:** Compte rendu à Thomas :
  - messages de commit proposés ;
  - effet attendu au déploiement : environ 3,6 Go libérés sur cette machine, pour 23 dossiers de sessions archivées depuis plus de 7 jours ;
  - rappel : ni déploiement, ni commit, ni push sans son feu vert.
