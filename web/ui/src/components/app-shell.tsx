import { Link, useLocation, useNavigate, useParams } from '@tanstack/react-router';
import {
  Ellipsis,
  Archive,
  Bell,
  ArchiveRestore,
  BookText,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ChevronsUpDown,
  Clock,
  FileText,
  Folder,
  History,
  Inbox,
  ListChecks,
  LoaderCircle,
  Menu as MenuIcon,
  MessageCircleQuestion,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PinOff,
  Plus,
  Search,
  Pencil,
  Trash2,
  TriangleAlert,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { matchesSearch, SESSION_SECTIONS, sessionSections, sessionsByTitle, snoozeBack, wokeFromSnooze } from '../../../../clients/shared/sessions';
import { hasUnreadWarning } from '../../../../clients/shared/notifications';
import { sessionModelLabel } from '../../../../clients/shared/composer';
import { SessionMenu } from '@/components/session-actions';

import {
  useAttention,
  useNotifications,
  useUpdateNotices,
  usePreferences,
  useBackends,
  useCreateProject,
  useMe,
  useMoveSessionToProject,
  usePinSession,
  usePinnedSessions,
  useProjects,
  useAllSessions,
  useSessions,
  useSnapshot,
  useTasks,
  useUpdateProject,
  useDeleteProject,
} from '@/api/queries';
import type { Project, Session, SessionMoveKnowledge } from '@/api/types';
import { DEMO } from '@/demo/mode';
import { SelectedProject } from '@/use-project';
import { useStream } from '@/use-stream';
import { JobEndedNotices } from '@/components/job-ended-notices';
import { MonitorBadge } from '@/components/monitors';
import { Logo } from '@/components/logo';
import { ActionError } from '@/components/ui/action-error';
import { Avatar } from '@/components/ui/avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Input, Label } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { ACCOUNT_TABS, type AccountTab } from '@/lib/account-tabs';
import { ago, cn } from '@/lib/utils';
import { useMediaQuery } from '@/lib/use-media-query';
import { lastNavigation, rememberProject } from '@/lib/navigation';

/**
 * The frame every view sits in: which Project, its Sessions, and the backends
 * that can run them.
 *
 * The user thinks in Projects and Sessions (spec section 34), so those are what
 * the navigation shows. Runs are an infrastructure detail and appear only where
 * someone has to choose or debug a backend.
 */
export function AppShell({ children }: { children: React.ReactNode }) {
  const { connected } = useStream();
  const projects = useProjects();
  const me = useMe();
  const params = useParams({ strict: false });

  const [projectId, setProjectId] = useState<string | undefined>(params.projectId);

  // The route wins over local selection: opening a Session link selects its
  // Project rather than leaving the sidebar pointing somewhere else. A
  // Session's URL carries no Project, but the Session knows its own: opened
  // from a link, from what waits, or from a notification, the sidebar follows
  // it. The snapshot is the one the Session view reads, so this asks nothing.
  const snapshot = useSnapshot(params.sessionId);
  const draftProject = useLocation({
    select: (location) => (location.pathname === '/sessions/new' ? (location.search as { projectId?: string }).projectId : undefined),
  });
  const routeProject = params.projectId ?? snapshot.data?.session.projectId ?? (draftProject || undefined);
  useEffect(() => {
    if (routeProject) setProjectId(routeProject);
  }, [routeProject]);
  // Nothing chosen and nothing in the route: the first Project. Never over
  // the route's, which can arrive in the same render as the list of Projects.
  useEffect(() => {
    if (projectId || routeProject || !projects.data || !me.data) return;
    const saved = lastNavigation(me.data.userId).projectId;
    setProjectId(projects.data.find((project) => project.id === saved)?.id ?? projects.data[0]?.id);
  }, [projectId, routeProject, projects.data, me.data]);

  const [showArchived, setShowArchived] = useState(false);
  const wide = useMediaQuery('(min-width: 768px)');
  const [drawer, setDrawer] = useState(false);
  const [collapsed, setCollapsed] = useCollapsed();
  const [sidebarWidth, showSidebarWidth, keepSidebarWidth] = useSidebarWidth();

  // Remember confirmed snapshots, including archived Sessions and direct links.
  // The route may have changed while its previous snapshot was still cached.
  useEffect(() => {
    const session = snapshot.data?.session;
    if (params.sessionId) {
      if (session?.id === params.sessionId) rememberProject(me.data?.userId, session.projectId, session.id);
    } else if (routeProject && projects.data?.some((project) => project.id === routeProject)) {
      rememberProject(me.data?.userId, routeProject);
    }
  }, [params.sessionId, routeProject, snapshot.data?.session, me.data?.userId, projects.data]);

  // Choosing another Project goes to it. Staying on a Session of the one just
  // left, with the sidebar listing the other, showed two Projects at once. A
  // Project page becomes the same page of the other Project; anything else
  // becomes the Session last opened there, or a new one. What waits for a
  // decision is every Project's at once, so it stays.
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  useEffect(() => {
    if (projectId && projects.data && !projects.data.some((project) => project.id === projectId)) {
      const next = projects.data[0]?.id;
      setProjectId(next);
      void (next ? navigate({ to: '/sessions/new', search: { projectId: next } }) : navigate({ to: '/waiting' }));
    }
  }, [projectId, projects.data, navigate]);
  const switchProject = (id: string) => {
    if (id === projectId) return;
    setProjectId(id);
    rememberProject(me.data?.userId, id);
    if (pathname === '/waiting') return;
    if (params.projectId) {
      void navigate({ to: '.', params: (previous) => ({ ...previous, projectId: id }) });
      return;
    }
    const last = lastNavigation(me.data?.userId).sessions[id];
    void (last
      ? navigate({ to: '/sessions/$sessionId', params: { sessionId: last } })
      : navigate({ to: '/sessions/new', search: { projectId: id } }));
  };

  // What waits for the user, by Session. The attention route is already the
  // live answer to that question, kept current by the stream.
  const attention = useAttention();
  const notifications = useNotifications();
  const unreadNotifications = notifications.data ?? [];
  // What should be updated counts with them: it is in the same list.
  const { notices: updates } = useUpdateNotices();
  const notified = { count: unreadNotifications.length + updates.length, warning: hasUnreadWarning(unreadNotifications) };
  const waiting = new Map<string, 'validation' | 'input'>();
  for (const request of attention.data?.userInputs ?? []) waiting.set(request.scope.sessionId, 'input');
  // A permission outranks a question: it is the one blocking a tool call.
  for (const request of attention.data?.validations ?? []) waiting.set(request.scope.sessionId, 'validation');
  // Requests, not sessions: one session may ask twice, and each needs an answer.
  const waitingCount = (attention.data?.validations.length ?? 0) + (attention.data?.userInputs.length ?? 0);

  // On a phone the sidebar is a drawer over the content, closed until asked
  // for: a column of navigation beside a conversation leaves neither readable
  // on a screen that narrow. It closes again on the way to wherever was picked.
  useEffect(() => {
    setDrawer(false);
  }, [pathname, wide]);
  // Escape closes the drawer, as it closes any surface laid over the page.
  useEffect(() => {
    if (!drawer) return;
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setDrawer(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer]);
  // The rail is a desktop affordance; a drawer is either open in full or gone.
  const folded = collapsed && wide;

  // Collapsed, the sidebar keeps a rail rather than disappearing: the control
  // that brings it back has to live somewhere a person can find without
  // guessing, and the main view keeps a left edge of its own.
  return (
    <div
      className={cn(
        // The dynamic viewport height, so the composer of a phone is never
        // under its browser's toolbar.
        'grid h-dvh grid-cols-1 grid-rows-[auto_1fr] md:grid-rows-1',
        folded ? 'md:grid-cols-[3rem_1fr]' : 'md:grid-cols-[var(--sidebar-width)_1fr]',
      )}
      style={{ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties}
    >
      {/* What a phone keeps of the sidebar: the way into it, and whether the
          stream is up. */}
      <div className="border-border bg-surface flex items-center gap-2 border-b px-2 py-1.5 md:hidden">
        <Button variant="ghost" size="icon" title="Open the menu" onClick={() => setDrawer(true)}>
          <MenuIcon />
        </Button>
        <Logo className="h-5 w-auto" />
        <span className="text-sm font-semibold">Threavia</span>
        {/* The way to what waits, one tap from anywhere: the reason the phone
            was taken out of the pocket. */}
        {waitingCount > 0 && (
          <Link
            to="/waiting"
            className="bg-warn/15 text-warn-text ml-1 inline-flex h-11 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium md:h-9"
          >
            <Inbox className="size-4" />
            {waitingCount} waiting
          </Link>
        )}
        {/* What agents told the person, one tap away like what waits. A
            warning is loud; a note is a quiet count. */}
        {notified.count > 0 && (
          <Link
            to="/notifications"
            className={cn(
              'ml-1 inline-flex h-11 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium md:h-9',
              notified.warning ? 'bg-warn/15 text-warn-text' : 'bg-surface-2 text-muted',
            )}
          >
            <Bell className="size-4" />
            {notified.count}
          </Link>
        )}
        <StreamBadge connected={connected} />
      </div>

      {drawer && (
        <div
          className="fixed inset-0 z-30 bg-black/40 md:hidden"
          aria-hidden
          onClick={() => setDrawer(false)}
        />
      )}

      <aside
        // Closed, the drawer is off-screen but would still take the keyboard's
        // focus and a screen reader's attention; inert takes it out of both.
        inert={!wide && !drawer}
        className={cn(
          'border-border bg-surface flex min-h-0 flex-col border-r',
          // A drawer below md, a column of the grid from md up.
          'fixed inset-y-0 left-0 z-40 w-[min(20rem,85vw)] shadow-xl transition-transform',
          'md:relative md:z-auto md:w-auto md:translate-x-0 md:shadow-none md:transition-none',
          drawer ? 'translate-x-0' : '-translate-x-full',
          folded ? 'gap-2 p-2' : 'gap-4 p-4',
          // On a phone the drawer scrolls as one: a fixed top over a list
          // that scrolls on its own left the list a sliver once a few
          // sessions were pinned.
          'max-md:overflow-y-auto max-md:overscroll-contain',
        )}
      >
        {(wide || drawer) && <>
        {/* The mark says whose window this is and goes nowhere: every
            destination is one of the entries below, and a logo that quietly
            lands on one of them makes that entry look like two places. */}
        <header
          className={cn(
            'flex items-center gap-2',
            folded && 'flex-col',
            // On a phone the drawer scrolls as one, and its header stays: the
            // way out of the drawer is never scrolled away. It reaches over the
            // drawer's padding so nothing shows above it or at its sides.
            'max-md:bg-surface max-md:border-border/70 max-md:sticky max-md:-top-4 max-md:z-10 max-md:-mx-4 max-md:-mt-4 max-md:border-b max-md:px-4 max-md:pt-4 max-md:pb-3',
          )}
        >
          {folded ? (
            <span title="Threavia" className="py-1">
              <Logo className="w-7" />
            </span>
          ) : (
            <>
              <span className="flex items-center gap-2 text-base font-semibold">
                <Logo className="h-5 w-auto" />
                Threavia
              </span>
              <StreamBadge connected={connected} />
            </>
          )}
          {wide ? (
            <Button
              variant="ghost"
              size="icon"
              title={collapsed ? 'Show the sidebar' : 'Hide the sidebar'}
              onClick={() => setCollapsed(!collapsed)}
            >
              {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
            </Button>
          ) : (
            <Button variant="ghost" size="icon" title="Close the menu" onClick={() => setDrawer(false)}>
              <X />
            </Button>
          )}
        </header>

        {folded ? (
          // The rail keeps what is not a list: the way back, the work still
          // owed, and the person using it. A session title cut to three
          // characters would be worse than not showing one.
          <>
            <WaitingLink count={waitingCount} active={pathname === '/waiting'} collapsed />
            <NotificationsLink {...notified} active={pathname === '/notifications'} collapsed />
            {projectId && <ProjectNav projectId={projectId} collapsed />}
            <UserMenu collapsed />
          </>
        ) : (
          <>
        {/* On a phone the top bar already carries what waits, as a button
            that only shows when something does. */}
        {wide && <WaitingLink count={waitingCount} active={pathname === '/waiting'} />}
        {wide && <NotificationsLink {...notified} active={pathname === '/notifications'} />}
        <PinnedSessions current={params.sessionId} projectId={projectId} projects={projects.data ?? []} waiting={waiting} limit={wide ? undefined : 3} />
        <section className="space-y-2">
          <ProjectSwitcher projects={projects.data ?? []} current={projectId} onSwitch={switchProject} />
          {projectId && (wide ? <ProjectNav projectId={projectId} /> : <ProjectTiles projectId={projectId} />)}
        </section>

        <section data-tour="sessions" className="flex flex-col gap-2 md:min-h-0 md:flex-1">
          <div className="flex items-center justify-between">
            <Label>{showArchived ? 'Archived sessions' : 'Sessions'}</Label>
            <div className="flex items-center">
              <Button
                variant="ghost"
                size="icon"
                title={showArchived ? 'Back to active sessions' : 'Show archived sessions'}
                onClick={() => setShowArchived((shown) => !shown)}
              >
                {showArchived ? <ArchiveRestore /> : <Archive />}
              </Button>
              {projectId && !showArchived && (
                <Button asChild variant="ghost" size="icon" title="New session">
                  <Link to="/sessions/new" search={{ projectId }}>
                    <Plus />
                  </Link>
                </Button>
              )}
            </div>
          </div>
          <SessionList projectId={projectId} projects={projects.data ?? []} current={params.sessionId} waiting={waiting} showArchived={showArchived} enabled={wide || drawer} />
        </section>

            <UserMenu />
          </>
        )}
        </>}
        {wide && !folded && <SidebarResizer width={sidebarWidth} onResize={showSidebarWidth} onResized={keepSidebarWidth} />}
      </aside>

      <main className="flex min-h-0 flex-col overflow-hidden">
        {/* Which Project the sidebar is pointing at, for the views that have no
            Project in their own URL. */}
        <SelectedProject.Provider value={projectId}>{children}</SelectedProject.Provider>
      </main>
      <JobEndedNotices />
    </div>
  );
}

type SessionActivity = 'validation' | 'input' | 'running' | 'blocked' | 'stopping' | 'queued' | 'idle';

function sessionState(
  session: Session,
  waiting: Map<string, 'validation' | 'input'>,
): SessionActivity {
  const asked = waiting.get(session.id);
  if (asked) return asked;
  switch (session.activeJobStatus) {
    case undefined:
      return 'idle';
    // Held by a backend that is offline or out of quota: nothing runs.
    case 'WAITING_BACKEND':
      return 'blocked';
    case 'QUEUED':
      return 'queued';
    case 'CANCELLING':
      return 'stopping';
    default:
      return 'running';
  }
}

/**
 * Which Session is working and which one waits for the user, at a glance.
 *
 * The two that wait are the loud ones, in the warning colour: they are the only
 * states a person has to act on. Working is a quiet pulse, and a Session with
 * nothing going shows nothing at all, which is most of the list.
 */
function SessionState({ state }: { state: SessionActivity }) {
  switch (state) {
    case 'validation':
      return <ShieldAlert className="text-warn-text size-4 shrink-0" aria-label="Waiting for your approval" />;
    case 'input':
      return (
        <MessageCircleQuestion className="text-warn-text size-4 shrink-0" aria-label="Waiting for your answer" />
      );
    case 'running':
      return <LoaderCircle className="text-accent size-3.5 shrink-0 animate-spin" aria-label="Working" />;
    case 'blocked':
      return <TriangleAlert className="text-warn-text size-4 shrink-0" aria-label="Waiting for its backend" />;
    case 'stopping':
      return <LoaderCircle className="text-muted size-3.5 shrink-0 animate-spin" aria-label="Stopping" />;
    case 'queued':
      return <Clock className="text-muted size-3.5 shrink-0" aria-label="Queued" />;
    case 'idle':
      return null;
  }
}

/**
 * Whether a Session holds something the person was not shown: what the agent
 * said, or a failure, while no screen of theirs had it open. The one on screen
 * is being read, so it never stands out, even for the moment before Core hears
 * it was.
 */
function unread(session: Session, current?: string): boolean {
  return (Boolean(session.unread) || wokeFromSnooze(session)) && session.id !== current;
}

const SCOPE_KEY = 'threavia.sessions.scope';

/** This Project or all of them, remembered on this device. */
function useSessionScope(): ['project' | 'all', (scope: 'project' | 'all') => void] {
  const [scope, setScope] = useState<'project' | 'all'>(() => {
    try {
      return window.localStorage.getItem(SCOPE_KEY) === 'all' ? 'all' : 'project';
    } catch {
      return 'project';
    }
  });
  const keep = (next: 'project' | 'all') => {
    setScope(next);
    try {
      window.localStorage.setItem(SCOPE_KEY, next);
    } catch {
      // Kept for as long as the page stays open instead.
    }
  };
  return [scope, keep];
}

/**
 * The Sessions as an inbox: what waits for a decision first, then what works,
 * then what finished since it was last read, then the rest by last activity.
 * A search narrows every section; "All projects" lists every Project's
 * Sessions, each row saying which Project it belongs to.
 *
 * Archived Sessions keep a plain list, newest first: nothing is owed to them.
 */
function SessionList({
  projectId,
  projects,
  current,
  waiting,
  showArchived,
  enabled,
}: {
  projectId?: string;
  projects: Project[];
  current?: string;
  waiting: Map<string, 'validation' | 'input'>;
  showArchived: boolean;
  enabled: boolean;
}) {
  const [scope, setScope] = useSessionScope();
  const [query, setQuery] = useState('');
  const [showSnoozed, setShowSnoozed] = useState(false);
  // The Session being dragged, and the Project it is over: dragging a row
  // shows the Projects as places to drop it.
  const [dragged, setDragged] = useState<Session | undefined>();
  const [over, setOver] = useState<string | undefined>();
  const move = useMoveSessionToProject();
  // A snooze whose time came moves its Session back without waiting for news.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const everywhere = scope === 'all' && !showArchived;
  const own = useSessions(projectId, showArchived, enabled);
  const all = useAllSessions(projects.map((project) => project.id), enabled && everywhere);
  const listed = (everywhere ? all.data : own.data ?? []).filter((session) =>
    showArchived ? session.status === 'ARCHIVED' : session.status !== 'ARCHIVED',
  );
  const nameOf = (id: string) => projects.find((project) => project.id === id)?.name;

  const sections = showArchived
    ? [{ key: 'recent' as const, sessions: listed.filter((session) => matchesSearch(session.title, query)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }]
    : sessionSections(listed, { waiting: (id) => waiting.has(id), current, query, now });
  const total = sections.reduce((sum, section) => sum + section.sessions.length, 0);
  const project = projects.find((candidate) => candidate.id === projectId);

  return (
    <>
      <div className="space-y-1.5">
        <div className="border-border bg-surface focus-within:border-muted/60 flex items-center gap-2 rounded-md border px-2">
          <Search className="text-muted size-3.5 shrink-0" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery('');
              }
            }}
            placeholder={showArchived ? 'Search archived sessions' : 'Search sessions'}
            aria-label="Search sessions"
            className="placeholder:text-muted min-h-11 min-w-0 flex-1 bg-transparent text-base outline-none md:min-h-8 md:text-sm"
          />
        </div>
        {!showArchived && projects.length > 1 && (
          <div role="radiogroup" aria-label="Which sessions" className="border-border bg-surface-2 text-muted flex rounded-md border p-0.5 text-xs">
            {(['project', 'all'] as const).map((option) => (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={scope === option}
                onClick={() => setScope(option)}
                className={cn(
                  'min-h-11 min-w-0 flex-1 truncate rounded px-2 transition-colors md:min-h-7',
                  scope === option ? 'bg-surface text-text shadow-sm' : 'hover:text-text',
                )}
              >
                {option === 'all' ? 'All projects' : project?.name ?? 'This project'}
              </button>
            ))}
          </div>
        )}
      </div>
      {dragged && (
        <ul aria-label="Move to project" className="border-border bg-surface-2 space-y-0.5 rounded-md border p-1 text-sm">
          {projects.filter((candidate) => candidate.id !== dragged.projectId).map((candidate) => (
            <li
              key={candidate.id}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setOver(candidate.id);
              }}
              onDragLeave={() => setOver((id) => (id === candidate.id ? undefined : id))}
              onDrop={(event) => {
                event.preventDefault();
                setOver(undefined);
                setDragged(undefined);
                move.mutate({ sessionId: dragged.id, projectId: candidate.id });
              }}
              className={cn('flex items-center gap-2 rounded px-2 py-1.5', over === candidate.id ? 'bg-accent/10 text-accent' : 'text-muted')}
            >
              <ProjectMark name={candidate.name} />
              <span className="min-w-0 flex-1 truncate">{candidate.name}</span>
            </li>
          ))}
        </ul>
      )}
      {move.error && <ActionError error={move.error} />}
      {move.data && <MoveNotice moved={move.data} projects={projects} onDismiss={move.reset} />}
      <div className="-mx-1 space-y-3 px-1 md:min-h-0 md:flex-1 md:overflow-y-auto">
        {total === 0 && (
          <p className="text-muted px-2 text-sm">
            {query ? 'No session matches.' : showArchived ? 'Nothing archived.' : 'No sessions yet.'}
          </p>
        )}
        {sections.map((section) => {
          if (section.sessions.length === 0) return null;
          // Put away on purpose: folded, unless a search is looking in it.
          const folded = section.key === 'snoozed' && !showSnoozed && !query;
          return (
            <section key={section.key} aria-label={showArchived ? 'Archived' : SESSION_SECTIONS[section.key]}>
              {!showArchived && (section.key === 'snoozed' ? (
                <button
                  type="button"
                  aria-expanded={!folded}
                  onClick={() => setShowSnoozed(!showSnoozed)}
                  className="text-muted hover:text-text flex w-full items-center gap-1 px-2 pb-1 text-left text-[0.6875rem] font-medium tracking-wide uppercase max-md:min-h-11"
                >
                  {folded ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
                  {SESSION_SECTIONS.snoozed}
                  <span className="figures ml-auto font-normal">{section.sessions.length}</span>
                </button>
              ) : (
                <h3 className={cn('flex items-center px-2 pb-1 text-[0.6875rem] font-medium tracking-wide uppercase', section.key === 'needs' ? 'text-warn-text' : 'text-muted')}>
                  {SESSION_SECTIONS[section.key]}
                  <span className="figures ml-auto font-normal">{section.sessions.length}</span>
                </h3>
              ))}
              {!folded && (
                <ul>
                  {section.sessions.map((session) => (
                    <li key={session.id} className="group relative">
                      <Link
                        to="/sessions/$sessionId"
                        params={{ sessionId: session.id }}
                        title={session.title || 'Untitled session'}
                        draggable={!showArchived && projects.length > 1}
                        onDragStart={(event) => {
                          event.dataTransfer.setData('text/plain', session.title || 'Untitled session');
                          event.dataTransfer.effectAllowed = 'move';
                          move.reset();
                          // After the drag has begun: changing the layout
                          // during dragstart makes Chrome cancel the drag.
                          window.setTimeout(() => setDragged(session), 0);
                        }}
                        onDragEnd={() => { setDragged(undefined); setOver(undefined); }}
                        className={cn(
                          'hover:bg-surface-2 flex items-center gap-2 rounded-md px-2 py-1.5 text-sm max-md:min-h-11',
                          current === session.id && 'bg-surface-2 font-medium',
                          (section.key === 'recent' || section.key === 'snoozed') && !showArchived && current !== session.id && 'text-muted hover:text-text',
                        )}
                      >
                        <SessionTitle session={session} className={cn(unread(session, current) && 'text-text font-medium')}>
                          {session.title || 'Untitled session'}
                        </SessionTitle>
                        {everywhere && session.projectId !== projectId && (
                          <span className="border-border text-muted max-w-24 shrink-0 truncate rounded border px-1 text-[0.6875rem]">{nameOf(session.projectId)}</span>
                        )}
                        {unread(session, current) && <UnreadDot />}
                        {section.key === 'recent' && <span className="text-muted shrink-0 text-xs">{ago(session.updatedAt).replace(' ago', '')}</span>}
                        {section.key === 'snoozed' && <span className="text-muted shrink-0 text-xs">{snoozeBack(session)}</span>}
                        <MonitorBadge session={session} /><SessionState state={sessionState(session, waiting)} />
                      </Link>
                      {/* Out of the link, beside it: a control inside a link is
                          two targets in one. Shown when the row is pointed at
                          or reached with the keyboard; a phone snoozes and
                          archives from the conversation's header. */}
                      <SessionMenu session={session} current={current}>
                        <button
                          type="button"
                          aria-label={`Actions for ${session.title || 'Untitled session'}`}
                          title="Snooze, archive or delete"
                          className="bg-surface-2 text-muted hover:text-text data-[state=open]:text-text absolute top-1/2 right-1 hidden size-6 -translate-y-1/2 place-items-center rounded opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 md:grid"
                        >
                          <Ellipsis className="size-3.5" />
                        </button>
                      </SessionMenu>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </>
  );
}

/**
 * Where a dropped Session went, and what stayed behind: a task or decision
 * linked to work that did not move keeps its Project, and the person would
 * not otherwise know.
 */
function MoveNotice({ moved, projects, onDismiss }: { moved: { session: Session; knowledge: SessionMoveKnowledge }; projects: Project[]; onDismiss: () => void }) {
  const { session, knowledge } = moved;
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const followed = [
    knowledge.movedTasks.length > 0 && count(knowledge.movedTasks.length, 'task'),
    knowledge.movedDecisions.length > 0 && count(knowledge.movedDecisions.length, 'decision'),
  ].filter(Boolean);
  const stayed = [
    knowledge.leftTasks.length > 0 && count(knowledge.leftTasks.length, 'task'),
    knowledge.leftDecisions.length > 0 && count(knowledge.leftDecisions.length, 'decision'),
  ].filter(Boolean);
  const name = projects.find((project) => project.id === session.projectId)?.name ?? 'the other project';
  return (
    <div role="status" className="border-border bg-surface-2 flex items-start gap-2 rounded-md border px-2 py-1.5 text-xs">
      <p className="text-muted min-w-0 flex-1">
        Moved “{session.title || 'Untitled session'}” to {name}
        {followed.length > 0 && <>, with {followed.join(' and ')}</>}.
        {stayed.length > 0 && <> {stayed.join(' and ')} stayed behind, linked to work that did not move.</>}
      </p>
      <button type="button" onClick={onDismiss} aria-label="Dismiss" className="text-muted hover:text-text shrink-0">
        <X className="size-3.5" />
      </button>
    </div>
  );
}

/**
 * The mark of something unread. The title beside it turns medium weight too,
 * so the state is never colour alone.
 */
/**
 * A session's title in a list and, when the person asked for it, the model
 * and effort its next job uses, on a quieter line under it.
 */
function SessionTitle({ session, className, children }: { session: Session; className?: string; children: React.ReactNode }) {
  const preferences = usePreferences();
  const backends = useBackends();
  const label = preferences.data?.showSessionModel
    ? sessionModelLabel(session, backends.data?.find((backend) => backend.id === (session.backendInstanceId ?? '')) ?? backends.data?.find((backend) => backend.isDefault))
    : undefined;
  if (!label) return <span className={cn('min-w-0 flex-1 truncate', className)}>{children}</span>;
  return (
    <span className="min-w-0 flex-1">
      <span className={cn('block truncate', className)}>{children}</span>
      <span className="text-muted block truncate text-[0.6875rem] font-normal">{label}</span>
    </span>
  );
}

function UnreadDot({ label = 'Unread' }: { label?: string }) {
  return <span role="img" aria-label={label} title={label} className="bg-accent size-2 shrink-0 rounded-full" />;
}

/**
 * What every Project navigation entry looks like, and how it says it is the
 * one on screen.
 */
const nav = {
  className: 'hover:bg-surface-2 flex items-center gap-2 rounded-md px-2 py-1.5 text-sm max-md:min-h-11',
  activeProps: { className: 'bg-surface-2 font-medium' },
};

const rail = {
  className: 'hover:bg-surface-2 text-muted hover:text-text flex size-8 items-center justify-center rounded-md [&_svg]:size-4',
  activeProps: { className: 'bg-surface-2 text-text' },
};

/**
 * The way to everything waiting for a decision, across projects, above the
 * project it would otherwise hide behind. Quiet when nothing waits; loud when
 * something does.
 */
function WaitingLink({ count, active, collapsed = false }: { count: number; active: boolean; collapsed?: boolean }) {
  const label = count > 0 ? `${count} waiting for you` : 'Nothing waiting';
  if (collapsed) {
    return (
      <Link to="/waiting" title={label} aria-label={label} className={cn(rail.className, active && rail.activeProps.className, 'relative')}>
        <Inbox />
        {count > 0 && <span className="bg-warn ring-surface absolute top-1 right-1 size-2 rounded-full ring-2" />}
      </Link>
    );
  }
  return (
    <Link to="/waiting" data-tour="waiting" className={cn(nav.className, active && nav.activeProps.className)}>
      <Inbox className={cn('size-4', count > 0 ? 'text-warn-text' : 'text-muted')} />
      <span className={cn('flex-1', count > 0 && 'font-medium')}>Waiting</span>
      {count > 0 && <Badge tone="warn" className="figures">{count}</Badge>}
    </Link>
  );
}

/**
 * The way to what agents told the person. Quiet when nothing is unread, and
 * loud as soon as one of them is a warning.
 */
function NotificationsLink({ count, warning, active, collapsed = false }: { count: number; warning: boolean; active: boolean; collapsed?: boolean }) {
  const label = count > 0 ? `${count} unread ${count === 1 ? 'notification' : 'notifications'}${warning ? ', with a warning' : ''}` : 'No notifications';
  if (collapsed) {
    return (
      <Link to="/notifications" title={label} aria-label={label} className={cn(rail.className, active && rail.activeProps.className, 'relative')}>
        <Bell />
        {count > 0 && <span className={cn('ring-surface absolute top-1 right-1 size-2 rounded-full ring-2', warning ? 'bg-warn' : 'bg-accent')} />}
      </Link>
    );
  }
  return (
    <Link to="/notifications" data-tour="notifications" className={cn(nav.className, active && nav.activeProps.className)}>
      <Bell className={cn('size-4', warning ? 'text-warn-text' : 'text-muted')} />
      <span className={cn('flex-1', count > 0 && 'font-medium')}>Notifications</span>
      {count > 0 && <Badge tone={warning ? 'warn' : 'neutral'} className="figures">{count}</Badge>}
    </Link>
  );
}

/**
 * The Sessions the person pinned, whatever their Project, right under what
 * waits: the few conversations they go back and forth between, one click
 * apart even when the Projects are not. A row from another Project names it,
 * since the title alone does not say where a click lands.
 *
 * Nothing at all until something is pinned, so a person who never pins sees
 * the sidebar they had.
 */
function PinnedSessions({
  current,
  projectId,
  projects,
  waiting,
  limit,
}: {
  current?: string;
  projectId?: string;
  projects: Project[];
  waiting: Map<string, 'validation' | 'input'>;
  /** On a phone, how many to list before the rest fold behind a count. */
  limit?: number;
}) {
  const pinned = usePinnedSessions();
  const pin = usePinSession();
  const [unfolded, setUnfolded] = useState(false);
  const sessions = sessionsByTitle(pinned.data ?? []);
  if (sessions.length === 0) return null;

  // Folded on a phone past a few, so the drawer still reaches the session
  // list. What waits for a decision, and the one open, stay whatever their
  // place: those are the rows the drawer was opened for.
  const shown =
    limit === undefined || unfolded
      ? sessions
      : sessions.filter((session, index) => index < limit || session.id === current || waiting.has(session.id));
  const folded = sessions.length - shown.length;

  const nameOf = (id: string) => projects.find((project) => project.id === id)?.name;
  return (
    <section data-tour="pinned" className="space-y-0.5">
      <p className="text-muted flex items-center gap-1.5 px-2 pb-1 text-xs">
        <Pin className="size-3" />
        Pinned
      </p>
      <ul>
        {shown.map((session) => {
          const elsewhere = session.projectId !== projectId ? nameOf(session.projectId) : undefined;
          const title = session.title || 'Untitled session';
          return (
            <li key={session.id} className="group relative">
              <Link
                to="/sessions/$sessionId"
                params={{ sessionId: session.id }}
                title={elsewhere ? `${title} · ${elsewhere}` : title}
                className={cn(
                  'hover:bg-surface-2 flex items-center gap-2 rounded-md px-2 py-1.5 text-sm max-md:min-h-11',
                  current === session.id && 'bg-surface-2 font-medium',
                )}
              >
                <SessionTitle session={session} className={cn(unread(session, current) && 'font-medium')}>{title}</SessionTitle>
                {elsewhere && (
                  <span className="text-muted max-w-24 shrink-0 truncate text-xs font-normal">{elsewhere}</span>
                )}
                {unread(session, current) && <UnreadDot />}
                <MonitorBadge session={session} /><SessionState state={sessionState(session, waiting)} />
                {/* Room for the unpin button, which sits over the row's end. */}
                <span className="w-0 shrink-0 transition-[width] md:group-focus-within:w-5 md:group-hover:w-5" />
              </Link>
              <button
                type="button"
                title="Unpin"
                aria-label={`Unpin ${title}`}
                onClick={() => pin.mutate({ session, pinned: false })}
                className="text-muted hover:text-text hover:bg-surface absolute top-1/2 right-1 hidden size-6 -translate-y-1/2 items-center justify-center rounded opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 md:flex"
              >
                <PinOff className="size-3.5" />
              </button>
            </li>
          );
        })}
      </ul>
      {(folded > 0 || unfolded) && limit !== undefined && sessions.length > limit && (
        <button
          type="button"
          aria-expanded={unfolded}
          onClick={() => setUnfolded(!unfolded)}
          className="text-muted hover:text-text hover:bg-surface-2 flex min-h-11 w-full items-center gap-2 rounded-md px-2 text-left text-xs"
        >
          {unfolded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          {unfolded ? 'Show fewer' : `${folded} more pinned`}
        </button>
      )}
    </section>
  );
}

/**
 * The parts of a Project as a grid of tiles, for the phone's drawer.
 *
 * As a list they were seven rows of 44px — two thirds of a phone's height —
 * above the sessions the drawer is mostly opened for. Tiles keep every
 * destination one tap away, each still named, in two short rows. The count of
 * open tasks rides on its tile, as it rides on its row on a desktop.
 */
function ProjectTiles({ projectId }: { projectId: string }) {
  const tasks = useTasks(projectId, false);
  const open = tasks.data?.length ?? 0;
  const tiles = [
    { to: '/projects/$projectId/tasks', label: 'Tasks', Icon: ListChecks, count: open },
    ...SECTIONS.map((section) => ({ ...section, count: 0 })),
  ] as const;
  return (
    <nav aria-label="Project" className="-mx-1 grid grid-cols-4">
      {tiles.map(({ to, label, Icon, count }) => (
        <Link
          key={to}
          to={to}
          params={{ projectId }}
          title={label === 'Tasks' ? `${open} open task${open === 1 ? '' : 's'}` : label}
          className="text-muted hover:bg-surface-2 hover:text-text flex min-h-14 flex-col items-center justify-center gap-1 rounded-md px-0.5 text-[0.6875rem] leading-none"
          activeProps={{ className: 'bg-surface-2 text-text font-medium' }}
        >
          <span className="relative">
            <Icon className="size-[1.125rem]" />
            {count > 0 && (
              <span className="bg-accent text-accent-text ring-surface figures absolute -top-1.5 -right-2.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.625rem] font-medium ring-2">
                {count > 99 ? '99+' : count}
              </span>
            )}
          </span>
          <span className="max-w-full truncate">{label}</span>
        </Link>
      ))}
    </nav>
  );
}

/**
 * The parts of a Project, in the order they are usually wanted.
 *
 * Tasks are not in here: they carry a count, so they have a component of their
 * own rather than a row that pretends to be like the others.
 */
const SECTIONS = [
  { to: '/projects/$projectId/memory', label: 'Memory', Icon: BookText },
  { to: '/projects/$projectId/artifacts', label: 'Artifacts', Icon: Package },
  { to: '/projects/$projectId/skills', label: 'Skills', Icon: Sparkles },
  { to: '/projects/$projectId/instructions', label: 'Instructions', Icon: FileText },
  { to: '/projects/$projectId/permissions', label: 'Permissions', Icon: ShieldCheck },
  { to: '/projects/$projectId/directories', label: 'Directories', Icon: Folder },
  { to: '/projects/$projectId/audit', label: 'Audit', Icon: History },
] as const;

/**
 * Where everything a Project holds is reached from.
 *
 * Folded, it keeps every entry rather than only the tasks: a rail that drops
 * four of its five destinations is not folded, it is emptied, and the way back
 * to them would be unfolding the sidebar first.
 */
function ProjectNav({ projectId, collapsed = false }: { projectId: string; collapsed?: boolean }) {
  if (collapsed) {
    return (
      <nav className="flex flex-col items-center gap-1">
        <OpenTasks projectId={projectId} collapsed />
        {SECTIONS.map(({ to, label, Icon }) => (
          <Link key={to} to={to} params={{ projectId }} title={label} {...rail}>
            <Icon />
          </Link>
        ))}
      </nav>
    );
  }

  return (
    <nav className="space-y-0.5">
      <OpenTasks projectId={projectId} />
      {SECTIONS.map(({ to, label, Icon }) => (
        <Link key={to} to={to} params={{ projectId }} {...nav}>
          <Icon className="text-muted size-4" />
          {label}
        </Link>
      ))}
    </nav>
  );
}

/**
 * The work still owed on this Project, as a count that is always on screen.
 *
 * Tasks are what an agent and a person agree is left to do, and they were a tab
 * behind a link: something you had to already know about to go and look at. The
 * count belongs where the eye passes anyway, folded sidebar included, because a
 * number nobody sees cannot remind anyone of anything.
 */
function OpenTasks({ projectId, collapsed = false }: { projectId: string; collapsed?: boolean }) {
  const tasks = useTasks(projectId, false);
  const open = tasks.data?.length ?? 0;
  const title = `${open} open task${open === 1 ? '' : 's'}`;

  if (collapsed) {
    return (
      <Button asChild variant="ghost" size="icon" title={title} className="relative self-center">
        <Link to="/projects/$projectId/tasks" params={{ projectId }}>
          <ListChecks />
          {open > 0 && (
            <span className="bg-accent text-accent-text ring-surface absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[0.625rem] font-medium ring-2">
              {open > 99 ? '99+' : open}
            </span>
          )}
        </Link>
      </Button>
    );
  }

  return (
    <Link to="/projects/$projectId/tasks" params={{ projectId }} title={title} {...nav}>
      <ListChecks className="text-muted size-4" />
      <span className="flex-1">Tasks</span>
      {/* Nothing left is worth saying too: an empty badge reads as a bug. */}
      <Badge tone={open > 0 ? 'accent' : 'neutral'}>{open}</Badge>
    </Link>
  );
}


const WIDTH_KEY = 'threavia.sidebar.width';
/** 17rem, the width the sidebar had before it could be resized. */
const DEFAULT_WIDTH = 272;
const MIN_WIDTH = 224;
const MAX_WIDTH = 480;
const clampWidth = (width: number) => Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)));

/**
 * How wide the sidebar is on a desktop, remembered between visits. Long titles
 * and the Project of each Session in "All projects" want more room than the
 * default leaves; a narrow window wants less.
 */
function useSidebarWidth(): [number, (width: number) => void, (width: number) => void] {
  const [width, setWidth] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem(WIDTH_KEY));
      return saved ? clampWidth(saved) : DEFAULT_WIDTH;
    } catch {
      return DEFAULT_WIDTH;
    }
  });
  const show = (next: number) => setWidth(clampWidth(next));
  // Written once the drag ends, not at every pixel of it.
  const keep = (next: number) => {
    setWidth(clampWidth(next));
    try {
      window.localStorage.setItem(WIDTH_KEY, String(clampWidth(next)));
    } catch {
      // The width lasts this visit instead.
    }
  };
  return [width, show, keep];
}

/**
 * The edge of the sidebar, dragged to resize it. The keyboard does the same
 * with the arrows once it has the focus, and a double click puts the default
 * width back.
 */
function SidebarResizer({ width, onResize, onResized }: { width: number; onResize: (width: number) => void; onResized: (width: number) => void }) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the sidebar"
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize · double-click for the default width"
      className="hover:bg-accent/40 focus-visible:bg-accent/60 active:bg-accent/60 absolute inset-y-0 -right-1 z-10 hidden w-2 cursor-col-resize outline-none transition-colors md:block"
      onPointerDown={(event) => {
        event.preventDefault();
        const handle = event.currentTarget;
        handle.setPointerCapture(event.pointerId);
        // The sidebar starts at the left edge of the window: the pointer is
        // the width. Text must not be selected while dragging across it.
        document.body.style.userSelect = 'none';
        let last = width;
        const move = (moved: PointerEvent) => {
          last = moved.clientX;
          onResize(last);
        };
        const end = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', end);
          handle.removeEventListener('pointercancel', end);
          document.body.style.userSelect = '';
          onResized(last);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
      }}
      onDoubleClick={() => onResized(DEFAULT_WIDTH)}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 48 : 16;
        const next =
          event.key === 'ArrowLeft' ? width - step
            : event.key === 'ArrowRight' ? width + step
              : event.key === 'Home' ? MIN_WIDTH
                : event.key === 'End' ? MAX_WIDTH
                  : undefined;
        if (next === undefined) return;
        event.preventDefault();
        onResized(next);
      }}
    />
  );
}
const COLLAPSED_KEY = 'threavia.sidebar.collapsed';

/**
 * Whether the sidebar is folded away, remembered between visits.
 *
 * Someone who hid it did so because they wanted the room, and having to hide it
 * again on every reload is the same annoyance repeated. Browser storage can be
 * unavailable or refused, and the sidebar showing is the state that still works
 * when it is.
 */
function useCollapsed(): [boolean, (collapsed: boolean) => void] {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem(COLLAPSED_KEY) === 'true';
    } catch {
      return false;
    }
  });

  const remember = (next: boolean) => {
    setCollapsed(next);
    try {
      window.localStorage.setItem(COLLAPSED_KEY, String(next));
    } catch {
      // Nothing to do: the preference lasts this visit instead of every visit.
    }
  };

  return [collapsed, remember];
}

/**
 * Who is using the client, and the way to everything about them.
 *
 * At the foot of the sidebar because that is where a person looks for
 * themselves. It says the one thing that cannot wait for anyone to open
 * anything — whether the backends are there to answer — and opens onto the
 * settings, each a tab of their own page.
 */
function UserMenu({
  collapsed = false,
}: {
  collapsed?: boolean;
}) {
  const me = useMe();
  const backends = useBackends();
  const navigate = useNavigate();

  // Authenticated or not is not a detail to smooth over: in ModeNone nobody was
  // asked to prove anything, and the id is whatever Core was configured with.
  const anonymous = !me.data || me.data.authMode === 'none';
  // In mode none nobody signed in, but Core still names the one user it
  // attributes everything to; that name is what the person knows themselves by.
  const name = me.data?.name || me.data?.email || me.data?.userId || 'anonymous';
  const live = (backends.data ?? []).filter((backend) => backend.ownershipStatus !== 'REVOKED');
  const unwell = live.filter((backend) => backend.operationalStatus !== 'READY');
  const status =
    live.length === 0
      ? 'No backend yet'
      : unwell.length > 0
        ? `${unwell.length} of ${live.length} ${live.length === 1 ? 'backend' : 'backends'} not ready`
        : // Counted, never named: a name alone reads as "the" backend, as if
          // there could only be one.
          `${live.length} ${live.length === 1 ? 'backend' : 'backends'} ready`;
  const go = (tab: AccountTab) => void navigate({ to: '/settings/$tab', params: { tab } });

  return (
    <Menu>
      <MenuTrigger asChild>
        {collapsed ? (
          // In the rail the avatar is the whole control, pushed to the foot
          // where it sits when the sidebar is open, so folding the sidebar
          // moves nothing a hand has already learned.
          <button
            type="button"
            title={`${name} · ${status}`}
            className="hover:bg-surface-2 data-[state=open]:bg-surface-2 relative mt-auto self-center rounded-full p-1"
          >
            <Avatar name={name} className="size-7 text-xs" />
            {(unwell.length > 0 || live.length === 0) && (
              <span className="bg-warn ring-surface absolute top-0.5 right-0.5 size-2 rounded-full ring-2" />
            )}
          </button>
        ) : (
          <button
            type="button"
            data-tour="user"
            className="hover:bg-surface-2 data-[state=open]:bg-surface-2 flex w-full items-center gap-2.5 rounded-md p-2 text-left"
          >
            <Avatar name={name} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{name}</span>
              <span
                className={cn(
                  'flex items-center gap-1.5 truncate text-xs',
                  unwell.length > 0 || live.length === 0 ? 'text-warn-text' : 'text-muted',
                )}
              >
                <span
                  className={cn(
                    'size-1.5 shrink-0 rounded-full',
                    unwell.length > 0 || live.length === 0 ? 'bg-warn' : 'bg-ok',
                  )}
                />
                {status}
              </span>
            </span>
            <ChevronsUpDown className="text-muted size-4 shrink-0" />
          </button>
        )}
      </MenuTrigger>
      <MenuContent side="top" align="start" className="min-w-60">
        <MenuLabel className="pb-1">
          <span className="text-text block text-sm font-medium">{name}</span>
          {anonymous ? 'No authentication configured' : `Signed in with ${me.data?.authMode}`}
        </MenuLabel>
        <MenuSeparator />
        {ACCOUNT_TABS.map(({ tab, label, Icon }) => (
          <MenuItem key={tab} className="min-h-11 md:min-h-0" onSelect={() => go(tab)}>
            <Icon className="text-muted size-4" />
            <span className="flex-1">{label}</span>
            {tab === 'backends' && unwell.length > 0 && <span className="bg-warn size-1.5 rounded-full" />}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/**
 * Which Project the sidebar shows, and the way to another or a new one.
 *
 * One control, the width of the sidebar, rather than a list box with a button
 * squeezed beside it: the Project is the frame of everything below, and
 * creating one is something done from the same place a Project is chosen.
 */
function ProjectSwitcher({
  projects,
  current,
  onSwitch,
}: {
  projects: Project[];
  current?: string;
  onSwitch: (projectId: string) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<'rename' | 'delete' | undefined>();
  const project = projects.find((candidate) => candidate.id === current);
  // The current Project's unread Sessions are in the list below it; the
  // others' are only reached through this menu, so the menu says so.
  const unreadElsewhere = projects.some((candidate) => candidate.id !== current && (candidate.unreadSessions ?? 0) > 0);

  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            title="Switch project"
            className="hover:bg-surface-2 data-[state=open]:bg-surface-2 border-border flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left text-sm max-md:min-h-11"
          >
            <ProjectMark name={project?.name} />
            <span className={cn('min-w-0 flex-1 truncate', project ? 'font-medium' : 'text-muted')}>
              {project?.name ?? 'No project'}
            </span>
            {unreadElsewhere && <UnreadDot label="Unread in another project" />}
            <ChevronsUpDown className="text-muted size-4 shrink-0" />
          </button>
        </MenuTrigger>
        <MenuContent align="start">
          <MenuLabel>Projects</MenuLabel>
          {projects.map((candidate) => (
            <MenuItem key={candidate.id} onSelect={() => onSwitch(candidate.id)}>
              <ProjectMark name={candidate.name} />
              <span className={cn('min-w-0 flex-1 truncate', (candidate.unreadSessions ?? 0) > 0 && 'font-medium')}>{candidate.name}</span>
              {(candidate.unreadSessions ?? 0) > 0 && (
                <Badge tone="accent" className="figures" title={`${candidate.unreadSessions} unread session${candidate.unreadSessions === 1 ? '' : 's'}`}>
                  {candidate.unreadSessions}
                </Badge>
              )}
              {candidate.id === current && <Check className="text-muted size-3.5 shrink-0" />}
            </MenuItem>
          ))}
          {projects.length > 0 && <MenuSeparator />}
          {project && <>
            <MenuItem onSelect={() => setEditing('rename')}><Pencil className="size-4" />Rename {project.name}…</MenuItem>
            <MenuItem className="text-danger" onSelect={() => setEditing('delete')}><Trash2 className="size-4" />Delete {project.name}…</MenuItem>
            <MenuSeparator />
          </>}
          <MenuItem onSelect={() => setCreating(true)}>
            <span className="text-muted flex size-6 shrink-0 items-center justify-center">
              <Plus className="size-4" />
            </span>
            New project…
          </MenuItem>
        </MenuContent>
      </Menu>
      <NewProjectDialog open={creating} onOpenChange={setCreating} onCreated={onSwitch} />
      {project && editing && <ManageProjectDialog key={`${project.id}/${editing}`} project={project} action={editing} onClose={() => setEditing(undefined)} />}
    </>
  );
}

/** A Project's initial, so it is found by shape in a list before it is read. */
function ProjectMark({ name }: { name?: string }) {
  return (
    <span className="bg-accent/10 text-accent flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold uppercase">
      {(name ?? '').trim().slice(0, 1) || '·'}
    </span>
  );
}

function ManageProjectDialog({ project, action, onClose }: { project: Project; action: 'rename' | 'delete'; onClose: () => void }) {
  const rename = useUpdateProject(project.id);
  const remove = useDeleteProject(project.id);
  const [name, setName] = useState(project.name);
  const deleting = action === 'delete';
  const mutation = deleting ? remove : rename;
  return <Dialog open onOpenChange={(open) => { if (!open && !mutation.isPending) onClose(); }}>
    <DialogContent>
      <DialogTitle>{deleting ? 'Delete project' : 'Rename project'}</DialogTitle>
      <DialogDescription>{deleting
        ? `Permanently delete “${project.name}” and its sessions, history, tasks, memory, schedules, skills and artifacts. Backend files and backend instances are kept. Stop all unfinished jobs before deleting.`
        : 'The new name will appear on all connected clients.'}</DialogDescription>
      <form className="space-y-3" onSubmit={(event) => {
        event.preventDefault();
        if (!deleting && !name.trim()) return;
        void (deleting ? remove.mutateAsync() : rename.mutateAsync({ name: name.trim() })).then(onClose).catch(() => {});
      }}>
        {!deleting && <><Label htmlFor="project-name">Project name</Label><Input id="project-name" autoFocus value={name} onChange={(event) => setName(event.target.value)} /></>}
        <ActionError error={mutation.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" type="button" onClick={onClose} disabled={mutation.isPending}>Cancel</Button>
          <Button variant={deleting ? 'danger' : 'primary'} type="submit" disabled={mutation.isPending || (!deleting && !name.trim())}>{mutation.isPending ? 'Saving…' : deleting ? 'Delete permanently' : 'Rename'}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

function NewProjectDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (projectId: string) => void;
}) {
  const create = useCreateProject();
  const [name, setName] = useState('');
  const setOpen = onOpenChange;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogTitle>New project</DialogTitle>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim()) return;
            // The handler returns void, so the promise is discarded here rather
            // than handed to the DOM, which would never await it.
            // A failure is shown below the form; the promise only resolves
            // the success path.
            void create
              .mutateAsync(name.trim())
              .then((project) => {
                onCreated(project.id);
                setName('');
                setOpen(false);
              })
              .catch(() => {});
          }}
        >
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="homelab"
            autoFocus
          />
          <ActionError error={create.error} />
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="ghost" size="sm" type="button">
                Cancel
              </Button>
            </DialogClose>
            <Button variant="primary" size="sm" type="submit" disabled={create.isPending}>
              Create
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Whether the stream is up — or, in the demo, that this is the demo, and the
 * way back into its tour.
 */
function StreamBadge({ connected }: { connected: boolean }) {
  if (DEMO) {
    return (
      <button
        type="button"
        title="Fictitious data, nothing leaves this browser. Restart the tour."
        onClick={() => window.dispatchEvent(new Event('threavia:tour'))}
        className="bg-accent/12 text-accent hover:bg-accent/20 ml-auto rounded px-1.5 py-0.5 text-xs font-medium whitespace-nowrap"
      >
        Demo
      </button>
    );
  }
  return (
    <Badge tone={connected ? 'ok' : 'neutral'} title="Realtime stream" className="ml-auto">
      {connected ? 'live' : 'offline'}
    </Badge>
  );
}
