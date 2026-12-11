# Indicateur « Thinking… » — plan d'implémentation

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pendant que l'agent réfléchit, une ligne vivante « Thinking… 45s » apparaît en bas de la conversation, dans le web et dans VS Code.

**Architecture:**
- Les runners Claude et Codex relaient la réflexion du fournisseur sous forme d'un signe de vie éphémère `thinking`, limité à un toutes les 5 s par un petit régulateur partagé.
- Core le fait déjà suivre tel quel : aucun changement dans Core ni dans l'API.
- Chaque client retient le début de la série de signaux `thinking`, via une logique pure partagée dans `clients/shared/thinking.ts`. Il affiche la ligne tant que le job est RUNNING et que le dernier signal frais est `thinking`.

**Tech Stack:** Go (runners), React (`web/ui`), extension VS Code (`clients/vscode`, vitest).

**Spec:** `docs/superpowers/specs/2026-12-11-thinking-indicator-design.md`

## Global Constraints

- Type de signal : exactement `thinking` ; fin de série côté Claude : `agent.working`.
- Au plus un signal `thinking` toutes les 5 s par job ; le premier d'une série part tout de suite.
- Aucun changement dans `internal/core`, `api/openapi.yaml` ni le protocole backend.
- Texte affiché en anglais : `Thinking… 45s`. Durée en secondes entières : `45s`, `2m 05s`, `1h 02m`.
- Style selon `DESIGN.md` : une ligne d'événement (icône de 14 px, texte de 13 px) en couleur d'accent. L'icône remplace le glyphe ✻ de la spec, parce que `DESIGN.md` associe un état à une icône ou un mot.
- En-têtes des deux clients inchangés.
- La ligne ne doit pas être annoncée chaque seconde par un lecteur d'écran : pas d'`aria-live` sur le compteur.
- Travail dans le worktree `feat/thinking-indicator`. Aucun commit sans le feu vert de Thomas : chaque tâche se termine par le message de commit proposé, pas par un commit.
- Tests Go de l'adaptateur : `env -u THREAVIA_BACKEND_UNSANDBOXED_MONITORS`.
- Dépendances JS absentes du worktree : `npm ci` dans `web/ui` puis dans `clients/vscode`. Les tests VS Code importent `web/ui/node_modules`.

## Review Focus

- **Réflexion plus longue que la durée de vie d'un signal** (15 s web, 30 s VS Code) : la ligne doit rester affichée sans clignoter. Tests : Task 1 (un signal repart à +5 s) et Task 4 (une suite de `thinking` frais garde son début).
- **Réflexion, outil, puis nouvelle réflexion en moins de 5 s** : la deuxième ligne repart de `0s` et apparaît tout de suite. Tests : Task 1 (`Acted` rouvre la série) et Task 4 (`thinking` après un autre type redémarre le compteur).
- **Job annulé ou terminé en pleine réflexion** : la ligne disparaît tout de suite, même si un signal frais existe encore. Vérifié par la condition RUNNING dans Task 5 et Task 6 (contrôle manuel).
- **Message de bloc `thinking` seul** (Claude envoie la réflexion et le texte dans deux messages assistant séparés) : il ne clôt pas la série. Test : Task 2.
- **Panneau VS Code fermé ou ligne masquée** : le minuteur d'une seconde s'arrête. Vérification : Task 6, étape 3.

---

### Task 1: Régulateur partagé des signaux de réflexion (Go)

**Files:**
- Create: `internal/backends/shared/runner/thinking.go`
- Test: `internal/backends/shared/runner/thinking_test.go` (package `runner`)

**Interfaces:**
- Produces:
  - `const ProgressThinking = "thinking"`.
  - `const ProgressWorking = "agent.working"`.
  - `const ThinkingSignalEvery = 5 * time.Second`.
  - `type ThinkingSignal struct` : sa valeur zéro est prête à servir, il n'est pas sûr pour un accès concurrent (chaque boucle de lecture en a un).
  - `func (s *ThinkingSignal) Frame(now time.Time) bool` : vrai quand un signal `thinking` doit partir.
  - `func (s *ThinkingSignal) Acted() bool` : vrai si une série était en cours ; il la ferme.

- [ ] **Step 1: Écrire `TestThinkingSignal`**, avec `t0 := time.Unix(0, 0)` et un seul `s ThinkingSignal`, dans cet ordre :
  - `Frame(t0)` vaut true ;
  - `Frame(t0+1s)` vaut false ;
  - `Frame(t0+5s)` vaut true ;
  - `Acted()` vaut true, puis `Acted()` vaut false ;
  - `Frame(t0+6s)` vaut true (une nouvelle série part tout de suite) ;
  - sur une valeur neuve, `Acted()` vaut false.
- [ ] **Step 2: Lancer** `go test ./internal/backends/shared/runner/ -run TestThinkingSignal` : échoue, `ThinkingSignal` n'est pas défini.
- [ ] **Step 3: Implémenter** `ThinkingSignal` avec deux champs : `on bool` et `last time.Time`.
- [ ] **Step 4: Relancer** : PASS.
- [ ] **Step 5: Message de commit proposé** (inclus dans celui de Task 2).

### Task 2: Runner Claude — relayer `thinking_tokens`

**Files:**
- Modify: `internal/backends/claude/runner/stream.go`, la boucle `consume` : `case "system"` et `case "assistant"`.
- Test: `internal/backends/claude/runner/claude_test.go`.

**Interfaces:**
- Consumes: `ThinkingSignal`, `ProgressThinking`, `ProgressWorking` de Task 1, importés via l'alias `contract` déjà utilisé dans `stream.go`.

- [ ] **Step 1: Enregistrer les signes de vie dans le sink de test.**
  - Ajouter `progress []string` à `recordingSink`.
  - `Progress(_, _, _, kind, _)` y ajoute `kind`, sous le mutex.
  - Ajouter un accesseur `progresses() []string`.
  - Ne pas toucher à `events`, que d'autres tests comparent.
- [ ] **Step 2: Écrire `TestThinkingReachesTheClients`.** Le script `fakeClaude` émet, dans l'ordre :
  - l'écho `first` ;
  - `{"type":"system","subtype":"init","session_id":"s1"}` ;
  - trois trames `{"type":"system","subtype":"thinking_tokens","estimated_tokens":50}` ;
  - un message assistant `[{"type":"thinking","thinking":"","signature":"x"}]` ;
  - un message assistant `[{"type":"text","text":"done"}]` ;
  - un `result` success.

  Assertion : `sink.progresses()` vaut exactement `["agent.working", "thinking", "agent.working"]`, c'est-à-dire init, un seul signal pour les trois trames, puis le texte. Le message qui ne contient que le bloc `thinking` n'ajoute rien.
- [ ] **Step 3: Lancer** `go test ./internal/backends/claude/runner/ -run TestThinkingReachesTheClients` : échoue, on obtient `["agent.working"]`.
- [ ] **Step 4: Implémenter.**
  - Dans `consume`, déclarer `var thinking contract.ThinkingSignal`.
  - Sur `line.Subtype == "thinking_tokens"`, si `thinking.Frame(time.Now())`, appeler `sink.Progress(ctx, params.RunID, params.JobID, contract.ProgressThinking, "")`.
  - Dans `case "assistant"`, avant `emitAssistant` : si le message contient un bloc `text` non vide ou un `tool_use`, et que `thinking.Acted()`, appeler `sink.Progress(..., contract.ProgressWorking, "")`.
- [ ] **Step 5: Lancer toute la suite** `go test ./internal/backends/claude/runner/` : PASS.
- [ ] **Step 6: Message de commit proposé :** `feat(backends): tell clients when the agent is thinking`, couvrant Task 1 et Task 2.

### Task 3: Runner Codex — la réflexion devient `thinking`

**Files:**
- Modify: `internal/backends/codex/runner/stream.go:436-437`, le cas `item/agentMessage/delta`, `item/reasoning/summaryTextDelta`, `item/commandExecution/outputDelta`.
- Test: `internal/backends/codex/runner/codex_test.go` : nouveau scénario dans `TestProviderProcess` et nouveau test.

**Interfaces:**
- Consumes: `ThinkingSignal`, `ProgressThinking` de Task 1.

- [ ] **Step 1: Ajouter le scénario `reasoning` au faux Codex.** Après la réponse `inProgress` à `turn/start`, il émet deux `item/reasoning/summaryTextDelta` (`delta` : `"weighing"`, puis `"options"`), puis `complete(turn)`.
- [ ] **Step 2: Écrire `TestReasoningIsThinking`.**
  - Il lance `provider(t, "reasoning")`.
  - `sink.payloads["progress:weighing"]["kind"]` vaut `"thinking"`.
  - `progress:options` est absent de `sink.events` : il est dans la fenêtre de 5 s.
  - `sink.payloads["progress:done"]["kind"]` vaut `"provider_output"`.
- [ ] **Step 3: Lancer** `go test ./internal/backends/codex/runner/ -run TestReasoningIsThinking` : échoue, le type obtenu est `provider_output`.
- [ ] **Step 4: Implémenter.**
  - Déclarer un `contract.ThinkingSignal` local à `drive`.
  - Séparer `item/reasoning/summaryTextDelta` des deux autres deltas : `Progress(..., contract.ProgressThinking, delta)` seulement si `Frame(time.Now())`.
  - Les deux autres deltas appellent `Acted()`, dont la valeur est ignorée, puis émettent `provider_output` comme aujourd'hui.
- [ ] **Step 5: Lancer** `go test ./internal/backends/codex/runner/` : PASS.
- [ ] **Step 6: Message de commit proposé :** `feat(codex): report reasoning as thinking`.

### Task 4: Logique partagée des clients

**Files:**
- Create: `clients/shared/thinking.ts`
- Test: `clients/vscode/test/thinking.test.ts`

**Interfaces:**
- Produces:
  - `export const THINKING = 'thinking'`.
  - `export interface Signal { kind: string; at: number; since?: number }` : `since` est le début de la série `thinking`.
  - `export function nextSignal(previous: Signal | undefined, next: { kind: string; at: number }, ttl: number): Signal`.
  - `export function thinkingSince(signal: Signal | undefined, now: number, ttl: number): number | null`.
  - `export function elapsed(ms: number): string`.

- [ ] **Step 1: Écrire les tests**, avec `ttl = 15_000`.
  - `nextSignal(undefined, {kind:'thinking', at:1000}, ttl).since === 1000`.
  - Un `thinking` à `at:6000` après un `thinking` frais de `since:1000` garde `since === 1000`.
  - Un `thinking` à `at:30_000` après un `thinking` à `at:6000` (périmé) donne `since === 30_000`.
  - Un `thinking` après `{kind:'agent.working', at:5000}` donne `since === 6000` pour `at:6000`.
  - `nextSignal(prev, {kind:'agent.working', at:7000}, ttl).since === undefined`.
  - `thinkingSince({kind:'thinking', at:1000, since:1000}, 10_000, ttl) === 1000`.
  - `thinkingSince({kind:'thinking', at:1000, since:1000}, 16_001, ttl) === null`.
  - `thinkingSince({kind:'agent.working', at:1000}, 2000, ttl) === null`.
  - `elapsed(400) === '0s'`, `elapsed(45_000) === '45s'`, `elapsed(125_000) === '2m 05s'`, `elapsed(3_720_000) === '1h 02m'`.
- [ ] **Step 2: Lancer** `cd clients/vscode && npx vitest run test/thinking.test.ts` : échoue, le module est introuvable.
- [ ] **Step 3: Implémenter les trois fonctions** dans `clients/shared/thinking.ts`.
- [ ] **Step 4: Relancer** : PASS.
- [ ] **Step 5: Message de commit proposé** (inclus dans celui de Task 5).

### Task 5: Web — la ligne en bas de la conversation

**Files:**
- Modify: `web/ui/src/use-stream.ts` : ajouter `thinkingSince: (sessionId: string) => number | null` à `StreamState`, et une valeur par défaut `() => null`.
- Modify: `web/ui/src/stream-provider.tsx` : l'état `activity` devient `Record<string, Signal>`, alimenté par `nextSignal(current[id], signal, ACTIVITY_TTL)`. Exposer `thinkingSince`.
- Create: `web/ui/src/components/thinking-line.tsx`.
- Modify: `web/ui/src/routes/session.tsx` : insérer la ligne entre `<Timeline>` et `<AttentionPanel>`.

**Interfaces:**
- Consumes: `nextSignal`, `thinkingSince`, `elapsed` de Task 4, via `../../../../clients/shared/thinking`, le même chemin relatif que les autres imports partagés.
- Produces: `export function ThinkingLine({ since }: { since: number })`.

- [ ] **Step 1: `ThinkingLine`.**
  - Une icône lucide `Brain` (14 px) et le texte `Thinking… {elapsed(Date.now() - since)}`, en couleur d'accent, taille 13 px.
  - Même largeur et mêmes marges que `AttentionPanel` : `mx-auto w-full max-w-reading px-3 sm:px-6`.
  - Re-rendu par un `setInterval` d'une seconde, nettoyé au démontage.
  - Pas d'`aria-live`.
- [ ] **Step 2: Brancher la ligne dans `session.tsx`.** Elle n'apparaît que si `active?.status === 'RUNNING'` et `thinkingSince(sessionId) !== null`.
- [ ] **Step 3: Vérifier.** Dans `web/ui` : `npm run typecheck`, `npm run lint` et `npm run build` passent.
- [ ] **Step 4: Contrôle visuel.**
  - Lancer le web contre un Core local (skill `run`) et un job Claude qui réfléchit.
  - La ligne apparaît, le compteur avance, et elle disparaît quand l'agent écrit ou lance un outil.
  - Même chose sur une largeur de 375 px.
- [ ] **Step 5: Message de commit proposé :** `feat(web): show when the agent is thinking`, couvrant Task 4 et Task 5.

### Task 6: VS Code — la même ligne

**Files:**
- Modify: `clients/vscode/src/conversation/panel.ts`.
  - `activity` devient un `Signal`, alimenté par `nextSignal(this.activity, activity, ACTIVITY_FOR)`.
  - `view()` renseigne `thinkingFor` (durée écoulée au moment de l'envoi), via un helper `thinkingFor(signal, now)`.
- Modify: `clients/vscode/src/conversation/protocol.ts` : ajouter à `SessionView` un champ `thinkingFor?: number`, la durée de réflexion au moment de l'envoi. Une durée plutôt qu'une heure de début, parce que la webview peut avoir une autre horloge que l'extension (Remote-SSH, WSL) ; ce point vient de la relecture finale.
- Modify: `clients/vscode/src/webview/main.ts` : un élément `thinkingLine`, premier enfant de `bottom`.
- Modify: `clients/vscode/src/webview/style.css` : la règle `.thinking-line`.

**Interfaces:**
- Consumes: `nextSignal`, `thinkingSince`, `elapsed` de Task 4, via `../../../shared/thinking`.

- [ ] **Step 1: Côté panneau.** `thinkingFor` vaut `now - thinkingSince(this.activity, now, ACTIVITY_FOR)`, seulement si `active?.status === 'RUNNING'` et que la réflexion est en cours. Le minuteur d'expiration est armé à `ACTIVITY_FOR + 100` ms.
- [ ] **Step 2: Côté webview.**
  - Si `view.thinkingFor` est présent, ancrer `since = Date.now() - thinkingFor` à la réception, puis afficher `icon('sparkle')` et `Thinking… ${elapsed(Date.now() - since)}`, et démarrer un intervalle d'une seconde s'il n'y en a pas.
  - Sinon : masquer la ligne et arrêter l'intervalle.
- [ ] **Step 3: Vérifier.**
  - Dans `clients/vscode` : `npm run typecheck`, `npm run lint` et `npm test` passent.
  - Relire que l'intervalle est arrêté sur chaque chemin qui masque la ligne.
- [ ] **Step 4: Contrôle visuel**, dans une extension de développement si possible, sinon le noter comme non vérifié. Même scénario qu'en Task 5.
- [ ] **Step 5: Message de commit proposé :** `feat(vscode): show when the agent is thinking`.

### Task 7: Vérification d'ensemble

- [ ] **Step 1: Suites Go et build.**
  - `go build ./...`.
  - `env -u THREAVIA_BACKEND_UNSANDBOXED_MONITORS go test ./internal/backends/... -count=1` passe.
- [ ] **Step 2: Sonde réelle.**
  - Un fichier de test temporaire, sous build tag `liveprobe` et supprimé ensuite, fait tourner le vrai runner Claude avec un prompt qui fait réfléchir (sonnet, effort high).
  - Assertion : au moins un `thinking`, et `agent.working` après la réflexion.
- [ ] **Step 3: Mettre la spec à jour.** Passer son statut à « approuvée », avec la note « icône au lieu du glyphe ✻, selon `DESIGN.md` ».
- [ ] **Step 4: Rendre compte à Thomas**, avec les messages de commit proposés, sans committer.
