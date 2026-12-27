import { manageMonitors } from './monitors';
import { manageMCP } from './mcp/manage';
import { ArtifactsView, type ArtifactNode } from './knowledge/artifacts';
import * as vscode from 'vscode';

import { ApiError } from './api/client';
import { askAboutThis } from './ask/ask';
import { Notifier, WaitingStatus } from './attention/notifier';
import { NotificationStatus, UpdateAnnouncer, WarningAnnouncer } from './notifications/status';
import { promptName, promptUrl } from './config';
import { ConversationPanels } from './conversation/panel';
import type { Core } from './cores/core';
import { coreIdOf, sessionRefOf, type SessionRef } from './cores/refs';
import { Cores } from './cores/registry';
import { hostOf, newCoreId } from './cores/settings';
import { VirtualDocuments } from './diff/documents';
import { manageDirectories } from './directories/manage';
import { manageSkills } from './skills/manage';
import { createIdentity } from './identity';
import { CurrentProject } from './knowledge/current';
import { MemoryView } from './knowledge/memory';
import { TasksView } from './knowledge/tasks';
import { ProjectEditors } from './projects/editor';
import { InstructionEditors } from './instructions/editor';
import { PermissionEditors } from './permissions/editor';
import { openInBrowser, openSession, runOpenSession, setSessionOpener } from './sessions';
import { closeSessionViews, sessionRestored } from './session-views';
import { chooseNewSession } from './start/new';
import { pickBackend, pickProject } from './start/pickers';
import { ActivityBadge } from './tree/badge';
import { BackendsView } from './tree/backends';
import { UNTITLED, titleOf } from './tree/model';
import { isSnoozed, sessionsByTitle, snoozeBack, snoozeChoices } from '../../shared/sessions';
import { SidebarProvider, type Node, type NotificationNode, type RequestNode, type SessionNode } from './tree/provider';
import { PathResolver } from './workspace/resolve';
import { moveSessionToBackend } from './handoff';
import { Reviews } from './review/view';

/**
 * What the extension exposes to the code that builds on it: every Core, with
 * its client, stream and what waits there, rather than a second connection.
 */
export interface Threavia {
  cores: Cores;
}

export function activate(context: vscode.ExtensionContext): Threavia {
  const identity = createIdentity(context);

  // Documents the extension makes up are shared by every Core: their paths
  // start with the Core's id.
  const documents = new VirtualDocuments('threavia-diff');
  const artifactDocuments = new VirtualDocuments('threavia-artifact');
  const skillDocuments = new VirtualDocuments('threavia-skill');
  const cores = new Cores(context, identity, artifactDocuments);
  const reviews = new Reviews(cores);
  context.subscriptions.push(reviews);

  const sidebar = new SidebarProvider(cores);
  const tree = vscode.window.createTreeView('threavia.sidebar', {
    treeDataProvider: sidebar,
    dragAndDropController: sidebar,
    showCollapseAll: true,
  });
  sidebar.setVisible(tree.visible);

  // The conversation: one webview per Session, with what it opens — diffs,
  // artifacts, files — in the editor's own documents.
  const paths = new PathResolver();
  const panels = new ConversationPanels({ extensionUri: context.extensionUri, cores, documents, paths });
  setSessionOpener(
    (ref) => panels.open(ref),
    () => cores.ids,
  );

  // Tasks and Memory show one Project, the one the person last turned to.
  const currentProject = new CurrentProject(cores, context.workspaceState);
  const tasks = new TasksView(currentProject, cores);
  const memory = new MemoryView(currentProject, cores);
  const artifacts = new ArtifactsView(currentProject, cores);
  const backends = new BackendsView(cores);
  panels.onActiveProject = (coreId, projectId) => currentProject.follow(coreId, projectId);
  const projectEditors = new ProjectEditors((core, project, created) => {
    sidebar.reload(core.id);
    currentProject.reload();
    if (created) currentProject.follow(core.id, project.id);
  });
  const permissionEditors = new PermissionEditors();
  const instructionEditors = new InstructionEditors();

  /** A Session's title from what is already known, asking Core only as a last resort. */
  const sessionTitle = async (core: Core, sessionId: string): Promise<string> => {
    const known = sidebar.findSession(core.id, sessionId);
    if (known) return titleOf(known);
    const asking = [...core.attention.current.validations, ...core.attention.current.userInputs].find(
      (request) => request.scope.sessionId === sessionId,
    );
    if (asking?.context?.sessionTitle) return asking.context.sessionTitle;
    try {
      return titleOf((await core.client.snapshot(sessionId, 1)).session);
    } catch {
      return UNTITLED;
    }
  };

  context.subscriptions.push(
    cores,
    panels,
    paths,
    documents,
    artifactDocuments,
    skillDocuments,
    sidebar,
    tree,
    tree.onDidChangeVisibility((event) => sidebar.setVisible(event.visible)),
    tree.onDidChangeSelection((event) => {
      const node = event.selection[0];
      sidebar.select(node);
      const project = projectOf(node);
      if (project) currentProject.follow(project.coreId, project.projectId);
    }),
    currentProject,
    projectEditors,
    permissionEditors,
    instructionEditors,
    cores.onDidRemove((coreId) => permissionEditors.closeCore(coreId)),
    cores.onDidRemove((coreId) => instructionEditors.closeCore(coreId)),
    cores.on('effect', (core, effect) => { if (effect.kind === 'instructions') instructionEditors.changed(core.id, effect.path); }),
    cores.onDidRemove((coreId) => projectEditors.closeCore(coreId)),
    cores.on('event', (core, event) => {
      if (event.sessionId) {
        const ref = { coreId: core.id, sessionId: event.sessionId };
        if (event.type === 'session.archived') void closeSessionViews(ref);
        if (event.type === 'session.restored') sessionRestored(ref);
      }
      if (event.type === 'project.deleted' && typeof event.payload?.projectId === 'string') {
        projectEditors.closeProject(core.id, event.payload.projectId);
      }
    }),
    tasks,
    memory,
    artifacts,
    backends,
    new WaitingStatus(cores),
    new NotificationStatus(cores),
    new WarningAnnouncer(cores),
    new UpdateAnnouncer(cores, context.globalState),
    new ActivityBadge(cores, sidebar, tree),
    new Notifier(cores, sessionTitle),
  );

  const command = (name: string, run: (...args: never[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(name, run));

  // ------------------------------------------------------------- the Cores

  /**
   * The Core a command is about: the one its argument names (a Core's row, a
   * welcome link), the only one, or the one the person picks among
   * `candidates`.
   */
  const coreFor = async (target: unknown, title: string, candidates: Core[] = cores.list()): Promise<Core | undefined> => {
    const named = cores.get(coreIdOf(target));
    if (named) return named;
    return cores.pick(title, 'Which Core?', candidates);
  };

  /** Signs in to a Core once it answered, saying so when it does not. */
  const signIn = async (core: Core): Promise<void> => {
    if (core.state === 'connecting') await core.connection.settled;
    if (core.state === 'unreachable') await core.connection.start();
    if (core.state === 'unreachable') {
      void vscode.window
        .showErrorMessage(`${core.name} does not answer at ${core.url}.`, 'Set Core URL')
        .then((choice) => choice && vscode.commands.executeCommand('threavia.setCoreUrl', core.id));
      return;
    }
    if (core.state === 'signedOut') await core.auth.signIn();
  };

  command('threavia.addCore', async () => {
    const url = await promptUrl('Add a Threavia Core');
    if (!url) return;
    const existing = cores.list().find((core) => core.url === url);
    if (existing) {
      void vscode.window.showInformationMessage(`${existing.name} is already at ${url}.`);
      return;
    }
    const name = await promptName('Add a Threavia Core', url);
    if (!name) return;
    const core = await cores.add({ id: newCoreId(), name, url });
    if (core) await signIn(core);
  });

  command('threavia.removeCore', async (target?: unknown) => {
    const core = await coreFor(target, 'Remove a Core');
    if (!core) return;
    const choice = await vscode.window.showWarningMessage(
      `Remove ${core.name}?`,
      {
        modal: true,
        detail: `Its sign-in is forgotten and its conversations close. Nothing changes on the Core itself (${core.url}).`,
      },
      'Remove',
    );
    if (choice === 'Remove') await cores.remove(core.id);
  });

  command('threavia.renameCore', async (target?: unknown) => {
    const core = await coreFor(target, 'Rename a Core');
    if (!core) return;
    const name = await promptName(`Rename ${core.name}`, core.url, core.name);
    if (name && name !== core.name) await cores.update(core.id, { name });
  });

  // Kept from the time there was one Core: with none, it adds one; otherwise
  // it changes the address of the one picked.
  command('threavia.setCoreUrl', async (target?: unknown) => {
    if (cores.list().length === 0) return vscode.commands.executeCommand('threavia.addCore');
    const core = await coreFor(target, 'Set Core URL');
    if (!core) return;
    const url = await promptUrl(`The URL of ${core.name}`, core.url);
    if (url === undefined) return;
    // The same URL saved again changes nothing, so it is taken as "try again".
    if (url === core.url) return core.connection.start();
    // A name that was only the host follows the new host.
    const name = core.name === hostOf(core.url) ? hostOf(url) : core.name;
    await cores.update(core.id, { url, name });
    await core.connection.settled;
    if (core.state === 'signedOut') await core.auth.signIn();
  });

  command('threavia.signIn', async (target?: unknown) => {
    if (cores.list().length === 0) return vscode.commands.executeCommand('threavia.addCore');
    // Picked among the Cores that still need it, when nothing names one.
    const waiting = cores.list().filter((core) => !core.ready);
    const core = await coreFor(target, 'Sign in to Threavia', waiting.length > 0 ? waiting : cores.list());
    if (core) await signIn(core);
  });

  command('threavia.signOut', async (target?: unknown) => {
    const core = await coreFor(
      target,
      'Sign out of Threavia',
      cores.list().filter((candidate) => candidate.auth.signedIn),
    );
    if (!core) return;
    await core.auth.signOut();
    void vscode.window.showInformationMessage(cores.several ? `Signed out of ${core.name}.` : 'Signed out of Threavia.');
  });

  // A preference of the account, not of this editor: the Web and every
  // other device follow it.
  command('threavia.toggleSessionModel', async () => {
    const core = await cores.pick('Session Model and Effort', 'Which Core?', cores.list().filter((candidate) => candidate.ready));
    if (!core) return;
    const show = !core.preferences.current.showSessionModel;
    try {
      await core.preferences.update({ showSessionModel: show });
      void vscode.window.showInformationMessage(show
        ? 'Session lists now show the model and effort of each session\'s next job, on every client of this account.'
        : 'Session lists no longer show the model and effort.');
    } catch (error) {
      void vscode.window.showErrorMessage(`The preference was not saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  command('threavia.refresh', async (target?: unknown) => {
    if (cores.list().length === 0) return vscode.commands.executeCommand('threavia.addCore');
    const named = cores.get(coreIdOf(target));
    for (const core of named ? [named] : cores.list()) {
      if (!core.ready) {
        void core.connection.start();
        continue;
      }
      sidebar.reload(core.id);
      void core.attention.refresh();
    }
    currentProject.reload();
    tasks.reload();
    memory.reload();
    artifacts.reload();
    backends.reload();
  });

  command('threavia.switchProject', async () => {
    if (await ensureReady()) await currentProject.choose();
  });
  tasks.register(command, context.subscriptions);
  memory.register(command, context.subscriptions);

  command('threavia.showWaiting', async () => {
    await vscode.commands.executeCommand('threavia.sidebar.focus');
    // Every Core with something waiting has its Waiting node opened; the
    // first one is where the focus goes.
    const ready = cores.ready();
    const waiting = ready.filter(
      (core) => core.attention.current.validations.length + core.attention.current.userInputs.length > 0,
    );
    let focus = true;
    for (const core of waiting.length > 0 ? waiting : ready.slice(0, 1)) {
      await tree.reveal(sidebar.waitingNode(core.id), { expand: true, select: focus, focus });
      focus = false;
    }
  });

  command('threavia.showNotifications', async () => {
    await vscode.commands.executeCommand('threavia.sidebar.focus');
    // Every Core with something unread has its Notifications node opened.
    const ready = cores.ready();
    const notified = ready.filter((core) => core.notifications.current.length > 0);
    let focus = true;
    for (const core of notified.length > 0 ? notified : ready.slice(0, 1)) {
      await tree.reveal(sidebar.notificationsNode(core.id), { expand: true, select: focus, focus });
      focus = false;
    }
  });

  command('threavia.openSession', (target: unknown, second?: unknown) => runOpenSession(target, second));

  /** Whether a Core can be asked now, offering the sign-in when none can. */
  const ensureReady = async (): Promise<boolean> => {
    if (cores.list().length === 0) {
      await vscode.commands.executeCommand('threavia.addCore');
      return cores.ready().length > 0;
    }
    if (cores.ready().length > 0) return true;
    void vscode.window
      .showInformationMessage('Sign in to Threavia first.', 'Sign In')
      .then((choice) => choice && vscode.commands.executeCommand('threavia.signIn'));
    return false;
  };

  /** The Core a new Session or a question goes to: picked among those that can be asked. */
  const readyCore = async (title: string, target?: unknown): Promise<Core | undefined> => {
    if (!(await ensureReady())) return undefined;
    return coreFor(target, title, cores.ready());
  };

  command('threavia.open', () => vscode.commands.executeCommand('workbench.view.extension.threavia'));

  command('threavia.setDefaultBackend', async (target?: unknown) => {
    const core = await readyCore('Default backend', target);
    if (!core?.ready) return;
    try {
      const node = target as { type?: string; backend?: { id: string } } | undefined;
      const backend = node?.type === 'backend' && node.backend ? node.backend : await pickBackend(core.client, 'Default backend');
      if (!backend) return;
      await core.client.setDefaultBackend(backend.id);
      backends.reload();
    } catch (error) { failed(error, 'Default backend not saved'); }
  });

  command('threavia.clearDefaultBackend', async (target?: unknown) => {
    const core = await readyCore('Default backend', target);
    if (!core?.ready) return;
    try { await core.client.setDefaultBackend(null); backends.reload(); }
    catch (error) { failed(error, 'Default backend not cleared'); }
  });

  command('threavia.manageMonitors', async (target?: unknown) => {
    const ref = (target ? sessionRefOf(target, cores.ids) : undefined) ?? panels.activeSession;
    const core = ref && cores.get(ref.coreId);
    if (!ref || !core) { void vscode.window.showInformationMessage('Open a session to inspect its monitors.'); return; }
    try { await manageMonitors(core, ref.sessionId); sidebar.invalidateSessions(core.id); } catch (error) { failed(error, 'Background monitors could not be managed'); }
  });

  command('threavia.manageMCP', async (target?: unknown) => {
    const core = await readyCore('MCP servers', target);
    if (!core?.ready) return;
    try { await manageMCP(core); } catch (error) { failed(error, 'MCP servers could not be managed'); }
  });

  command('threavia.manageDirectories', async (target?: unknown) => {
    const core = await readyCore('Known directories', target);
    if (!core?.ready) return;
    try {
      const node = target as { type?: string; project?: { id: string } } | undefined;
      const project = node?.type === 'project' && node.project ? await core.client.project(node.project.id) : (currentProject.core?.id === core.id ? currentProject.project : undefined);
      await manageDirectories(core, project);
    } catch (error) { failed(error, 'Directories could not be managed'); }
  });

  command('threavia.manageSkills', async (target?: unknown) => {
    const core = await readyCore('Skills', target);
    if (!core?.ready) return;
    try {
      const node = target as { type?: string; project?: { id: string } } | undefined;
      const project = node?.type === 'project' && node.project ? await core.client.project(node.project.id) : (currentProject.core?.id === core.id ? currentProject.project : undefined);
      await manageSkills(core, skillDocuments, project);
    } catch (error) { failed(error, 'Skills could not be managed'); }
  });

  command('threavia.managePermissions', async (target?: unknown) => {
    const core = await readyCore('Permissions', target);
    if (!core?.ready) return;
    try {
      const node = target as { type?: string; project?: { id: string; name: string }; backend?: { id: string; name: string }; session?: { id: string; title?: string } } | undefined;
      let path = '/api/v1/me/policy';
      let label = 'Instance defaults';
      if (node?.type === 'project' && node.project) { path = `/api/v1/projects/${node.project.id}/policy`; label = node.project.name; }
      else if (node?.type === 'backend' && node.backend) { path = `/api/v1/backends/${node.backend.id}/policy`; label = node.backend.name; }
      else if (node?.type === 'session' && node.session) { path = `/api/v1/sessions/${node.session.id}/policy`; label = node.session.title || 'Session'; }
      else {
        const scope = await vscode.window.showQuickPick(['Instance defaults', 'Backend', 'Project', 'Session'], { title: 'Permissions', placeHolder: 'Which level do you want to manage?', ignoreFocusOut: true });
        if (!scope) return;
        if (scope === 'Backend') {
          const backend = await pickBackend(core.client, 'Permissions');
          if (!backend) return;
          path = `/api/v1/backends/${backend.id}/policy`; label = backend.name;
        } else if (scope === 'Project' || scope === 'Session') {
          const project = await pickProject(core.client, core.projectSetting, 'Permissions', 'Which Project?', core.id);
          if (!project) return;
          path = `/api/v1/projects/${project.id}/policy`; label = project.name;
          if (scope === 'Session') {
            const sessions = sessionsByTitle(await core.client.sessions(project.id));
            const selected = await vscode.window.showQuickPick(sessions.map((session) => ({ label: titleOf(session), session })), { title: 'Session permissions', ignoreFocusOut: true });
            if (!selected) return;
            path = `/api/v1/sessions/${selected.session.id}/policy`; label = titleOf(selected.session);
          }
        }
      }
      await permissionEditors.open(core, path, label);
    } catch (error) { failed(error, 'Permissions could not be opened'); }
  });

  command('threavia.manageInstructions', async (target?: unknown) => {
    const core = await readyCore('Instructions', target);
    if (!core?.ready) return;
    try {
      const node = target as { type?: string; project?: { id: string; name: string }; backend?: { id: string; name: string } } | undefined;
      let path = '/api/v1/me/instructions';
      let label = 'Global';
      if (node?.type === 'project' && node.project) { path = `/api/v1/projects/${node.project.id}/instructions`; label = node.project.name; }
      else if (node?.type === 'backend' && node.backend) { path = `/api/v1/backends/${node.backend.id}/instructions`; label = node.backend.name; }
      else {
        const scope = await vscode.window.showQuickPick(['Global', 'Backend', 'Project'], { title: 'Instructions', placeHolder: 'Which level do you want to manage?', ignoreFocusOut: true });
        if (!scope) return;
        if (scope === 'Backend') {
          const backend = await pickBackend(core.client, 'Instructions');
          if (!backend) return;
          path = `/api/v1/backends/${backend.id}/instructions`; label = backend.name;
        } else if (scope === 'Project') {
          const project = await pickProject(core.client, core.projectSetting, 'Instructions', 'Which Project?', core.id);
          if (!project) return;
          path = `/api/v1/projects/${project.id}/instructions`; label = project.name;
        }
      }
      await instructionEditors.open(core, path, label);
    } catch (error) { failed(error, 'Instructions could not be opened'); }
  });

  command('threavia.newProject', async (target?: unknown) => {
    const core = await readyCore('New Project', target);
    if (core?.ready) projectEditors.open(core);
  });

  for (const action of ['edit', 'rename', 'delete'] as const) {
    command(`threavia.${action}Project`, async (node?: Node) => {
      const title = `${action === 'edit' ? 'Edit' : action === 'rename' ? 'Rename' : 'Delete'} Project`;
      const core = await readyCore(title, node);
      if (!core?.ready) return;
      try {
        const project = node?.type === 'project'
          ? await core.client.project(node.project.id)
          : await pickProject(core.client, core.projectSetting, title, 'Which Project?', core.id);
        if (!project) return;
        if (action === 'edit') {
          projectEditors.open(core, project);
          return;
        }
        if (action === 'rename') {
          const name = await vscode.window.showInputBox({
            title, value: project.name, prompt: 'The new name appears on all clients.', ignoreFocusOut: true,
            validateInput: (value) => value.trim() ? undefined : 'Enter a project name.',
          });
          if (name === undefined || !name.trim() || name.trim() === project.name) return;
          await core.client.renameProject(project.id, name.trim());
        } else {
          const choice = await vscode.window.showWarningMessage(`Permanently delete “${project.name}”?`, { modal: true, detail: 'Deletes its sessions, history, tasks, memory, schedules, skills and artifacts. Backend files and backend instances are kept. Stop all unfinished jobs first.' }, 'Delete permanently');
          if (choice !== 'Delete permanently') return;
          await core.client.deleteProject(project.id);
          projectEditors.closeProject(core.id, project.id);
        }
        sidebar.reload(core.id);
        currentProject.reload();
      } catch (error) {
        failed(error, action === 'edit' ? 'Project could not be opened' : `Project not ${action === 'rename' ? 'renamed' : 'deleted'}`);
      }
    });
  }

  command('threavia.ask', async (uri?: vscode.Uri) => {
    const core = await readyCore('Ask Threavia');
    if (core) await askAboutThis(core, cores.several, uri instanceof vscode.Uri ? uri : undefined);
  });

  // From a Project's row the Core and the Project are known; from the view's
  // title bar or the command palette they are asked first.
  command('threavia.newSession', async (node?: Node) => {
    const core = await readyCore('New Session', node);
    if (!core) return;
    const start = await chooseNewSession(core, cores.several, node?.type === 'project' ? node.project : undefined);
    if (start) await panels.openDraft(start);
  });

  command('threavia.openArtifact', (node: ArtifactNode) => artifacts.open(node));
  command('threavia.saveArtifact', (node: ArtifactNode) => artifacts.save(node));
  command('threavia.deleteArtifact', (node: ArtifactNode) => artifacts.remove(node));
  command('threavia.uploadArtifact', () => artifacts.upload());

  /** The Project of a row of the Sessions view, so Tasks and Memory follow the selection. */
  const projectOf = (node: Node | undefined): { coreId: string; projectId: string } | undefined => {
    if (node?.type === 'project') return { coreId: node.coreId, projectId: node.project.id };
    if (node?.type === 'session') return { coreId: node.coreId, projectId: node.session.projectId };
    if (node?.type === 'request') {
      const projectId = sidebar.findSession(node.coreId, node.item.sessionId)?.projectId;
      return projectId ? { coreId: node.coreId, projectId } : undefined;
    }
    return undefined;
  };

  // From a sidebar row, or from the title bar of the conversation in front,
  // which hands the command nothing that names the Session.
  const targetSession = (target: unknown): SessionRef | undefined =>
    (target ? sessionRefOf(target, cores.ids) : undefined) ?? panels.activeSession;

  const reviewAction = async (work: () => Promise<unknown>) => {
    try { await work(); } catch (error) { void vscode.window.showErrorMessage(`Review action did not complete: ${error instanceof Error ? error.message : String(error)}. Your saved drafts are preserved.`); }
  };
  command('threavia.openReview', (target: unknown) => { const ref = targetSession(target); if (ref) return reviewAction(() => reviews.open(ref)); });
  command('threavia.review.action', (action: string) => reviewAction(() => reviews.execute(action)));
  command('threavia.review.refresh', () => reviewAction(() => reviews.execute('refresh')));
  command('threavia.review.openFile', (node: Parameters<Reviews['openFile']>[0]) => reviewAction(() => reviews.openFile(node)));
  command('threavia.review.openThread', (id: string) => reviewAction(() => reviews.openThread(id)));
  command('threavia.review.saveComment', async (reply: vscode.CommentReply) => { try { await reviews.saveComment(reply); } catch (error) { void vscode.window.showErrorMessage(`Draft not saved: ${error instanceof Error ? error.message : 'Unexpected error'}. Retry without discarding your input.`); throw error; } });
  command('threavia.review.resolve', (thread: vscode.CommentThread) => reviewAction(() => reviews.resolve(thread)));
  command('threavia.review.editDraft', (comment: Parameters<Reviews['editDraft']>[0]) => reviews.editDraft(comment));
  command('threavia.review.saveEditedDraft', (comment: Parameters<Reviews['saveEditedDraft']>[0]) => reviewAction(() => reviews.saveEditedDraft(comment)));
  command('threavia.review.cancelEditDraft', () => reviewAction(() => reviews.cancelEditDraft()));
  command('threavia.review.deleteDraft', (comment: Parameters<Reviews['deleteDraft']>[0]) => reviewAction(() => reviews.deleteDraft(comment)));
  command('threavia.review.viewed', (node: Parameters<Reviews['fileAction']>[0]) => reviewAction(() => reviews.fileAction(node, 'seen')));
  command('threavia.review.fileComment', (node: Parameters<Reviews['fileAction']>[0]) => reviewAction(() => reviews.fileAction(node, 'comment')));

  command('threavia.openInBrowser', (target: unknown) => {
    const ref = targetSession(target);
    const core = cores.get(ref?.coreId);
    if (ref && core) return openInBrowser(core.url, ref.sessionId);
  });

  command('threavia.pinSession', (target: unknown) => pin(targetSession(target), true));
  command('threavia.unpinSession', (target: unknown) => pin(targetSession(target), false));

  command('threavia.snoozeSession', async (target: unknown) => {
    const ref = targetSession(target);
    const core = cores.get(ref?.coreId);
    if (!ref || !core) return;
    try {
      const session = (await core.client.snapshot(ref.sessionId, 1)).session;
      const now = new Date();
      type Choice = vscode.QuickPickItem & { wake?: true; until?: Date; change?: true };
      const when = (until?: Date) => until
        ? until.toDateString() === now.toDateString()
          ? until.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
          : `${until.toLocaleDateString(undefined, { weekday: 'short' })} ${until.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`
        : 'at the next message';
      const items: Choice[] = [
        ...(isSnoozed(session) ? [
          { label: '$(bell) Wake up now', description: `back ${snoozeBack(session, now)}`, wake: true } as Choice,
          { label: 'Snooze until', kind: vscode.QuickPickItemKind.Separator } as Choice,
        ] : []),
        ...snoozeChoices(now).map((choice): Choice => ({ label: choice.label, description: when(choice.until), until: choice.until, change: choice.until ? undefined : true })),
      ];
      const picked = await vscode.window.showQuickPick(items, {
        title: `Snooze: ${session.title || 'Untitled session'}`,
        placeHolder: 'It comes back unread; a request waiting for you brings it back at once',
      });
      if (!picked) return;
      if (picked.wake) await core.client.unsnoozeSession(ref.sessionId);
      else await core.client.snoozeSession(ref.sessionId, picked.until);
      sidebar.invalidateSessions(core.id);
    } catch (error) {
      failed(error, 'Not snoozed');
    }
  });

  const pin = async (ref: SessionRef | undefined, pinned: boolean) => {
    const core = cores.get(ref?.coreId);
    if (!ref || !core) return;
    try {
      await core.client.pinSession(ref.sessionId, pinned);
      // The stream says so too; doing it here is what makes the click count
      // when this window's stream is down.
      sidebar.invalidateSessions(core.id);
      panels.refresh(ref);
    } catch (error) {
      failed(error, pinned ? 'Not pinned' : 'Not unpinned');
    }
  };

  /** The Core of a row a context menu was opened on. */
  const coreOf = (node: { coreId: string }): Core | undefined => cores.get(node.coreId);

  command('threavia.renameSession', async (node: SessionNode) => {
    const core = coreOf(node);
    if (!core) return;
    const title = await vscode.window.showInputBox({
      title: 'Rename the session',
      value: node.session.title,
      validateInput: (value) => (value.trim() ? undefined : 'A session needs a title.'),
    });
    if (title === undefined || title.trim() === node.session.title) return;
    try {
      await core.client.renameSession(node.session.id, title.trim());
      sidebar.invalidateSessions(core.id);
    } catch (error) {
      failed(error, 'Not renamed');
    }
  });

  // Archiving is not deleting, so it asks for no confirmation: the message
  // that says it happened carries the way back.
  command('threavia.archiveSession', async (target: unknown) => {
    const ref = targetSession(target);
    const core = cores.get(ref?.coreId);
    if (!ref || !core) return;
    const title = await sessionTitle(core, ref.sessionId);
    try {
      await core.client.archiveSession(ref.sessionId);
      await closeSessionViews(ref);
      sidebar.invalidateSessions(core.id);
    } catch (error) {
      return failed(error, 'Not archived');
    }
    const choice = await vscode.window.showInformationMessage(`Archived “${title}”.`, 'Undo');
    if (!choice) return;
    try {
      await core.client.restoreSession(ref.sessionId);
      sessionRestored(ref);
      sidebar.invalidateSessions(core.id);
    } catch (error) {
      failed(error, 'Not restored');
    }
  });

  command('threavia.moveSessionToBackend', async (target: unknown) => {
    const ref = targetSession(target);
    const core = cores.get(ref?.coreId);
    if (!ref || !core) return;
    try {
      if (!(await moveSessionToBackend(core.client, ref.sessionId))) return;
      core.invalidateBackends();
      sidebar.invalidateSessions(core.id);
      panels.refresh(ref);
    } catch (error) {
      failed(error, 'Not moved');
    }
  });

  command('threavia.refreshRepository', async (node: SessionNode) => {
    const core = coreOf(node);
    if (!core) return;
    try {
      const repo = await vscode.window.withProgress(
        { location: { viewId: 'threavia.sidebar' }, title: 'Asking origin…' },
        () => sidebar.refreshRepository(core.id, node.session.id),
      );
      if (repo?.fetchError) void vscode.window.showWarningMessage(`Origin did not answer: ${repo.fetchError}`);
    } catch (error) {
      failed(error, 'Not refreshed');
    }
  });

  command('threavia.approve', async (node: RequestNode) => {
    const core = coreOf(node);
    const request = node.item.kind === 'validation' ? core?.attention.findValidation(node.item.id) : undefined;
    if (core && request) await core.answers.decide(request, true);
  });
  command('threavia.deny', async (node: RequestNode) => {
    const core = coreOf(node);
    const request = node.item.kind === 'validation' ? core?.attention.findValidation(node.item.id) : undefined;
    if (core && request) await core.answers.decide(request, false);
  });
  command('threavia.answer', async (node: RequestNode) => {
    const core = coreOf(node);
    const request = node.item.kind === 'input' ? core?.attention.findUserInput(node.item.id) : undefined;
    if (core && request) await core.answers.ask(request);
  });

  // Joining opens the conversation at once; reading it follows and reaches
  // the other clients through the stream.
  command('threavia.notification.join', async (node: NotificationNode) => {
    const core = coreOf(node);
    if (!core) return;
    void core.notifications.markRead(node.notification.id).catch((error) => failed(error, 'Not marked read'));
    await openSession({ coreId: core.id, sessionId: node.notification.scope.sessionId });
  });
  command('threavia.notification.dismiss', async (node: NotificationNode) => {
    const core = coreOf(node);
    if (core) await core.notifications.markRead(node.notification.id).catch((error) => failed(error, 'Not dismissed'));
  });
  command('threavia.notifications.dismissAll', async (target?: Node) => {
    const core = await coreFor(target, 'Dismiss all notifications', cores.ready().filter((candidate) => candidate.notifications.current.length > 0));
    if (core) await core.notifications.markAllRead().catch((error) => failed(error, 'Not dismissed'));
  });

  void cores.start();
  return { cores };
}

export function deactivate() {
  // Everything is in context.subscriptions, disposed by the editor.
}

function failed(error: unknown, outcome: string) {
  const reason = error instanceof ApiError || error instanceof Error ? error.message : String(error);
  void vscode.window.showErrorMessage(`${outcome}: ${reason}`);
}
