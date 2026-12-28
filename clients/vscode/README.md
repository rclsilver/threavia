# Threavia for VS Code

Follow and answer your Threavia agents without leaving the editor: what waits
for you, your pinned sessions, every Project's sessions with what each one is
doing, and a Project's tasks and decisions, kept live from Core's event stream;
from one Threavia Core or from several at once.

Each conversation, including a new session's draft, opens in its own locked
editor group. Files, diffs and artifact previews open in a separate group;
opening the same session again brings its existing conversation forward.
Turn `threavia.conversations.ownGroup` off to open conversations as tabs of
the active group instead, as on a small screen.

The Memory view's **Switch Memory Scope…** button selects the current project
or **Global** memory on a Core. Global facts survive deleting a project, and
pinned global decisions are read by agents in all your projects on that Core.

- **Sidebar.** The Threavia view in the activity bar lists what waits for you
  (approvals and questions, across every Project), your pinned sessions, and
  each Project's sessions in the web client's order: those waiting for you,
  those working, those finished — or back from a snooze — since you last read
  them, the rest by last activity, and snoozed ones last. Pinned sessions keep
  alphabetical order. A session's row shows whether it is working, queued,
  waiting for you, held by a backend that is offline or out of quota (a
  warning), or holds a reply or a failure you have not read yet.
  **Snooze…** in a session's context menu puts it out of the way for an hour,
  until this evening, tomorrow morning, next week, or until the agent says
  something new; it comes back unread, and opening it forgets the snooze. A
  request waiting for you is never hidden by a snooze. A Project, and a Core's
  row when several are connected, say
  how many requests wait and how many sessions are unread under them; the
  Threavia icon of the activity bar counts both, even while the view is
  closed. A session is read once the focus is in its conversation, in a
  focused window, here or in any other client; one only showing beside the
  editor or the terminal you work in stays unread. Hover or select it to
  see its branch, how far it is from its upstream and what is left to
  commit. Right-click a
  session to pin, rename, archive, refresh its repository from origin, or open
  it in the browser. **Move to Backend…** moves it to another backend while
  nothing runs or waits in it: pick the backend, then confirm after reading
  what changes (fresh provider session, working directory there, missing
  local skills, a model or effort that backend lacks going back to its
  default). Archiving closes its conversation, permissions, diffs and
  artifact previews across editor groups, including when archived from another
  client. Undo restores the session; open it again to resume the conversation.
  **Threavia: Open Threavia** focuses this dedicated activity-bar container,
  independently of Explorer. Tasks, Memory and Backends start collapsed so
  Sessions can use its height; VS Code keeps your later layout choices.
  Create a Project with the folder-plus button or **Threavia: New Project…**;
  when several Cores are connected, choose which one owns it (or right-click
  that Core). Enter its name and optional description in an editor tab. The
  new Project appears in Sessions and becomes current in Tasks and Memory.
  Right-click a Project to edit its name, description and multiline instructions,
  rename it, or permanently delete it. These actions are also in the command
  palette. The form keeps your input after a failed save so you can retry.
  Deletion asks for confirmation, removes its sessions and Core data, keeps
  backend files, and refuses unfinished work.
- **Backends.** The Backends view identifies Claude and Codex by icon and shows
  every reported quota window, provider status, threshold and reset. Expand a
  quota for its values and provider details. No report is displayed as unknown,
  never as zero usage.
  Right-click a backend to set or clear the default; **Set Default Backend…**
  also appears in the command palette. This account's choice is shared with
  the web client on this Core and proposed first for new sessions.
- **Known directories.** **Threavia: Manage Known Directories…**, also on a
  Project or Core's context menu, manages project directories and global
  directories shared by your projects. Create or edit their metadata, add or
  update paths on backends, and forget paths or entries. Forgetting never
  removes files, and a directory used by a session cannot be forgotten.
- **Skills.** **Threavia: Manage Skills…**, also on a Project or Core's context
  menu, manages project skills and global skills shared by your projects.
  Install from a git repository, an archive URL, a local `.zip` or `.tar.gz`,
  or a local folder holding `SKILL.md` (without its `.git`). Read the files an
  agent is given, turn a global skill off in one project, make a project skill
  global, or uninstall one. Changes apply to the next Job.
- **Permissions.** **Threavia: Manage Permissions…** edits instance, backend,
  project or session permissions in an editor tab. Project, session and backend
  rows also offer it in their context menu. Set the mode, switches, limits and
  rules, or return to parent defaults; inherited rules stay separate. What the
  reviewer should know is set here only for a session; above it, it belongs to
  the instructions.
- **Instructions.** **Threavia: Instructions…** edits the global, backend or
  project agent and supervisor instructions in an editor tab, with what the
  levels above already say shown beside them. Project and backend rows also
  offer it in their context menu. Levels only add to each other, the narrower
  one winning a conflict, and changes apply from the next job. For a project,
  **Preview…** asks for a backend and shows the two texts a job would read.
- **Notifications.** An approval or a question pops up once, with Approve and
  Deny, or its choices and Answer…, right there. Work that ends in a session
  you are not looking at says so quietly. A request's notification disappears
  when it is answered, including on another device, or abandoned by an interrupt.
  Dismissing the notification leaves the request in Waiting.
- **Agent notifications.** An agent can tell you something without asking: an
  INFO or a WARNING attached to its session, listed under **Notifications** in
  the sidebar, warnings first. Click one to join its conversation, or dismiss
  it from its row; either marks it read on every device. A new warning also
  pops up once (`threavia.notifications.agentWarnings`).
- **Updates.** When this extension is older than Core, Core has a newer
  release, or one of your backends is older than Core, it says so once and
  lists it at the top of **Notifications** until it is done; the backend's row
  in **Backends** reads *update needed*. See `docs/updates.md`.
- **Model and effort in the session list.** Off by default. **Show or Hide
  the Model and Effort of Sessions**, in the sidebar's `…` menu, adds to each
  session's row the model and effort its next job uses. It is a preference of
  your account on the Core, shared with the Web (Settings → Appearance) and
  every device.
- **Status bar.** `$(inbox) N` while something waits, on every Core together;
  click it to see what. `$(bell-dot) N` beside it counts unread agent
  notifications, on a warning background when one of them is a WARNING.
- **Conversation.** Opening a session shows its conversation in an editor tab,
  in the colours of your theme: what you asked, what the agent said
  (markdown), its tool calls (one line each, click for the input and output),
  the files each job changed, what it published, and how each job ended, with
  its duration, tokens and cost. A finished job folds its steps into one
  "N steps" line. It follows the latest line like a chat until you scroll up;
  the message you are reading the answer to stays pinned at the top, and
  reaching the top loads earlier history. The header says whether the agent
  is working or waiting for you, on which backend, and on which branch.
  - **Answer in place.** Approvals and questions for this session sit above
    the field, with Approve and Deny, the choices, or a free answer; they go
    away as soon as they are answered anywhere.
  - **Write.** Enter sends, Shift+Enter is a newline. While a job runs, choose
    Queue, Next step or Interrupt (as far as the backend allows), and Stop it
    with the button or Escape. What you were writing is kept until sent.
  - **Commands and files.** Type `/` at the start of a message for the
    session's Skills, written in the form its provider reads
    (`/threavia-skills:name` for Claude, `$name` for Codex), and for commands:
    `/model`, `/effort`, `/next`, `/now`, `/stop`, `/rename <name>` to
    rename the session without sending anything, and `/backend` to move it to
    another backend while nothing runs (a model or effort that backend lacks
    goes back to its default). Type `@` to name a file or
    directory of the working directory, listed by the backend (it needs a
    backend with the `WORKSPACE_FILES` feature). The arrows move through the
    list, Enter or Tab takes a line, Escape closes it without stopping
    anything.
  - **Bring back and rewrite.** In an empty field, ↑ brings back what you sent
    before in this session, ↓ goes forward again. **Edit** on a message still
    queued takes it back into the field with its files, before what you were
    writing; Alt+↑ does it for the last one. A message that started in the
    meantime keeps running, and you are told so.
  - **One line of controls.** Under the message field: the paperclip to attach
    files, the model pill, and while a job runs, Queue / Next step / Interrupt
    and Stop. The pill says the model and effort of the next job (`Default ·
    …` when the backend chooses); click it to change them in a Quick Pick, or
    type `/model` or `/effort`. Choices are saved for this session across
    devices; running work keeps its settings, and the Done line shows the
    model and effort it used. In a narrow panel the labels get shorter and
    Stop becomes an icon.
  - **Copy Markdown.** Copy an agent response with its original headings,
    lists, links and fenced code blocks, ready to paste into another application.
  - **Pin, unpin, open in the browser** from the tab's title bar.
  - **Archive.** The header's Archive button closes the session's views and
    offers Undo, just like archiving from the sidebar.
  - **Quotas.** Hover or focus the backend in the header, or click it, to see
    its full quota report. Claude and Codex refresh account quotas through their CLI every minute
    while connected, and forward quota events during jobs. The
    observation date remains visible when a refresh fails.
  - **Full width.** The header's Full width button lets the conversation use
    the editor's width. It is off by default and kept with the panel on reload.
  - **Files.** A path the agent wrote opens in the editor when it is in your
    workspace. In a "files changed" card, each file opens the editor's diff
    view, built from the diff the backend computes: the whole file when your
    workspace has it on either side of the change, the changed regions
    otherwise, and the raw diff when no comparison is possible (a binary file,
    a diff cut short).
  - **Media in prompts.** Paste or drop an image, or use **Attach files**, in a new or
    existing conversation. Remove a file before sending if needed. Up to eight
    files, totalling 3 MiB, go with a queued message; a file-only prompt works
    too. An unsuccessful send keeps the text and attachments for retry.
    PNG, JPEG, GIF and WebP reach Claude and Codex as native visual input;
    other files are placed in the agent's readable scratch directory.
  - **Artifacts.** Images appear in the conversation and open at full size.
    Audio and video have native playback controls. Open shows a media file or
    page in its own tab. Markdown opens as a rendered document with tables,
    lists and Mermaid diagrams; **Source** shows its original Markdown. Other
    text opens as a read-only document; Save as… downloads the original file.
    Playback depends on the formats supported by VS Code's embedded browser.
  - **Artifacts view.** The collapsed **Artifacts** sidebar follows the same
    Project as Tasks and Memory. Open, save or delete a row, upload files from
    its title bar, refresh, or switch Project. It shows the latest 200 files.
    Deleting an artifact also removes its conversation previews.
  - Panels come back after a reload of the window.
- **New session.** The **+** on a Project in the sidebar, in the view's title
  bar, or **Threavia: New Session** asks for the Project (unless you started
  from one), the backend and the working directory, the likely answer first
  each time, then opens a new session's conversation with the field ready.
  Nothing is created until you send the first message: that message starts
  the session, and the same tab becomes its conversation. Until then what you
  write is kept, one draft per Project, and comes back after a reload with
  its backend and directory; if Core refuses the start, it says why and the
  draft stays.
- **Ask Threavia about this.** Right-click in an editor (or a file in the
  Explorer), or run **Threavia: Ask Threavia About This…**: the selection, or
  the whole file, is sent with its path and lines and what you ask, to a new
  session (choose the Project, the backend, the working directory) or to a
  session from an alphabetical list, whose conversation then opens.
- **Tasks.** The Tasks view lists what a Project still owes, as the web
  client's Tasks page does: In progress, Ready to start, Waiting on other work
  (with what each one waits on), and Done, folded and counted. Each row offers
  its next step inline (Start, Mark done, Reopen); right-click for every
  status, Edit Title…, Edit Details…, Dependencies… (tick every task that
  must come first) and Delete…. **+** files a task: a title, details if you
  want them (Enter with nothing skips), then what it waits on. Clicking a task
  opens it as a read-only markdown preview, which follows the task as it
  changes.
- **Memory.** The Memory view lists a Project's decisions: what travels with
  every Job (the agent reads it before it starts), what is on record, and,
  folded, what was superseded and by what. A decision an agent recorded says
  "agent". The pin on a row makes it travel with every Job, or stops it;
  right-click to Supersede… (record the decision that replaces it) or
  Delete…. **+** records a decision: what was decided, why, and whether it
  travels with every Job. Each answer is one line in the editor's input box:
  the why of a decision is a sentence or two, and a document to write it in
  would be one more tab to find and close. Clicking a decision opens it as a
  markdown preview.
- **Which Project.** Both views show one Project, named next to their title
  (with its Core's name when there are several): the one of the session or
  Project last selected in the Sessions view, or of the conversation in front,
  kept with the workspace across a reload; until then the one a Core's
  `project` names, or your first. **Switch Project…** in their title bar
  chooses another, among the Projects of every Core. Both are kept live from
  the event stream, whoever made the change.

The extension tells Core when the editor has the focus, so your phone does not
ring for what you are already looking at.

## Install

Each [GitHub release](https://github.com/rclsilver/threavia/releases) carries a
`threavia-<version>.vsix`. Install it with **Extensions: Install from VSIX…**
in the command palette, or:

```sh
code --install-extension threavia-<version>.vsix
```

## Sign in

1. Open the Threavia view and choose **Add a Core**: its URL, such as
   `https://threavia.example.com`, or `http://localhost:8080` for a local Core,
   then the name it goes by (its host unless you say otherwise).
2. The extension asks that Core how it authenticates, and signs you in:
   - **OIDC**: your browser opens on your provider's sign-in page, then hands
     you back to the editor. The provider's client must allow the redirect
     `vscode://rclsilver.threavia/auth/callback` (and
     `vscode-insiders://rclsilver.threavia/auth/callback` for Insiders). Each
     Core names its own issuer and client, so this holds for the Keycloak
     client of every Core you add; Threavia's own deployment already allows it.
   - **Basic**: the editor asks for your username and password.
   - **None**: there is nothing to sign in to.

Tokens and passwords are kept in the editor's secret storage, one sign-in per
Core, and access tokens are renewed before they expire or before a request after
a pause. Temporary provider or network failures keep that sign-in and retry; a
refused refresh token asks you to sign in again. **Threavia: Sign Out**
forgets them; each Core's account also shows in the editor's Accounts menu,
and signs out from there.

## Several Cores

Every Core you add is connected at the same time: a Core at work and one on
your laptop, say. **Threavia: Add Core…** adds one (also in the view's `…`
menu); **Rename Core…**, **Set Core URL…** (its address), **Remove Core**,
**Sign In** and **Sign Out** act on one, from the command palette (which asks
which) or from the Core's row in the sidebar.

- **Sidebar.** With one Core, the sidebar is as described above. With several,
  each Core has a row (its name, its host, and whether it is connected,
  connecting, signed out, or not answering), and its own Waiting,
  Notifications, Pinned and Projects under it. A Core that cannot be asked says so under its row, with
  Sign In or Try Again, and the others carry on.
- **Status bar.** The count is the sum over every Core; its tooltip says how
  many wait where.
- **Notifications** come from every Core, and start with the Core's name.
- **New Session** and **Ask Threavia About This…** ask for the Core first,
  unless only one can be asked or you started from a Core's row.
- Conversations, drafts, diffs and documents each belong to their Core: two
  Cores can never mix up two sessions that happen to share an id.
- **Remove Core** asks first, then forgets its sign-in and closes its
  conversations. Nothing changes on the Core itself.

An earlier version's `threavia.coreUrl` (and `threavia.project`) becomes the
first entry of `threavia.cores` on the first start, sign-in included, and is
not read after that.

## Git status

The conversation header and the selected visible session in the sidebar read
their repository from the backend every five seconds while VS Code has focus.
They also refresh when the window regains focus, when work ends and when the
backend reconnects. A checkout or commit from a terminal therefore appears
without starting another Job. Hidden conversations stop polling; views of the
same Session share each read.

These reads do not fetch a remote. Ahead/behind counts compare with the last
fetched upstream. **Refresh from Origin** fetches it explicitly and updates
both the sidebar and any open conversation for that Session.

## Settings

| Setting | What it does |
| --- | --- |
| `threavia.cores` | The Cores to connect to, each `{ id, name, url, project? }`. `id` is generated; `project` names the Project of that Core you work in (by name or id): listed first and expanded, pinned sessions from other Projects name theirs, and Tasks and Memory show it until you turn to another. Edited by the commands above, or by hand. |
| `threavia.coreUrl`, `threavia.project` | Deprecated: moved into `threavia.cores` on the first start. |
| `threavia.clientName` | How this editor appears in your list of devices. Defaults to `VS Code — <hostname>`. |
| `threavia.conversations.ownGroup` | Open each conversation in its own locked editor group (default). Off: conversations, and the files, diffs and previews they open, become tabs of the active group. |
| `threavia.notifications.attention` | Notify when an agent asks for an approval or an answer. |
| `threavia.notifications.jobEnded` | Notify when work ends in a session that is not open. |

## Development

The extension is TypeScript bundled by esbuild into `dist/extension.js`, and
the conversation page into `dist/webview.js` and `dist/webview-style.css` (with
the codicon font). The page is plain DOM, styled only with the editor's
`--vscode-*` theme variables; it renders markdown with markdown-it, raw HTML
off, under a Content-Security-Policy that lets it load only its own files and
run only its own script. It has no network access: everything goes through the
extension's client. Its
API types are generated from [`api/openapi.yaml`](../../api/openapi.yaml), as
the web client's are.

```sh
cd clients/vscode
npm ci
npm run build        # or: npm run watch
npm test             # unit tests, no editor needed
npm run lint
npm run typecheck
npm run generate:api # after a change to the contract
npm run package      # threavia.vsix
```

From the repository root, `make vscode-check` runs the generated-types check,
the type check, lint and tests (it is part of `make verify`), and
`make vscode-package` builds the `.vsix`.

After installing or replacing a development VSIX, run **Developer: Reload
Window** so restored conversations load the new webview bundle.

To run it, open `clients/vscode` in VS Code and press **F5**: a second window
starts with the extension loaded, rebuilt first. Point it at a local Core with
**Threavia: Add Core…** (`http://localhost:8080`, mode `none`, needs no
sign-in); add a second one on another port to see the several-Core sidebar.

The code is split so that what can be tested without an editor is: `src/api`
(HTTP client, SSE stream, event effects), `src/auth/oidc.ts` and `pkce.ts`,
`src/tree/model.ts`, `src/attention/ledger.ts` and `src/cores/settings.ts` and
`refs.ts` (the Core list, its migration, and Core-qualified ids and URIs)
import nothing from `vscode`
and are covered by `test/`, as are the conversation's rules
(`src/conversation/timeline.ts` and `state.ts`, ported from the web client's
timeline), a new session's draft and how it becomes the session
(`src/conversation/draft.ts`), the diff reconstruction (`src/diff/unified.ts`), the "Ask" message
(`src/ask/message.ts`), the path matching (`src/workspace/paths.ts`), and how
Tasks and Decisions are grouped, which Project the views show and what they
send (`src/knowledge/model.ts`). The
rest turns them into views and commands; `src/webview` is the page.


### MCP servers

Use **Threavia: Manage MCP Servers** for native project activation, session
restrictions, server listing and backend connection diagnostics. Full declaration
editing, import previews and OAuth sign-in are available through its Web settings
link. Changes apply to subsequent Jobs; credentials remain on each backend.

Background monitoring is shown in session descriptions even after the agent's
Job ends. Use **Background Monitors** from a session's context menu or its
conversation title bar to inspect bounded output or stop one watch. The
command uses native editor controls. Activity is marked unconfirmed when its
backend is offline or the observation is stale.
