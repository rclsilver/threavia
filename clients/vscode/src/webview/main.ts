import { payloadOf, type Delivery, type Event, type UserInputRequest, type ValidationRequest } from '../api/types';
import { isLearningRequest } from '../../../shared/learnings';
import { artifactKind, bytes, clock, cost, duration, humanise, tokens } from '../conversation/format';
import type { BackendQuotas } from '../api/types';
import claudeIcon from '../../media/providers/claude.svg';
import codexIcon from '../../media/providers/codex.png';
import ollamaIcon from '../../media/providers/ollama.svg';
import { quotaPanel } from './quotas';
import { repositoryPanel } from './repository';
import type { DraftStart } from '../conversation/draft';
import type { HostMessage, PersistedState, SessionView, WebviewMessage } from '../conversation/protocol';
import { riskOf } from '../conversation/risk';
import {
  dayOf,
  describe,
  fileOfTool,
  foldDismissed,
  foldFinished,
  formatInput,
  messageAuthor,
  QUIET_LABEL,
  rowsOf,
  stepsLabel,
  stickyDay,
  stickyPrompt,
  summariseInput,
  toolName,
  withUnreadMarker,
  type Row,
} from '../conversation/timeline';
import { ago, headlineOf, toolLabel } from '../tree/model';
import { parsePathRef } from '../workspace/paths';
import { append, button, h, icon } from './dom';
import { Follower } from './follow';
import { renderMarkdown, renderQuestion } from './markdown';
import { createModelSettings } from './model-settings';
import { createSuggestions } from './suggestions';
import { composerCommands, promptHistory, recall, renameRequest } from '../../../shared/composer';
import { elapsed } from '../../../shared/thinking';

/**
 * The conversation, drawn in a webview.
 *
 * The extension sends the Session; this page draws it and says what the
 * person did. It looks like the editor because it is styled only with the
 * editor's theme variables, in whatever theme is on.
 */

interface VsCodeApi {
  postMessage(message: WebviewMessage): void;
  getState(): PersistedState | undefined;
  setState(state: PersistedState): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const saved: PersistedState = vscode.getState() ?? { sessionId: document.body.dataset.sessionId ?? '' };
// Both change once, when a draft's first message creates its Session: the
// page stays, and what it keeps for a reload says which Session it shows.
let sessionId = saved.sessionId || (document.body.dataset.sessionId ?? '');
let start: DraftStart | undefined = sessionId ? undefined : saved.start;
// The Core never changes: it is kept so a panel restored after a reload
// opens the same Session on the same Core.
const coreId = saved.coreId || document.body.dataset.coreId || undefined;

const post = (message: WebviewMessage) => vscode.postMessage(message);

// ------------------------------------------------------------------- state

let events: Event[] = [];
let view: SessionView | undefined;
let rows: Row[] = [];
let placedUnread: number | undefined;
let loadingEarlier = false;
let delivery: Delivery = saved.delivery ?? 'QUEUE';
const opened = new Set<number>(saved.opened ?? []);
const expanded = new Set<string>(saved.expanded ?? []);
/** Which paths the agent wrote exist in the workspace, as the editor answered. */
const resolved = new Map<string, boolean>();
const asked = new Set<string>();
/**
 * Whether a draft's first message is on its way. Until Core answers there is
 * no Session to add to, and a second message must not start a second one.
 */
let starting = false;
let sendingMessage = false;
let savingModel = false;
let attaching = 0;
let reservedBytes = 0;
let attachments = saved.attachments ?? [];
/** What the field offers after / and @, as the extension read it. */
let composerSources: { provider?: string; skills: { name: string; description?: string }[]; files: boolean } = { skills: [], files: false };
/** Which sent message the up arrow brought back; -1 while the field is the person's own. */
let recalled = -1;
const media = new Map<string, { source?: string; error?: string }>();
const mediaAsked = new Set<string>();
let fullWidth = saved.fullWidth === true;
const copyingResponses = new Map<number, (ok: boolean, error?: string) => void>();
document.body.classList.toggle('full-width', fullWidth);

function persist() {
  vscode.setState({
    coreId,
    sessionId,
    start,
    draft: field.value,
    attachments,
    delivery,
    fullWidth,
    opened: [...opened],
    expanded: [...expanded],
  });
}

// ---------------------------------------------------------------- skeleton

const title = h('h1', { class: 'title' });
const meta = h('div', { class: 'meta' });
const widthToggle = button(icon(fullWidth ? 'screen-normal' : 'screen-full'), () => {
  fullWidth = !fullWidth;
  document.body.classList.toggle('full-width', fullWidth);
  widthToggle.setAttribute('aria-pressed', String(fullWidth));
  widthToggle.replaceChildren(icon(fullWidth ? 'screen-normal' : 'screen-full'));
  persist();
}, { class: 'icon-button width-toggle', title: 'Full width', 'aria-label': 'Full width', 'aria-pressed': String(fullWidth) });
const archive = button([icon('archive'), 'Archive'], () => {
  if (!sessionId || !view || archive.disabled) return;
  archive.disabled = true;
  post({ type: 'archive' });
}, { class: 'ghost small', title: 'Archive this session', hidden: true });
const captureLearnings = button([icon('book'), 'Capture learnings'], () => {
  if (!view?.learnings?.sourceJobId || captureLearnings.disabled) return;
  captureLearnings.disabled = true;
  post({ type: 'captureLearnings' });
}, { class: 'ghost small', hidden: true, title: 'Propose reusable facts, procedures or project rules from this result' });
const learningError = h('p', { class: 'error small', role: 'alert', hidden: true });
const header = h('header', { class: 'header' }, h('div', { class: 'header-title' }, title, archive, widthToggle), meta,
  h('div', { class: 'learning-actions' }, captureLearnings, learningError));

const list = h('div', { class: 'timeline', role: 'list', 'aria-label': 'Conversation' });
const stickySlot = h('div', { class: 'sticky-slot' });
const earlierNote = h('div', { class: 'sticky-slot' });
const scroller = h('main', { class: 'scroller', tabindex: 0 }, stickySlot, earlierNote, list);
const toLatest = button(icon('arrow-down'), () => follower.toLatest(), {
  class: 'to-latest icon-button',
  title: 'Go to the latest',
  'aria-label': 'Go to the latest',
  hidden: true,
});
const timelineFrame = h('div', { class: 'timeline-frame' }, scroller, toLatest);
const attention = h('section', { class: 'attention', 'aria-label': 'Waiting for you' });
const receipts = h('div', { class: 'receipts', role: 'status', 'aria-live': 'polite' });

const field = h('textarea', { rows: 1, 'aria-label': 'Message', class: 'field' });
field.value = saved.draft ?? '';
const send = button(icon('send'), () => submit(), { class: 'send icon-button', title: 'Send (Enter)', 'aria-label': 'Send' });
// One line of controls under the field: files, the model of the next job,
// and — while work runs — where a message goes and Stop.
const toolbarRunning = h('span', { class: 'toolbar-running' });
const toolbar = h('div', { class: 'toolbar' });
const attachmentList = h('div', { class: 'attachment-list' });
const filePicker = h('input', { type: 'file', multiple: true, hidden: true });
filePicker.addEventListener('change', () => { void addFiles(Array.from(filePicker.files ?? [])); filePicker.value = ''; });
const attachButton = button(icon('attach'), () => filePicker.click(), {
  class: 'icon-button attach',
  title: 'Attach files — or paste them, or drop them on the message. Files go as a new queued message.',
  'aria-label': 'Attach files',
});
const sendError = h('p', { class: 'error', role: 'alert', hidden: true });
const hint = h('p', { class: 'hint' });
// The pill asks the extension for the editor's Quick Pick: the choice is
// made there, and saved by the extension, which says so in the view.
const modelSettings = createModelSettings(() => {
  if (savingModel || sendingMessage) return;
  post({ type: 'pickModel' });
});
const suggestions = createSuggestions(field, {
  commands: () => {
    const settings = view?.modelSettings;
    const catalog = settings?.supported ? settings.catalog : undefined;
    return composerCommands({
      provider: composerSources.provider ?? view?.backendType ?? start?.backendType,
      skills: composerSources.skills,
      models: view ? catalog?.models : undefined,
      current: { model: settings?.model || catalog?.defaultModel, effort: settings?.effort },
      deliveries: view?.deliveries,
      running: Boolean(view?.active && view.active.status !== 'CANCELLING'),
      renamable: Boolean(view),
      backends: view?.backendTargets,
    });
  },
  files: () => composerSources.files,
  requestFiles: (query) => post({ type: 'files', query }),
  onCommand: (command) => {
    if (command.kind === 'model' || command.kind === 'effort') {
      if (savingModel || sendingMessage) return;
      savingModel = true;
      post({ type: 'setModelSettings', model: command.kind === 'model' ? command.model : view?.modelSettings.model ?? '', effort: command.effort });
      renderComposer();
    } else if (command.kind === 'delivery') {
      delivery = command.delivery;
      persist();
      renderComposer();
    } else if (command.kind === 'stop') stop();
    else if (command.kind === 'backend') post({ type: 'moveBackend', backendInstanceId: command.backendInstanceId });
  },
  onChange: () => {
    recalled = -1;
    autosize();
    updateSend();
    persist();
  },
});
toolbar.append(attachButton, modelSettings.element, toolbarRunning);
const composer = h(
  'form',
  { class: 'composer' },
  h('div', { class: 'panel' }, suggestions.element, attachmentList, filePicker, h('div', { class: 'field-row' }, field, send), toolbar),
  modelSettings.error,
  sendError,
  hint,
);
composer.addEventListener('submit', (event) => {
  event.preventDefault();
  submit();
});

// Above what waits for the person: under the last thing the agent did.
const thinkingLine = h('div', { class: 'thinking-line', hidden: true });
const bottom = h('div', { class: 'bottom' }, thinkingLine, attention, receipts, composer);
document.body.append(header, timelineFrame, bottom);

const follower = new Follower(scroller, list, () => onMove());

// Labels say Today and Yesterday, so they are named again past midnight, not
// only when the next event arrives. A sleeping machine fires it on waking.
(function renameDaysAtMidnight() {
  const midnight = new Date();
  midnight.setHours(24, 0, 1, 0);
  setTimeout(() => {
    renderTimeline();
    updateSticky();
    renameDaysAtMidnight();
  }, midnight.getTime() - Date.now());
})();

// ---------------------------------------------------------------- thinking

let thinkingTimer: ReturnType<typeof setInterval> | undefined;

/**
 * Says the agent is thinking, and for how long. A thought can last minutes
 * with nothing else reaching the timeline, which looks like a stalled Job. Not
 * a live region: a screen reader would announce it every second.
 */
function renderThinking() {
  const thinkingFor = start ? undefined : view?.thinkingFor;
  // Anchored on this page's clock when the view arrives.
  const since = thinkingFor === undefined ? undefined : Date.now() - thinkingFor;
  clearInterval(thinkingTimer);
  thinkingTimer = undefined;
  thinkingLine.hidden = since === undefined;
  if (since === undefined) return;
  const draw = () => thinkingLine.replaceChildren(icon('sparkle'), h('span', {}, `Thinking… ${elapsed(Date.now() - since)}`));
  draw();
  thinkingTimer = setInterval(draw, 1000);
}

// ---------------------------------------------------------------- messages

window.addEventListener('message', (message: MessageEvent<HostMessage>) => {
  const data = message.data;
  switch (data.type) {
    case 'session': {
      const opening = !view;
      view = data.view;
      savingModel = view.modelSettings?.saving ?? false;
      renderHeader();
      renderAttention();
      renderThinking();
      renderComposer();
      renderTimeline();
      // A Session opened is a Session to write in, as a draft is. Not away
      // from another field already taken, such as a question's answer.
      if (opening && (!document.activeElement || document.activeElement === document.body)) field.focus({ preventScroll: true });
      break;
    }
    case 'draft':
      start = data.start;
      persist();
      renderHeader();
      renderThinking();
      renderComposer();
      renderTimeline();
      field.focus();
      break;
    case 'started':
      if (sessionId === data.sessionId) break;
      sessionId = data.sessionId;
      start = undefined;
      persist();
      renderTimeline();
      break;
    case 'events':
      if (data.reset) {
        events = data.events;
      } else {
        const known = new Set(events.map((event) => event.sequence));
        const fresh = data.events.filter((event) => !known.has(event.sequence));
        if (fresh.length === 0) break;
        const prepend = fresh.every((event) => event.sequence < (events[0]?.sequence ?? Infinity));
        events = [...events, ...fresh].sort((a, b) => a.sequence - b.sequence);
        if (prepend) {
          follower.keepPlace(() => renderTimeline());
          break;
        }
      }
      renderTimeline();
      break;
    case 'loadingEarlier':
      loadingEarlier = data.loading;
      earlierNote.replaceChildren(
        ...(loadingEarlier ? [h('p', { class: 'pill' }, 'Loading earlier messages…')] : []),
      );
      // The day gives way to that note, in the same place.
      updateSticky();
      break;
    case 'paths':
      for (const [path, exists] of Object.entries(data.resolved)) resolved.set(path, exists);
      linkPaths(document.body);
      break;
    case 'attached':
      attaching = Math.max(0, attaching - 1);
      attachments.push(data.artifact);
      renderAttachments();
      break;
    case 'attachFailed':
      attaching = Math.max(0, attaching - 1);
      sendError.textContent = `Not attached: ${data.error}`;
      sendError.hidden = false;
      renderAttachments();
      break;
    case 'media':
      media.set(data.artifactId, data);
      for (const element of document.querySelectorAll<HTMLElement>('[data-media-id]')) {
        if (element.dataset.mediaId === data.artifactId) fillMedia(element, data.artifactId);
      }
      break;
    case 'composer':
      composerSources = data;
      renderComposer();
      suggestions.update();
      break;
    case 'files':
      suggestions.receiveFiles(data);
      break;
    case 'withdrawn': {
      // Back in the field, before whatever was being written.
      const current = field.value;
      field.value = current.trim() ? `${data.text}\n\n${current}` : data.text;
      attachments = [...attachments, ...data.attachments.filter((file) => !attachments.some((kept) => kept.artifactId === file.artifactId))].slice(0, 8);
      recalled = -1;
      renderAttachments();
      autosize();
      updateSend();
      persist();
      field.focus();
      field.setSelectionRange(data.text.length, data.text.length);
      break;
    }
    case 'sent':
      starting = false;
      sendingMessage = false;
      attachments = [];
      renderAttachments();
      delivery = 'QUEUE';
      sendError.hidden = true;
      updateSend();
      renderComposer();
      persist();
      break;
    case 'sendFailed':
      starting = false;
      sendingMessage = false;
      renderAttachments();
      // The text goes back in the field, so nothing typed is lost.
      if (!field.value.trim()) field.value = data.text;
      sendError.textContent = `Not sent: ${data.error} Your message is still in the field; send it again.`;
      sendError.hidden = false;
      autosize();
      updateSend();
      renderComposer();
      persist();
      break;
    case 'answered': {
      const done = awaiting.get(data.id);
      awaiting.delete(data.id);
      if (done && data.ok) receipt(done.text, done.approved);
      break;
    }
    case 'copiedResponse': {
      const copied = copyingResponses.get(data.sequence);
      copyingResponses.delete(data.sequence);
      copied?.(data.ok, data.error);
      break;
    }
    case 'archiveFinished':
      archive.disabled = false;
      break;
    case 'failed':
      list.replaceChildren(h('p', { class: 'empty error' }, data.message));
      break;
  }
});

// ------------------------------------------------------------------ header

let repositoryMetaView: ReturnType<typeof createRepositoryMeta> | undefined;

/** Leave the Git panel in place so reading and fetching do not lose focus. */
function renderMeta(children: HTMLElement[]) {
  const keep = new Set(children);
  for (const child of Array.from(meta.children)) if (!keep.has(child as HTMLElement)) child.remove();
  let previous: HTMLElement | undefined;
  for (const child of children) {
    const next = previous ? previous.nextSibling : meta.firstChild;
    if (child !== next) meta.insertBefore(child, next);
    previous = child;
  }
}

function renderHeader() {
  archive.hidden = !sessionId || !view;
  captureLearnings.hidden = !view?.learnings?.sourceJobId && !view?.learnings?.pending;
  captureLearnings.disabled = !view?.learnings?.sourceJobId || view?.learnings?.pending === true || view?.modelSettings.saving === true;
  learningError.textContent = view?.learnings?.error ?? '';
  learningError.hidden = !view?.learnings?.error;
  if (!view && start) return renderDraftHeader(start);
  if (!view) return;
  title.textContent = view.title;
  const stateIcon = view.status.tone === 'running' ? 'loading' : view.status.tone === 'waiting' ? 'bell-dot' : 'circle-outline';
  renderMeta([
    h(
      'span',
      { class: `state tone-${view.status.tone}` },
      icon(stateIcon, view.status.tone === 'running' ? 'codicon-modifier-spin' : ''),
      view.status.label,
    ),
    ...(view.backend
      ? [backendMeta(view.backend, view.backendType, view.backendQuotas)]
      : []),
    ...(view.active?.status === 'WAITING_BACKEND' && view.active.backendWait ? [h('span', { class: 'meta-item', role: 'status' }, view.active.backendWait.message + (view.active.backendWait.retryAt ? ` Next attempt no earlier than ${new Date(view.active.backendWait.retryAt).toLocaleString()}.` : ''))] : []),
    ...(view.repository
      ? [repositoryMeta(view.repository)]
      : []),
    ...(view.active && view.activity ? [h('span', { class: 'activity' }, `${view.activity}…`)] : []),
  ]);
}

/** A draft's header: where the first message will go, chosen before it opened. */
function renderDraftHeader(draft: DraftStart) {
  title.textContent = draft.title || 'New session';
  renderMeta([
    ...(draft.coreName
      ? [h('span', { class: 'meta-item', title: 'The Core the session will be created on' }, icon('cloud'), draft.coreName)]
      : []),
    h('span', { class: 'meta-item', title: 'The Project the session works in' }, icon('project'), draft.projectName),
    backendMeta(draft.backendName, draft.backendType, draft.backendQuotas),
    ...(draft.directoryName
      ? [h('span', { class: 'meta-item', title: 'The working directory the agent starts in' }, icon('folder'), draft.directoryName)]
      : []),
  ]);
}

// ---------------------------------------------------------------- timeline
function repositoryMeta(repo: NonNullable<SessionView['repository']>): HTMLDetailsElement {
  repositoryMetaView ??= createRepositoryMeta();
  repositoryMetaView.update(repo);
  return repositoryMetaView.element;
}

function createRepositoryMeta() {
  const label = h('span');
  const summary = h('summary', { class: 'meta-item' }, icon('git-branch'), label);
  const content = h('div');
  const error = h('p', { class: 'repository-error', role: 'alert', hidden: true });
  const refresh = button([], () => {
    refresh.disabled = true;
    refresh.replaceChildren(icon('sync', 'codicon-modifier-spin'), 'Asking origin…');
    element.open = true;
    post({ type: 'refreshRepository' });
  }, { class: 'ghost repository-refresh', 'aria-label': 'Refresh from origin' });
  const element = metaPopover(summary, h('div', { class: 'meta-panel repository-panel' }, content,
    h('div', { class: 'repository-actions' }, error, refresh)));
  let signature = '';
  return { element, update: (repo: NonNullable<SessionView['repository']>) => {
    label.textContent = repo.text;
    summary.setAttribute('aria-label', `${repo.text}: show Git status`);
    const next = JSON.stringify({ ...repo.status, checkedAt: undefined });
    if (next !== signature) {
      content.replaceChildren(repositoryPanel(repo.status));
      signature = next;
    }
    const open = element.open;
    refresh.disabled = repo.fetching === true;
    element.open = open;
    refresh.setAttribute('aria-busy', String(repo.fetching === true));
    refresh.replaceChildren(icon('sync', repo.fetching ? 'codicon-modifier-spin' : ''), repo.fetching ? 'Asking origin…' : 'Refresh from origin');
    error.textContent = repo.error ? `Not refreshed: ${repo.error}` : '';
    error.hidden = !repo.error;
  } };
}

function backendMeta(name: string, provider?: string, snapshot?: BackendQuotas) {
  const source = ({ claude: claudeIcon, codex: codexIcon, ollama: ollamaIcon } as Record<string, string | undefined>)[provider?.toLowerCase() ?? ''];
  return metaPopover(
    h('summary', { class: 'meta-item', 'aria-label': `${name}: show quotas` }, source ? h('img', { src: source, alt: '', class: 'provider-icon' }) : icon('server'), name),
    h('div', { class: 'meta-panel quota-panel' }, quotaPanel(snapshot)),
  );
}

/** Header panels open on hover, keyboard focus or click, within the viewport. */
function metaPopover(summary: HTMLElement, panel: HTMLElement): HTMLDetailsElement {
  const details = h('details', { class: 'meta-popover' }, summary, panel);
  const position = () => {
    panel.style.left = '0px';
    const rect = panel.getBoundingClientRect();
    const offset = Math.max(8 - rect.left, Math.min(0, window.innerWidth - 8 - rect.right));
    panel.style.left = `${offset}px`;
  };
  const open = () => { details.open = true; position(); };
  details.addEventListener('mouseenter', open);
  details.addEventListener('toggle', () => { if (details.open) position(); });
  details.addEventListener('mouseleave', () => { if (!details.contains(document.activeElement)) details.open = false; });
  details.addEventListener('focusin', (event) => { if (event.target instanceof HTMLElement && event.target.matches(':focus-visible')) open(); });
  details.addEventListener('focusout', (event) => { if (!(event.relatedTarget instanceof Node) || !details.contains(event.relatedTarget)) details.open = false; });
  details.addEventListener('keydown', (event) => { if (event.key === 'Escape') { details.open = false; event.stopPropagation(); } });
  return details;
}

const rowElements = new Map<string, { element: HTMLElement; signature: string }>();

function signature(row: Row): string {
  switch (row.kind) {
    case 'day':
      return `d${row.label}`;
    case 'unread':
      return 'u';
    case 'steps':
      return JSON.stringify([row.steps, row.open]);
    case 'quiet':
      return `q${row.open}`;
    case 'tool':
      return JSON.stringify([row.call, expanded.has(row.call.id)]);
    case 'event': {
      const job = row.event.jobId;
      const status = row.event.type === 'user.message' && job ? (view?.pending[job] ?? '') : '';
      return `${row.event.sequence}:${status}:${row.startedAt ?? ''}:${expanded.has(`files:${row.key}`)}`;
    }
  }
}

function renderTimeline() {
  rows = withUnreadMarker(foldFinished(foldDismissed(rowsOf(events), opened), opened), view?.unreadFrom);
  const keep = new Set<string>();
  let previous: HTMLElement | null = null;
  for (const row of rows) {
    const key = String(row.key);
    keep.add(key);
    const sig = signature(row);
    let entry = rowElements.get(key);
    if (!entry || entry.signature !== sig) {
      const element = renderRow(row);
      entry?.element.replaceWith(element);
      entry = { element, signature: sig };
      rowElements.set(key, entry);
    }
    const expected: ChildNode | null = previous ? previous.nextSibling : list.firstChild;
    if (expected !== entry.element) list.insertBefore(entry.element, expected);
    previous = entry.element;
  }
  for (const [key, entry] of rowElements) {
    if (!keep.has(key)) {
      entry.element.remove();
      rowElements.delete(key);
    }
  }
  list.querySelector(':scope > .empty')?.remove();
  if (rows.length === 0 && view) list.append(h('p', { class: 'empty' }, 'Nothing yet.'));
  else if (rows.length === 0 && start) {
    list.append(h('p', { class: 'empty' }, 'Nothing is created until you send the first message.'));
  }
  linkPaths(list);
  follower.settle();
  // Opening a Session with something unread lands on the line saying where it
  // begins, once; after that the reader is free and the line stays put.
  const marker = rows.find((row) => row.kind === 'unread');
  if (marker && placedUnread !== view?.unreadFrom) {
    placedUnread = view?.unreadFrom;
    follower.holdStill();
    scroller.scrollTop = Math.max(0, (rowElements.get(String(marker.key))?.element.offsetTop ?? 0) - 8);
    updateSticky();
  }
}

function renderRow(row: Row): HTMLElement {
  if (row.kind === 'unread') {
    return h('div', { class: 'row unread', role: 'separator' }, h('span', { class: 'unread-label' }, 'New since you last read'));
  }
  if (row.kind === 'day') {
    return h('div', { class: 'row day', role: 'listitem' }, h('span', { class: 'day-label' }, row.label));
  }
  const body =
    row.kind === 'steps'
      ? stepsEntry(row)
      : row.kind === 'quiet'
        ? quietEntry(row)
        : row.kind === 'tool'
          ? toolEntry(row)
          : eventEntry(row.event, row.startedAt);
  const agent = row.kind === 'event' && row.event.type === 'agent.message';
  const at = row.kind === 'tool' ? row.call.at : row.kind === 'steps' || row.kind === 'quiet' ? row.at : row.event.timestamp;
  // The log's spine: every row's time in one column, so the Session reads
  // down a timeline the way an operations log does. Agent prose keeps the
  // column empty and runs beside it.
  const gutter = agent ? h('span', { class: 'gutter' }) : h('time', { class: 'gutter', datetime: at }, clock(at));
  return h(
    'div',
    { class: `row ${row.kind}${row.kind === 'event' ? ` ${row.event.type.replace(/\./g, '-')}` : ''}`, role: 'listitem', 'data-key': String(row.key) },
    gutter,
    body,
  );
}

function stepsEntry(row: Extract<Row, { kind: 'steps' }>): HTMLElement {
  return button(
    [
      icon(row.open ? 'chevron-down' : 'chevron-right'),
      icon('layers'),
      h('span', {}, stepsLabel(row)),
      row.steps.failed > 0 && h('span', { class: 'failed' }, icon('warning'), `${row.steps.failed} failed`),
    ],
    () => {
      follower.holdStill();
      if (!opened.delete(row.key)) opened.add(row.key);
      persist();
      renderTimeline();
    },
    { class: 'steps-button', 'aria-expanded': String(row.open) },
  );
}

function quietEntry(row: Extract<Row, { kind: 'quiet' }>): HTMLElement {
  return button(
    [icon(row.open ? 'chevron-down' : 'chevron-right'), icon('bell-slash'), h('span', {}, QUIET_LABEL)],
    () => {
      follower.holdStill();
      if (!opened.delete(row.key)) opened.add(row.key);
      persist();
      renderTimeline();
    },
    { class: 'steps-button', 'aria-expanded': String(row.open) },
  );
}

function toolEntry(row: Extract<Row, { kind: 'tool' }>): HTMLElement {
  const { call } = row;
  const open = expanded.has(call.id);
  const failed = Boolean(call.error);
  const interruption = call.interruption && {
    cancelled: 'Interrupted when work was cancelled.',
    failed: 'Interrupted when work failed.',
    completed: 'Work ended without a tool result.',
  }[call.interruption];
  const summary = summariseInput(call.input).replace(/\s+/g, ' ');
  const status = !call.done
    ? icon('loading', 'codicon-modifier-spin tone-running')
    : interruption
      ? icon('circle-slash', 'muted')
      : failed
        ? icon('warning', 'tone-danger')
        : icon('terminal', 'muted');
  const head = button(
    [
      icon(open ? 'chevron-down' : 'chevron-right', 'muted'),
      status,
      h('span', { class: `tool-name${failed ? ' tone-danger' : ''}` }, toolName(call.name)),
      summary && h('span', { class: 'tool-summary' }, summary),
    ],
    () => {
      follower.holdStill();
      if (!expanded.delete(call.id)) expanded.add(call.id);
      persist();
      renderTimeline();
    },
    { class: 'tool-head', 'aria-expanded': String(open), title: interruption || (failed ? 'Failed' : call.done ? undefined : 'Running') },
  );
  if (!open) return h('div', { class: 'tool' }, head);

  const file = fileOfTool(call.input);
  return h(
    'div',
    { class: 'tool open' },
    head,
    h(
      'div',
      { class: 'tool-body' },
      file && h('p', { class: 'tool-file' }, icon('go-to-file', 'muted'), h('code', { 'data-path': file }, file)),
      block('Input', formatInput(call.input)),
      call.error !== undefined && block('Error', call.error, 'danger'),
      call.output !== undefined && block('Output', call.output),
      interruption && h('p', { class: 'muted small' }, interruption),
      !call.done && h('p', { class: 'muted small' }, 'Still running…'),
    ),
  );
}

function block(label: string, text: string, tone?: 'danger'): HTMLElement {
  const content = text.trim();
  return h(
    'div',
    { class: 'block' },
    h('span', { class: 'block-label' }, label),
    content
      ? h('pre', { class: `block-text${tone ? ` tone-${tone}` : ''}` }, content)
      : h('p', { class: 'muted small' }, 'empty'),
  );
}

function eventEntry(event: Event, startedAt?: string): HTMLElement {
  const user = payloadOf(event, 'user.message');
  if (user) {
    const status = event.jobId ? view?.pending[event.jobId] : undefined;
    return h(
      'div',
      { class: 'message-user' },
      h(
        'p',
        { class: 'message-meta' },
        h('strong', {}, messageAuthor(event) === 'Schedule' && icon('calendar'), messageAuthor(event)),
        // Sent while the agent worked: it changed the course of a Job rather
        // than starting one, and the reader of the log should know.
        user.delivery &&
          h(
            'span',
            { class: user.delivery === 'NOW' ? 'tone-warn' : undefined },
            user.delivery === 'NOW' ? 'interrupted the job' : 'added to the running job',
          ),
      ),
      isLearningRequest(user.text)
        ? h('details', {}, h('summary', {}, 'Capture learnings from this resolution'), h('p', { class: 'message-text' }, user.text))
        : h('p', { class: 'message-text' }, user.text),
      ...(user.attachments ?? []).map(artifactCard),
      event.jobId && status && stopControl(event.jobId, status, isMine(event)),
    );
  }

  const agent = payloadOf(event, 'agent.message');
  if (agent) {
    const prose = h('div', { class: 'prose' });
    // Rendered by markdown-it with raw HTML off: every character the agent
    // wrote is escaped or turned into markdown's own elements.
    prose.innerHTML = renderMarkdown(agent.text);
    enhanceCode(prose);
    return h('div', { class: 'message-agent' }, prose, responseActions(event.sequence));
  }

  const changed = payloadOf(event, 'workspace.changed');
  if (changed) return workspaceChange(event, changed);

  const published = payloadOf(event, 'artifact.created');
  if (published) return artifactCard(published);

  const line = describe(event);
  return h(
    'p',
    { class: 'log' },
    icon(line.icon, line.tone ? `tone-${line.tone}` : 'muted'),
    h(
      'span',
      { class: line.tone === 'danger' && event.type === 'job.failed' ? 'tone-danger' : undefined },
      line.text,
      line.code && h('code', {}, line.code),
    ),
    jobCost(event, startedAt),
  );
}

function responseActions(sequence: number): HTMLElement {
  const error = h('p', { class: 'copy-error error small', role: 'alert', hidden: true });
  let reset: ReturnType<typeof setTimeout> | undefined;
  const copy = button([icon('copy'), 'Copy Markdown'], () => {
    clearTimeout(reset);
    copy.disabled = true;
    copy.setAttribute('aria-label', 'Copy response as Markdown');
    error.hidden = true;
    copy.replaceChildren(icon('loading', 'codicon-modifier-spin'), 'Copying…');
    copyingResponses.set(sequence, (ok, reason) => {
      copy.disabled = false;
      copy.replaceChildren(icon(ok ? 'check' : 'copy'), ok ? 'Copied' : 'Copy Markdown');
      copy.setAttribute('aria-label', ok ? 'Response copied' : 'Copy response as Markdown');
      error.textContent = reason ?? 'Response not copied. Try again.';
      error.hidden = ok;
      if (ok) reset = setTimeout(() => {
        copy.replaceChildren(icon('copy'), 'Copy Markdown');
        copy.setAttribute('aria-label', 'Copy response as Markdown');
      }, 1500);
    });
    post({ type: 'copyResponse', sequence });
  }, { class: 'ghost small copy-response', title: 'Copy response as Markdown', 'aria-label': 'Copy response as Markdown', 'aria-live': 'polite' });
  return h('div', { class: 'response-actions' }, copy, error);
}

/**
 * The control that stops one message, under the sentence it would stop, with
 * the status that makes it honest: dropping a message not started yet is not
 * the same act as interrupting one.
 */
function stopControl(jobId: string, status: string, mine = false): HTMLElement {
  if (status === 'CANCELLING') return h('p', { class: 'stop muted small' }, 'Stopping…');
  const label = humanise(status);
  return h(
    'p',
    { class: 'stop' },
    h('span', { class: 'muted small' }, label.charAt(0).toUpperCase() + label.slice(1)),
    // A queued message can still be rewritten: it goes back to the field,
    // files included, and leaves the queue.
    mine && status === 'QUEUED' && button([icon('edit'), 'Edit'], () => post({ type: 'withdraw', jobId }), {
      class: 'ghost small',
      title: 'Take this message back to rewrite it (Alt+↑ for the last one)',
    }),
    // A queued message is dropped, not stopped: it reaches nobody, and calling
    // that Stop read as "stop the agent waiting and read this".
    button(status === 'QUEUED' ? [icon('close'), 'Drop'] : [icon('debug-stop'), 'Stop'], () => post({ type: 'stop', jobId }), {
      class: 'ghost small',
      title: status === 'QUEUED' ? 'Drop this message before it runs' : 'Stop what this message started',
    }),
  );
}

/**
 * What a Job took and what it consumed. A Job whose accounting is unknown
 * must not read as a Job that cost nothing, so this shows nothing rather than
 * zeroes.
 */
function jobCost(event: Event, startedAt?: string): HTMLElement | false {
  const ended = payloadOf(event, 'job.completed') ?? payloadOf(event, 'job.failed');
  if (!ended) return false;
  const elapsed = startedAt ? Date.parse(event.timestamp) - Date.parse(startedAt) : NaN;
  const usage = ended.usage;
  const parts: HTMLElement[] = [];
  if (ended.model) parts.push(h('span', {}, ended.model));
  if (ended.effort) parts.push(h('span', {}, `${ended.effort} effort`));
  if (Number.isFinite(elapsed) && elapsed >= 0) parts.push(h('span', {}, duration(elapsed)));
  if (usage) {
    parts.push(
      h(
        'span',
        { title: `${usage.inputTokens} in, ${usage.outputTokens} out` },
        `${tokens(usage.inputTokens + usage.outputTokens)} tokens`,
      ),
    );
    if (usage.cacheReadTokens > 0) {
      parts.push(h('span', { title: 'Served from the prompt cache' }, `${tokens(usage.cacheReadTokens)} cached`));
    }
    if (usage.costUsd) parts.push(h('span', {}, cost(usage.costUsd)));
  }
  return parts.length > 0 && h('span', { class: 'cost' }, ...parts);
}

const MARK: Record<string, string> = { ADDED: '+', MODIFIED: '~', DELETED: '−', RENAMED: '→' };
const SHOWN_FILES = 12;

function workspaceChange(
  event: Event,
  change: NonNullable<ReturnType<typeof payloadOf<'workspace.changed'>>>,
): HTMLElement {
  const files = change.files ?? [];
  const all = expanded.has(`files:${event.sequence}`);
  const shown = all ? files : files.slice(0, SHOWN_FILES);
  // The backend can only be asked when it recorded the two trees.
  const diffable = Boolean(event.sessionId && change.baseTree && change.headTree);
  return h(
    'div',
    { class: 'card changes' },
    h(
      'p',
      { class: 'changes-head' },
      icon('diff', 'muted'),
      h('span', {}, `${files.length} file${files.length === 1 ? '' : 's'} changed`),
      h('span', { class: 'tone-added' }, `+${change.additions}`),
      h('span', { class: 'tone-deleted' }, `−${change.deletions}`),
    ),
    h(
      'ul',
      { class: 'files' },
      ...shown.map((file) => {
        const label = h('span', { class: `file state-${file.state.toLowerCase()}` }, `${MARK[file.state] ?? '~'} ${file.path}`);
        return h(
          'li',
          {},
          diffable
            ? button([label, icon('diff-single', 'file-action')], () => post({ type: 'openDiff', sequence: event.sequence, path: file.path }), {
                class: 'file-button',
                title: `Open the changes to ${file.path}`,
              })
            : label,
        );
      }),
      files.length > shown.length &&
        h(
          'li',
          {},
          button(`… and ${files.length - shown.length} more`, () => {
            follower.holdStill();
            expanded.add(`files:${event.sequence}`);
            persist();
            renderTimeline();
          }, { class: 'link-button' }),
        ),
    ),
  );
}

function artifactCard(artifact: NonNullable<ReturnType<typeof payloadOf<'artifact.created'>>>): HTMLElement {
  const kind = artifactKind(artifact.mimeType, artifact.filename);
  const kindIcon = kind === 'image' ? 'file-media' : kind === 'html' ? 'file-code' : kind === 'text' ? 'file-text' : 'file';
  const ref = { artifactId: artifact.artifactId, filename: artifact.filename, mimeType: artifact.mimeType, title: artifact.title };
  return h(
    'div',
    { class: 'card artifact' },
    ['image', 'audio', 'video'].includes(kind) && mediaPreview(ref.artifactId, kind, artifact.filename, artifact.mimeType),
    icon(kindIcon, 'muted'),
    h(
      'div',
      { class: 'artifact-text' },
      h('p', { class: 'artifact-name' }, artifact.title || artifact.filename),
      h('p', { class: 'artifact-meta' }, `${artifact.title ? `${artifact.filename} · ` : ''}${bytes(artifact.size)}`),
    ),
    kind !== 'other' &&
      button([icon('open-preview'), 'Open'], () => post({ type: 'openArtifact', ...ref }), {
        class: 'ghost small',
        'aria-label': `Open ${artifact.filename}`,
      }),
    button([icon('save-as'), 'Save as…'], () => post({ type: 'saveArtifact', ...ref }), {
      class: 'ghost small',
      'aria-label': `Save ${artifact.filename} as…`,
    }),
  );
}

/** Gives each fenced block a copy button. */
function enhanceCode(root: HTMLElement) {
  for (const frame of root.querySelectorAll<HTMLElement>('.code-block')) {
    const code = frame.querySelector('code')?.textContent ?? '';
    const copy = button(icon('copy'), () => {
      void navigator.clipboard.writeText(code).then(() => {
        copy.replaceChildren(icon('check'));
        setTimeout(() => copy.replaceChildren(icon('copy')), 1500);
      });
    }, { class: 'copy icon-button', title: 'Copy', 'aria-label': 'Copy the code' });
    frame.append(copy);
  }
}

// ------------------------------------------------------------- file paths

/**
 * Marks what the agent wrote as a file — an inline code span, a relative
 * link, a tool's file — and asks the editor which of them exist in the
 * workspace. Only those become links: a path that opens nothing must not look
 * like it would.
 */
function linkPaths(root: HTMLElement) {
  const unknown: string[] = [];
  for (const element of root.querySelectorAll<HTMLElement>('.prose code:not(pre code), .prose a[href]')) {
    if (element.dataset.path !== undefined) continue;
    const text = element instanceof HTMLAnchorElement ? (element.getAttribute('href') ?? '') : (element.textContent ?? '');
    if (/^[a-z][a-z0-9+.-]*:/i.test(text) || !parsePathRef(text)) {
      element.dataset.path = '';
      continue;
    }
    element.dataset.path = text;
  }
  for (const element of root.querySelectorAll<HTMLElement>('[data-path]:not([data-path=""]):not(.path-link)')) {
    const path = element.dataset.path ?? '';
    const known = resolved.get(path);
    if (known) {
      element.classList.add('path-link');
      if (!(element instanceof HTMLAnchorElement)) {
        element.tabIndex = 0;
        element.setAttribute('role', 'link');
      }
      element.title = 'Open in the editor';
    } else if (known === undefined && !asked.has(path)) {
      asked.add(path);
      unknown.push(path);
    }
  }
  if (unknown.length > 0) post({ type: 'resolvePaths', paths: unknown });
}

document.addEventListener('click', (event) => {
  const target = event.target as Element;
  const path = target.closest<HTMLElement>('.path-link');
  if (path?.dataset.path) {
    event.preventDefault();
    post({ type: 'openPath', path: path.dataset.path });
    return;
  }
  const anchor = target.closest('a[href]');
  if (anchor) {
    // Nothing navigates the page itself: the editor decides what a link opens.
    event.preventDefault();
    const href = anchor.getAttribute('href') ?? '';
    if (/^(https?|mailto):/i.test(href)) post({ type: 'openLink', href });
    return;
  }
  focusComposer(event as MouseEvent);
});

document.addEventListener('keydown', (event) => {
  const target = event.target as HTMLElement;
  if ((event.key === 'Enter' || event.key === ' ') && target.classList.contains('path-link') && target.dataset.path) {
    event.preventDefault();
    post({ type: 'openPath', path: target.dataset.path });
  }
});

// ---------------------------------------------------------- sticky prompt

let promptKey: string | undefined;

/** After every move: the sticky prompt, the way back down, earlier history. */
function onMove() {
  toLatest.hidden = !follower.away;
  updateSticky();
  if (scroller.scrollTop < 400 && view?.more && !loadingEarlier) {
    loadingEarlier = true;
    post({ type: 'loadEarlier' });
  }
}

function updateSticky() {
  const geometry = rows.map((row) => {
    const element = rowElements.get(String(row.key))?.element;
    const top = element?.offsetTop ?? 0;
    return {
      user: row.kind === 'event' && row.event.type === 'user.message',
      day: row.kind === 'day' ? row.label : undefined,
      top,
      bottom: top + (element?.offsetHeight ?? 0),
    };
  });
  const index = stickyPrompt(geometry, scroller.scrollTop, scroller.clientHeight);
  const row = index >= 0 ? rows[index] : undefined;
  const day = stickyDay(geometry, scroller.scrollTop);
  const key = row ? `p${row.key}:${dayOf(row.kind === 'event' ? row.event.timestamp : '').label}` : day && !loadingEarlier ? `d${day}` : '';
  if (key === promptKey) return;
  promptKey = key;
  if (!row || row.kind !== 'event') {
    stickySlot.replaceChildren(...(key ? [h('p', { class: 'pill' }, day)] : []));
    return;
  }
  const user = payloadOf(row.event, 'user.message');
  if (!user) return;
  const text = h('span', { class: 'sticky-text' }, user.text);
  // Its day too: the separator saying it is out of sight.
  const when = `${dayOf(row.event.timestamp).label} ${clock(row.event.timestamp)}`;
  const toggle = button(
    [h('span', { class: 'message-meta' }, h('strong', {}, messageAuthor(row.event)), when), text],
    () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.title = open ? 'Show less' : 'Show all of it';
    },
    { class: 'sticky-toggle', 'aria-expanded': 'false', title: 'Show all of it' },
  );
  stickySlot.replaceChildren(
    h(
      'div',
      { class: 'sticky-prompt' },
      h(
        'div',
        { class: 'sticky-card' },
        toggle,
        button(icon('arrow-up'), () => {
          follower.holdStill();
          rowElements.get(String(row.key))?.element.scrollIntoView({ block: 'start' });
        }, { class: 'icon-button', title: 'Go to this message', 'aria-label': 'Go to this message' }),
      ),
    ),
  );
}

// -------------------------------------------------------------- attention

const cards = new Map<string, HTMLElement>();

function renderAttention() {
  if (!view) return;
  const wanted = [
    ...view.validations.map((request) => ({ id: `v:${request.id}`, make: () => validationCard(request) })),
    ...view.questions.map((request) => ({ id: `q:${request.id}`, make: () => questionCard(request) })),
  ];
  const keep = new Set(wanted.map((card) => card.id));
  for (const [id, element] of cards) {
    if (!keep.has(id)) {
      element.remove();
      cards.delete(id);
    }
  }
  let previous: HTMLElement | null = null;
  for (const card of wanted) {
    let element = cards.get(card.id);
    if (!element) {
      element = card.make();
      cards.set(card.id, element);
    }
    // Answered here and still shown: the answer did not land, so it can be
    // given again.
    for (const control of element.querySelectorAll<HTMLButtonElement>('button[data-answer]')) control.disabled = false;
    // Moving a connected card blurs its answer field. Leave cards that are
    // already in order in place when a Session update changes nothing here.
    const expected: ChildNode | null = previous ? previous.nextSibling : attention.firstChild;
    if (expected !== element) attention.insertBefore(element, expected);
    previous = element;
  }
  attention.hidden = wanted.length === 0;
}

function contextStrip(context: ValidationRequest['context']): HTMLElement | false {
  if (!context) return false;
  return h(
    'p',
    { class: 'context' },
    h('span', { title: 'The machine that would run it' }, icon('server'), context.backendName),
    context.directory && h('span', { title: "The session's working directory" }, icon('folder'), h('code', {}, context.directory)),
  );
}

function busy(card: HTMLElement) {
  for (const control of card.querySelectorAll<HTMLButtonElement>('button[data-answer]')) control.disabled = true;
}

/**
 * The card disappears the moment a decision lands, so what was decided is
 * said for a moment where it was — once the extension says it went through.
 */
const awaiting = new Map<string, { text: string; approved: boolean }>();

function receipt(text: string, approved: boolean) {
  const line = h('p', { class: approved ? 'tone-ok' : 'muted' }, icon(approved ? 'check' : 'close'), text);
  receipts.append(line);
  setTimeout(() => line.remove(), 4000);
}

/**
 * A permission request, the product's highest-stakes moment: what would run,
 * on which machine, in which directory, at what risk, read before it is
 * answered.
 */
function validationCard(request: ValidationRequest): HTMLElement {
  const payload = request.requestPayload as { tool?: unknown; input?: unknown };
  const tool = typeof payload.tool === 'string' ? payload.tool : '';
  const input = payload.input && typeof payload.input === 'object' ? (payload.input as Record<string, unknown>) : {};
  const risk = riskOf(tool, input);
  const headline = headlineOf(input);
  const decide = (approved: boolean) => {
    busy(card);
    awaiting.set(request.id, {
      text: `${approved ? 'Allowed' : 'Denied'} ${toolLabel(tool) || request.title}${
        headline ? `: ${headline.split('\n')[0]}` : ''
      }${approved ? ' — the agent continues' : ''}`,
      approved,
    });
    post({ type: 'decide', id: request.id, approved });
  };
  const card = h(
    'section',
    { class: `card request risk-${risk.tone}`, 'aria-label': `Approval needed: ${request.title}` },
    h(
      'div',
      { class: 'request-head' },
      h('span', { class: `badge tone-${risk.tone}` }, risk.label),
      tool && h('span', { class: 'muted' }, toolLabel(tool)),
      h('time', { class: 'muted push', datetime: request.createdAt }, ago(request.createdAt)),
    ),
    h('h2', { class: 'request-headline' }, headline || request.title),
    request.summary && !headline && h('p', { class: 'muted' }, request.summary),
    contextStrip(request.context),
    h(
      'details',
      { class: 'full-request' },
      h('summary', {}, 'Full request'),
      h('pre', { class: 'block-text' }, JSON.stringify(request.requestPayload, null, 2)),
    ),
    h(
      'div',
      { class: 'actions' },
      button('Deny', () => decide(false), { class: 'secondary', 'data-answer': true }),
      button('Approve', () => decide(true), { class: risk.tone === 'danger' ? 'danger' : 'primary', 'data-answer': true }),
    ),
  );
  return card;
}

function questionCard(request: UserInputRequest): HTMLElement {
  const choices = request.choices ?? [];
  const answer = (value: string) => {
    busy(card);
    awaiting.set(request.id, { text: `Answered: ${value}`, approved: true });
    post({ type: 'answer', id: request.id, value });
  };
  // A heading that holds paragraphs and lists, so not an h2. Rendered by
  // markdown-it with raw HTML off, as the agent's messages are.
  const prompt = h('div', { class: 'prose request-prompt', role: 'heading', 'aria-level': 2 });
  prompt.innerHTML = renderQuestion(request.prompt);
  enhanceCode(prompt);
  const input = h('input', { type: 'text', class: 'input', placeholder: 'Your answer', 'aria-label': 'Your answer' });
  const form = h(
    'form',
    { class: 'answer' },
    input,
    button('Answer', () => undefined, { type: 'submit', class: 'primary', 'data-answer': true }),
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (value) answer(value);
  });
  const card = h(
    'section',
    { class: 'card request', 'aria-label': 'Question from the agent', 'data-field-scope': true },
    h(
      'div',
      { class: 'request-head' },
      h('span', { class: 'badge tone-accent' }, 'Question'),
      h('time', { class: 'muted push', datetime: request.createdAt }, ago(request.createdAt)),
    ),
    prompt,
    contextStrip(request.context),
    choices.length > 0 &&
      h('div', { class: 'choices' }, ...choices.map((choice) => button(choice, () => answer(choice), { class: 'secondary', 'data-answer': true }))),
    (request.freeText || choices.length === 0) && form,
  );
  return card;
}

// --------------------------------------------------------------- composer

const PLACEHOLDERS: Record<Delivery | 'IDLE', string> = {
  IDLE: 'Send a message…',
  QUEUE: 'Queue a message for when this is done…',
  NEXT: 'Add something it reads at its next step…',
  NOW: 'Interrupt it and say what to do instead…',
};

// Short labels fit a narrow panel beside Stop; the full ones say more where
// there is room.
const DELIVERY_LABELS: Record<Delivery, { label: string; short: string; title: string }> = {
  QUEUE: { label: 'Queue', short: 'Queue', title: 'Start a new job once this one is done' },
  NEXT: { label: 'Next step', short: 'Next', title: 'Let the running job read it after what it is doing now' },
  NOW: { label: 'Interrupt', short: 'Now', title: 'Stop what it is doing and redirect it with this message' },
};

/**
 * What a message can do besides being queued, and what shows greyed out. A
 * running step takes text only: with files, interrupting stops the job — an
 * agent waiting for an answer included — and sends them in its place, whatever
 * the backend can inject; the next step cannot take them.
 */
function deliveryOptions(): { offered: ('NEXT' | 'NOW')[]; held: ('NEXT' | 'NOW')[] } {
  const active = view?.active;
  if (!view || !active) return { offered: [], held: [] };
  if (attachments.length > 0) {
    const interruptible = !['QUEUED', 'CANCELLING'].includes(active.status);
    return interruptible ? { offered: ['NEXT', 'NOW'], held: ['NEXT'] } : { offered: [], held: [] };
  }
  const held = view.held ?? [];
  return { offered: (['NEXT', 'NOW'] as const).filter((option) => view?.deliveries.includes(option) || held.includes(option)), held };
}

/** The delivery in force: one the running work can take, or a queued message. */
function chosen(): Delivery {
  const { offered, held } = deliveryOptions();
  return offered.includes(delivery as 'NEXT' | 'NOW') && !held.includes(delivery as 'NEXT' | 'NOW') ? delivery : 'QUEUE';
}

function renderComposer() {
  const active = view?.active;
  modelSettings.update(view?.modelSettings && { ...view.modelSettings, saving: savingModel }, savingModel || sendingMessage);
  updateSend();
  field.placeholder = !view && start ? 'First message…' : PLACEHOLDERS[active ? chosen() : 'IDLE'];
  hint.textContent = `Enter sends · Shift+Enter for a newline · / commands${composerSources.files ? ' · @ files' : ''}${view ? ' · ↑ last message' : ''}${active ? ' · Esc stops' : ''}`;
  if (!active) {
    toolbarRunning.replaceChildren();
    return;
  }
  const items: HTMLElement[] = [];
  const { offered, held } = deliveryOptions();
  if (active.status !== 'CANCELLING' && view && offered.length > 0) {
    const options: Delivery[] = ['QUEUE', ...offered];
    // Waiting for its backend, no agent reads a message: Interrupt replaces
    // the Job, and Next step shows greyed out, saying why. Files replace it too.
    const withFiles = attachments.length > 0;
    const replacing = active.status === 'WAITING_BACKEND';
    const titleOf = (option: Delivery) => held.includes(option as 'NEXT' | 'NOW')
      ? withFiles
        ? 'Files cannot be read at the next step: queue them, or interrupt to send them now.'
        : 'Nothing runs while the job waits for its backend: there is no next step to wait for.'
      : option === 'NOW' && replacing ? 'Cancel the job waiting for its backend and send this instead'
        : option === 'NOW' && withFiles ? 'Stop the job, even one waiting for your answer, and send this with its files in its place'
          : DELIVERY_LABELS[option].title;
    const group = h('div', { class: 'deliveries', role: 'radiogroup', 'aria-label': 'How to send' });
    for (const option of options) {
      const selected = chosen() === option;
      group.append(
        button([h('span', { class: 'wide-only' }, DELIVERY_LABELS[option].label), h('span', { class: 'narrow-only' }, DELIVERY_LABELS[option].short)], () => {
          delivery = option;
          persist();
          renderComposer();
          field.focus();
        }, {
          role: 'radio',
          'aria-checked': String(selected),
          title: titleOf(option),
          disabled: held.includes(option as 'NEXT' | 'NOW'),
          class: `delivery${selected ? ' selected' : ''}${selected && option === 'NOW' ? ' tone-warn' : ''}`,
          tabindex: selected ? 0 : -1,
        }),
      );
    }
    // A radio group is one stop for Tab; the arrows move inside it.
    group.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
      // The arrows go only to the choices that can be taken.
      const open = options.filter((option) => !held.includes(option as 'NEXT' | 'NOW'));
      const next = open[(open.indexOf(chosen()) + step + open.length) % open.length];
      delivery = next;
      persist();
      renderComposer();
      toolbarRunning.querySelector<HTMLButtonElement>('.delivery.selected')?.focus();
    });
    items.push(group);
  }
  items.push(h('span', { class: 'push' }));
  if (active.status === 'CANCELLING') {
    items.push(h('span', { class: 'muted small' }, 'Stopping…'));
  } else {
    const label = humanise(active.status);
    items.push(
      h('span', { class: 'muted small wide-only' }, label.charAt(0).toUpperCase() + label.slice(1)),
      button([icon('debug-stop'), h('span', { class: 'wide-only' }, 'Stop')], () => stop(), { class: 'ghost small', title: 'Stop what is running now (Esc)', 'aria-label': 'Stop' }),
    );
  }
  toolbarRunning.replaceChildren(...items);
}


/** What the person wrote in this Session, newest first, for the up arrow. */
function history(): string[] {
  return promptHistory(events.map((event) => ({ text: payloadOf(event, 'user.message')?.text ?? '', mine: isMine(event) })));
}

/** A message the person typed, rather than one a schedule, a monitor or an agent sent. */
function isMine(event: Event): boolean {
  return Boolean(payloadOf(event, 'user.message')) && messageAuthor(event) === 'You';
}

/** The last message of the person's still waiting for its turn. */
function lastQueued(): string | undefined {
  return [...events].reverse().find((event) => event.jobId && view?.pending[event.jobId] === 'QUEUED' && isMine(event))?.jobId;
}

// Files dropped on the message panel are attached, as pasted ones are. Text
// dragged in is left to the field.
const panel = composer.querySelector<HTMLElement>('.panel')!;
const carriesFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
panel.addEventListener('dragover', (event) => {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  panel.classList.add('dragging');
});
panel.addEventListener('dragleave', (event) => {
  if (!panel.contains(event.relatedTarget as Node | null)) panel.classList.remove('dragging');
});
panel.addEventListener('drop', (event) => {
  panel.classList.remove('dragging');
  if (!carriesFiles(event)) return;
  event.preventDefault();
  void addFiles(Array.from(event.dataTransfer?.files ?? []));
});
function stop() {
  const active = view?.active;
  if (active && active.status !== 'CANCELLING') post({ type: 'stop', jobId: active.id });
}

function submit() {
  const text = field.value.trim();
  if ((!text && !attachments.length) || starting || sendingMessage || savingModel || attaching) return;
  // `/rename <name>` renames the Session; nothing reaches the agent, and the
  // files waiting to be sent stay where they are.
  const title = view ? renameRequest(text) : undefined;
  if (title !== undefined) {
    if (!title) return;
    post({ type: 'rename', title, text });
    field.value = '';
    sendError.hidden = true;
    autosize();
    updateSend();
    persist();
    return;
  }
  starting = Boolean(start);
  sendingMessage = true;
  renderComposer();
  post({ type: 'send', text, delivery: view?.active ? chosen() : 'QUEUE', artifactIds: attachments.map((file) => file.artifactId) });
  renderAttachments();
  field.value = '';
  sendError.hidden = true;
  autosize();
  send.disabled = true;
  persist();
  follower.toLatest();
}

function autosize() {
  field.style.height = 'auto';
  field.style.height = `${Math.min(field.scrollHeight, 240)}px`;
}

field.addEventListener('input', () => {
  recalled = -1;
  autosize();
  updateSend();
  persist();
});
field.addEventListener('keydown', (event) => {
  if (suggestions.onKeyDown(event)) return;
  // Alt+Up takes back the last message still queued, to rewrite it.
  if (event.altKey && event.key === 'ArrowUp') {
    const queued = lastQueued();
    if (queued) {
      event.preventDefault();
      post({ type: 'withdraw', jobId: queued });
    }
    return;
  }
  // The arrows bring back what was sent, from the first or the last line
  // only, so they still move through a message of several lines.
  const direction = event.key === 'ArrowUp' ? 'older' : event.key === 'ArrowDown' ? 'newer' : undefined;
  if (direction && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
    const atEdge = direction === 'older'
      ? !field.value.slice(0, field.selectionStart).includes('\n')
      : !field.value.slice(field.selectionEnd).includes('\n');
    const next = atEdge ? recall(history(), recalled, direction, field.value) : undefined;
    if (next) {
      event.preventDefault();
      field.value = next.text;
      recalled = next.position;
      autosize();
      updateSend();
      persist();
      return;
    }
  }
  // Enter sends, as in every chat; Shift+Enter is a newline. An Enter that
  // closes an input method is composing text, not sending it.
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    submit();
  }
});

// Escape stops what is running, as it interrupts Claude Code in a terminal —
// but not while it closes something else: an answer being typed, a menu.
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
  stop();
});

/**
 * A click on the page with nothing under it means "back to writing": the
 * field takes the focus. Not on a control, not after selecting text to copy,
 * and a question's card keeps the click for its own field.
 */
function focusComposer(event: MouseEvent) {
  const target = event.target as Element;
  if (target.closest('a, button, input, textarea, select, label, summary, [role="link"], details')) return;
  if (window.getSelection()?.toString()) return;
  const own = target.closest('[data-field-scope]')?.querySelector<HTMLElement>('input, textarea');
  (own ?? field).focus({ preventScroll: true });
}

// ------------------------------------------------------------------ start

autosize();
updateSend();
renderComposer();
// A draft restored after a reload is drawn from its own state at once; a
// Session waits for the extension to read it.
if (start) {
  renderHeader();
  renderTimeline();
} else {
  append(list, [h('p', { class: 'empty' }, 'Loading…')]);
}
post({ type: 'ready' });
// The Session is read only while the focus is in here: a conversation still
// showing beside the editor or the terminal the person moved to is not.
post({ type: 'focus', focused: document.hasFocus() });
window.addEventListener('focus', () => post({ type: 'focus', focused: true }));
window.addEventListener('blur', () => post({ type: 'focus', focused: false }));

function updateSend() { send.disabled = starting || sendingMessage || savingModel || attaching > 0 || (!field.value.trim() && attachments.length === 0); }
function renderAttachments() {
  if (attaching === 0) reservedBytes = 0;
  attachmentList.replaceChildren(...attachments.map((file) => h('div', {class: 'attached-file'},
    h('span', {}, file.filename + ' · ' + bytes(file.size)),
    button(icon('close'), () => { attachments = attachments.filter((item) => item.artifactId !== file.artifactId); renderAttachments(); }, {class:'icon-button', disabled: sendingMessage, 'aria-label': 'Remove ' + file.filename}))),
    ...(attaching ? [h('p', {}, 'Attaching…')] : []),
    );
  attachButton.disabled = sendingMessage || attaching > 0;
  // Files change what a message can do while work runs.
  renderComposer(); persist();
}
async function addFiles(files: File[]) {
  if (sendingMessage || starting || attaching) return;
  const size = files.reduce((sum, file) => sum + file.size, 0);
  if (attachments.length + files.length > 8 || size + reservedBytes + attachments.reduce((sum, file) => sum + file.size, 0) > 3 * 1024 * 1024) {
    sendError.textContent = 'Attach up to 8 files, totalling at most 3 MiB.'; sendError.hidden = false; return;
  }
  attaching += files.length; reservedBytes += size; renderAttachments();
  for (const file of files) {
    try {
      const content = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result.split(',')[1]) : reject(new Error('File could not be read.'));
        reader.onerror = () => reject(new Error('File could not be read.'));
        reader.readAsDataURL(file);
      });
      post({type:'attach', filename:file.name, mimeType:file.type, content});
    } catch (error) { attaching = Math.max(0, attaching - 1); sendError.textContent = String(error); sendError.hidden = false; renderAttachments(); }
  }
}
field.addEventListener('paste', (event) => {
  const files = Array.from(event.clipboardData?.files ?? []);
  if (files.length) { event.preventDefault(); void addFiles(files); }
});
function mediaPreview(id: string, kind: string, filename: string, mimeType: string) {
  const element = h('div', {'data-media-id':id, 'data-media-kind':kind, 'data-media-name':filename, 'data-media-mime':mimeType, class:'media-preview'});
  fillMedia(element, id);
  if (!mediaAsked.has(id)) { mediaAsked.add(id); post({type:'loadMedia', artifactId:id}); }
  return element;
}
function fillMedia(element: HTMLElement, id: string) {
  const content = media.get(id);
  if (content?.source) {
    const kind = element.dataset.mediaKind;
    if (kind === 'image') {
      const img = h('img', {src:content.source, alt:element.dataset.mediaName});
      element.replaceChildren(button(img, () => post({type:'openArtifact', artifactId:id, filename:element.dataset.mediaName ?? '', mimeType:element.dataset.mediaMime ?? ''}), {class:'image-preview', 'aria-label': 'Open image'}));
    } else {
      element.replaceChildren(h(kind === 'audio' ? 'audio' : 'video', {src:content.source, controls:true, preload:'metadata', 'aria-label':element.dataset.mediaName}));
    }
  } else if (content?.error) {
    element.replaceChildren(h('p', {class:'error'}, content.error), button('Try again', () => { media.delete(id); post({type:'loadMedia', artifactId:id}); }));
  } else element.textContent = 'Loading preview…';
}
renderAttachments();
