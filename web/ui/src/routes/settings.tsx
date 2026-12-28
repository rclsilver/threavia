import { MCPPane } from '@/components/mcp-pane';
import { ControlAccessPane } from '@/components/control-access-pane';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { ArrowLeft, BookText, ChevronRight, Copy, KeyRound, Monitor, Moon, Server, ShieldCheck, Sun, Trash2, type LucideIcon } from 'lucide-react';
import { useCallback, useState } from 'react';

import { useBackends, useClaimBackend, useIssueBackendToken, useMe, useProjects, useRevokeBackend, useSetDefaultBackend, useUpdatePreferences, usePreferences, useUpdates } from '@/api/queries';
import { backendUpdate, providerCli, providerUpdate } from '../../../../clients/shared/updates';
import type { BackendInstance } from '@/api/types';
import { NotificationsPane } from '@/components/notifications-pane';
import { DefaultPolicyPane } from '@/components/default-policy';
import { InstructionsPanel } from '@/components/instructions-panel';
import { DirectoriesPane } from '@/components/directories-pane';
import { BackendIcon, BackendQuotas } from '@/components/backend-info';
import { ConfirmLine, NewButton, RecordList, RecordRow } from '@/components/record-list';
import { DecisionsPane, SkillsPane } from '@/routes/project';
import { AuditTimeline } from '@/components/audit-timeline';
import { ActionError } from '@/components/ui/action-error';
import { Avatar } from '@/components/ui/avatar';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CheckboxField } from '@/components/ui/checkbox';
import { EmptyState } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { MenuItem } from '@/components/ui/menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useSelectedProject } from '@/use-project';
import { ACCOUNT_TABS, type AccountTab } from '@/lib/account-tabs';
import { cn, humanise, when } from '@/lib/utils';
import { useWideLayout } from '@/use-layout';
import { useTheme, type Theme } from '@/use-theme';
import { useShortcut } from '@/use-shortcut';


/**
 * Everything about the person and their machines, as a page of its own.
 *
 * It was a dialog behind the name at the foot of the sidebar, holding the
 * layout, the notifications and every backend one under the other. Each part
 * now has its page and URL, reached from an index or the desktop navigation.
 */
export function SettingsView() {
  const { tab } = useParams({ strict: false });
  const navigate = useNavigate();
  const me = useMe();
  const current = ACCOUNT_TABS.find((entry) => entry.tab === tab);

  // Escape goes back to where the person was, as it closed the dialog this was.
  useShortcut('Escape', useCallback(() => window.history.length > 1 ? window.history.back() : void navigate({ to: '/' }), [navigate]));

  // Authenticated or not is not a detail to smooth over: in ModeNone nobody was
  // asked to prove anything, and the id is whatever Core was configured with.
  const anonymous = !me.data || me.data.authMode === 'none';
  // In mode none nobody signed in, but Core still names the one user it
  // attributes everything to; that name is what the person knows themselves by.
  const name = me.data?.name || me.data?.email || me.data?.userId || 'anonymous';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="border-border/70 border-b px-3 py-3 sm:px-5">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            className="size-11 sm:size-8"
            title="Back (Esc)"
            aria-label="Back"
            onClick={() => (window.history.length > 1 ? window.history.back() : void navigate({ to: '/' }))}
          >
            <ArrowLeft />
          </Button>
          <Avatar name={name} />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[0.9375rem] font-semibold">Settings</h2>
            <p className="text-muted truncate text-xs">
              {name} · {anonymous
                ? 'No authentication is configured: everything here is attributed to one user.'
                : `Signed in with ${me.data?.authMode} as ${me.data?.userId}`}
            </p>
          </div>
        </div>
      </header>

      <div key={current?.tab ?? 'index'} className="min-h-0 flex-1 overflow-y-auto">
        <div className={cn('mx-auto w-full p-4 sm:p-6', current ? 'grid max-w-6xl gap-6 xl:grid-cols-[13rem_minmax(0,1fr)]' : 'max-w-3xl')}>
          <aside className={current ? 'hidden xl:block' : undefined}>
            {!current && <div className="mb-5 space-y-1">
              <h1 className="text-lg font-semibold">Your settings</h1>
              <p className="text-muted text-sm">Choose a page to manage your account, machines or this client.</p>
            </div>}
            <SettingsNavigation current={current?.tab} />
          </aside>
          {current && <section key={current.tab} aria-labelledby="settings-page-title" className="min-w-0 space-y-5">
            <Link to="/settings" className="text-muted hover:text-text inline-flex min-h-11 items-center gap-2 text-sm xl:hidden">
              <ArrowLeft className="size-4" aria-hidden="true" />
              All settings
            </Link>
            <div className="space-y-1">
              <h1 id="settings-page-title" className="text-lg font-semibold">{current.label}</h1>
              <p className="text-muted text-sm">{current.detail}</p>
            </div>
            {current.tab === 'mcp' && <MCPPane />}
            {current.tab === 'skills' && <SkillSettings />}
            {current.tab === 'control' && <ControlAccessPane />}
            {current.tab === 'appearance' && <AppearancePane />}
            {current.tab === 'notifications' && <NotificationsPane />}
            {current.tab === 'backends' && <BackendsPane />}
            {current.tab === 'permissions' && <InstancePermissions />}
            {current.tab === 'directories' && <DirectorySettings />}
            {current.tab === 'memory' && <CoreMemorySettings />}
            {current.tab === 'audit' && <AuditTimeline />}
          </section>}
        </div>
      </div>
    </div>
  );
}

/**
 * The broadest level, both halves: what the agent and its reviewer are told,
 * then what the agent may do. Each has its own save, as they are different
 * things that happen to be set at the same level.
 */
function InstancePermissions() {
  return (
    <div className="space-y-10">
      <section aria-labelledby="instance-instructions-title" className="space-y-3">
        <h2 id="instance-instructions-title" className="text-base font-semibold">Instructions</h2>
        <InstructionsPanel scope={{ kind: 'instance' }} />
      </section>
      <section aria-labelledby="instance-policy-title" className="space-y-3">
        <h2 id="instance-policy-title" className="text-base font-semibold">Permissions</h2>
        <DefaultPolicyPane />
      </section>
    </div>
  );
}

function SettingsNavigation({ current }: { current?: AccountTab }) {
  return <nav aria-label="Settings pages" data-tour="settings-pages">
    <ul className={cn(current ? 'space-y-1' : 'border-border divide-border divide-y rounded-(--radius-card) border')}>
      {ACCOUNT_TABS.map(({ tab, label, detail, Icon }) => (
        <li key={tab}>
          <Link
            to="/settings/$tab"
            params={{ tab }}
            aria-current={tab === current ? 'page' : undefined}
            className={cn(
              'hover:bg-surface-2 flex min-h-11 items-center gap-3 rounded-md text-sm',
              current ? 'px-3 py-2' : 'p-4',
              tab === current ? 'bg-surface-2 text-text font-medium' : 'text-muted hover:text-text',
            )}
          >
            <Icon className="size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className={cn('block', !current && 'text-text font-medium')}>{label}</span>
              {!current && <span className="text-muted mt-1 block text-sm">{detail}</span>}
            </span>
            {!current && <ChevronRight className="size-4 shrink-0" aria-hidden="true" />}
          </Link>
        </li>
      ))}
    </ul>
  </nav>;
}


const THEMES: { value: Theme; label: string; Icon: LucideIcon }[] = [
  { value: 'system', label: 'System', Icon: Monitor },
  { value: 'light', label: 'Light', Icon: Sun },
  { value: 'dark', label: 'Dark', Icon: Moon },
];

function CoreMemorySettings() {
  const [creating, setCreating] = useState(false);
  useShortcut('n', useCallback(() => setCreating(true), []));
  return <section data-tour="global-memory" className="space-y-4">
    <div className="flex justify-end">{!creating && <NewButton label="Record decision" onClick={() => setCreating(true)} />}</div>
    <DecisionsPane projectId="" creating={creating} onCreatingChange={setCreating} />
  </section>;
}

function SkillSettings() {
  const [creating, setCreating] = useState(false);
  useShortcut('n', useCallback(() => setCreating(true), []));
  return <section data-tour="global-skills" className="space-y-4">
    <div className="flex justify-end">{!creating && <NewButton label="Install skill" onClick={() => setCreating(true)} />}</div>
    <SkillsPane projectId="" creating={creating} onCreatingChange={setCreating} />
  </section>;
}

function DirectorySettings() {
  const selected = useSelectedProject();
  const [projectId, setProjectId] = useState(selected ?? '');
  const projects = useProjects();
  return <div className="space-y-4">
    <div className="space-y-1.5"><label htmlFor="settings-directory-scope" className="text-sm font-medium">Scope</label><Select value={projectId || '__global__'} onValueChange={(value) => setProjectId(value === '__global__' ? '' : value)}><SelectTrigger id="settings-directory-scope"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="__global__">Global — all my projects on this Core</SelectItem>{(projects.data ?? []).map((project) => <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>)}</SelectContent></Select></div>
    <ActionError error={projects.error} outcome="Projects could not be read" />
    <DirectoriesPane key={projectId} projectId={projectId} />
  </div>;
}

function AppearancePane() {
  const [wide, setWide] = useWideLayout();
  const [theme, setTheme] = useTheme();
  const preferences = usePreferences();
  const updatePreferences = useUpdatePreferences();
  return (
    <ul className="border-border divide-border divide-y rounded-(--radius-card) border">
      <li className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 p-4">
        <div className="min-w-0 flex-1 basis-64">
          <p className="font-medium">Theme</p>
          <p className="text-muted mt-1 text-sm">
            System follows this device and changes when it does. Light and Dark stay put, whatever the
            device says.
          </p>
        </div>
        <div role="radiogroup" aria-label="Theme" className="border-border bg-surface-2 flex rounded-md border p-0.5 text-sm">
          {THEMES.map(({ value, label, Icon }) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={theme === value}
              onClick={() => setTheme(value)}
              className={cn(
                'text-muted hover:text-text flex min-h-11 items-center gap-1.5 rounded px-3 transition-colors sm:min-h-8',
                theme === value && 'bg-surface text-text shadow-sm',
              )}
            >
              <Icon className="size-3.5" />
              {label}
            </button>
          ))}
        </div>
      </li>
      <li className="p-4">
        <CheckboxField checked={wide} onCheckedChange={setWide}>
          <span className="text-text font-medium">Use the full width of the window</span>
        </CheckboxField>
        <p className="text-muted mt-1 pl-6 text-sm">
          A conversation is held to a reading width by default, because a line running the whole of
          a wide screen loses the eye on the way back to the left margin. Turn this on and nothing is
          held back.
        </p>
      </li>
      <li className="p-4">
        <CheckboxField
          checked={preferences.data?.showSessionModel ?? false}
          disabled={!preferences.data}
          onCheckedChange={(showSessionModel) => updatePreferences.mutate({ showSessionModel })}
        >
          <span className="text-text font-medium">Show the model and effort in the session lists</span>
        </CheckboxField>
        <p className="text-muted mt-1 pl-6 text-sm">
          Under each session, the model and effort its next job uses. Saved for your account: it
          applies to the Web and to VS Code, on every device.
        </p>
        <ActionError error={updatePreferences.error} outcome="The preference was not saved" />
      </li>
    </ul>
  );
}

function backendTone(backend: BackendInstance): BadgeTone {
  if (backend.ownershipStatus === 'REVOKED') return 'danger';
  if (backend.operationalStatus === 'READY') return 'ok';
  if (backend.operationalStatus === 'DEGRADED') return 'warn';
  return 'neutral';
}

/** The machines that can run work, as rows, and the two ways to add one. */
function BackendsPane() {
  const backends = useBackends();
  const list = backends.data ?? [];

  return (
    <div className="space-y-8">
      {backends.isPending ? (
        <p className="text-muted text-sm">Reading the backends…</p>
      ) : list.length === 0 ? (
        <EmptyState>None yet. Issue a registration token below and start a backend with it.</EmptyState>
      ) : (
        <RecordList>
          {list.map((backend) => (
            <BackendRow key={backend.id} backend={backend} />
          ))}
        </RecordList>
      )}
      <AddBackend />
    </div>
  );
}

function BackendRow({ backend }: { backend: BackendInstance }) {
  const setDefault = useSetDefaultBackend();
  const revoke = useRevokeBackend();
  const [asking, setAsking] = useState(false);
  const [permissions, setPermissions] = useState(false);
  const [instructions, setInstructions] = useState(false);
  const revoked = backend.ownershipStatus === 'REVOKED';
  const updates = useUpdates().data;
  const update = backendUpdate(updates, backend.id);
  const cliUpdate = providerUpdate(updates, backend.id);

  return (
    <RecordRow
      icon={Server}
      mark={<span className="flex size-11 shrink-0 items-center justify-center sm:size-8"><BackendIcon provider={backend.backend} /></span>}
      tone={revoked ? 'text-muted' : backend.operationalStatus === 'READY' ? 'text-ok' : 'text-warn-text'}
      title={backend.name}
      muted={revoked}
      badges={
        <>
          <Badge tone={backendTone(backend)}>{humanise(backend.operationalStatus)}</Badge>
          <Badge title={backend.providerVersion && backend.backend ? `${providerCli(backend.backend)} ${backend.providerVersion}` : undefined}>
            {backend.backend ? humanise(backend.backend) : 'Unknown provider'}
            {backend.providerVersion && ` ${backend.providerVersion}`}
          </Badge>
          {backend.isDefault && <Badge tone="accent">Default</Badge>}
          {backend.ownershipStatus !== 'CLAIMED' && <Badge tone="warn">{humanise(backend.ownershipStatus)}</Badge>}
          {update && !revoked && <Badge tone="warn" title={update.detail}>Update needed</Badge>}
          {cliUpdate && !revoked && <Badge tone="warn" title={cliUpdate.detail}>{cliUpdate.title}</Badge>}
        </>
      }
      meta={
        <>
          {(backend.capabilities ?? []).map(humanise).join(', ') || 'no capability'} ·{' '}
          {backend.capacity?.activeRuns ?? 0}/{backend.capacity?.maxConcurrentRuns ?? 0} runs · last seen{' '}
          {when(backend.lastHeartbeatAt) || 'never'}
          {(backend.conditions ?? []).map((condition) => (
            <span key={condition.type} className="text-danger block font-sans">
              {condition.message || condition.reason || condition.type}
            </span>
          ))}
        </>
      }
      menuLabel={`More for ${backend.name}`}
      action={!revoked && <>
        <Button size="sm" onClick={() => setInstructions(!instructions)} aria-expanded={instructions}><BookText /><span>Instructions</span></Button>
        <Button size="sm" onClick={() => setPermissions(!permissions)} aria-expanded={permissions}><ShieldCheck /><span>Permissions</span></Button>
      </>}
      menu={
        !revoked && (
          <><MenuItem className="min-h-11 sm:min-h-0" disabled={setDefault.isPending} onSelect={() => setDefault.mutate(backend.isDefault ? null : backend.id)}>{backend.isDefault ? 'Clear default' : 'Use as default'}</MenuItem><MenuItem className="text-danger" onSelect={() => setAsking(true)}>
            <Trash2 className="size-4" />
            Revoke…
          </MenuItem></>
        )
      }
      below={
        <div className="space-y-3">
          <ActionError error={setDefault.error} outcome="Default backend not saved" recovery="Try again." />
          <BackendQuotas snapshot={backend.quotas} />
          {instructions && <InstructionsPanel scope={{ kind: 'backend', backendId: backend.id }} />}
          {permissions && <DefaultPolicyPane backendId={backend.id} />}
          {(asking || revoke.error) && <>
            <ConfirmLine
              question="Revoke its credential? It stops taking work at once."
              confirm="Revoke"
              pending={revoke.isPending}
              onConfirm={() => revoke.mutate(backend.id, { onSuccess: () => setAsking(false) })}
              onCancel={() => {
                setAsking(false);
                revoke.reset();
              }}
            />
            <ActionError error={revoke.error} recovery="It still holds its credential; try again." className="mt-1 text-xs" />
          </>}
        </div>
      }
    />
  );
}

/** A token for a backend to come, or a claim on one that is already running. */
function AddBackend() {
  const issue = useIssueBackendToken();
  const claim = useClaimBackend();
  const [claimCode, setClaimCode] = useState('');
  const [copied, setCopied] = useState(false);

  return (
    <section className="space-y-3">
      <h3 className="text-muted text-xs tracking-wide uppercase">Add a backend</h3>
      <ul className="border-border divide-border divide-y rounded-(--radius-card) border">
        <li className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-3">
            <KeyRound className="text-muted size-4 shrink-0" />
            <div className="min-w-0 flex-1 basis-56">
              <p className="text-sm font-medium">Registration token</p>
              <p className="text-muted text-sm">Good for one registration, for an hour. Core shows it once.</p>
            </div>
            <Button
              size="lg"
              disabled={issue.isPending}
              onClick={() => {
                setCopied(false);
                issue.mutate({ label: 'issued from the web client', ttlSeconds: 3600 });
              }}
            >
              {issue.data ? 'Another token' : 'New token'}
            </Button>
          </div>
          {issue.data && (
            <div className="space-y-1 pl-7">
              <div className="flex items-start gap-2">
                <code className="bg-surface-2 border-border min-w-0 flex-1 rounded-md border p-2 font-mono text-xs break-all">
                  {issue.data.token}
                </code>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-11 sm:size-8"
                  aria-label="Copy the token"
                  title="Copy"
                  onClick={() => {
                    void navigator.clipboard?.writeText(issue.data.token).then(() => setCopied(true)).catch(() => {});
                  }}
                >
                  <Copy />
                </Button>
              </div>
              <p className="text-muted text-xs">
                {copied ? 'Copied. ' : ''}Valid until {when(issue.data.expiresAt)}.
              </p>
            </div>
          )}
          <ActionError error={issue.error} outcome="No token" />
        </li>
        <li className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-3">
            <Server className="text-muted size-4 shrink-0" />
            <div className="min-w-0 flex-1 basis-56">
              <p className="text-sm font-medium">Claim an instance</p>
              <p className="text-muted text-sm">
                A backend that registered without a user prints a one-time code. Claiming it makes it
                yours.
              </p>
            </div>
          </div>
          <form
            className="flex gap-2 pl-7"
            onSubmit={(event) => {
              event.preventDefault();
              if (claimCode.trim()) claim.mutate(claimCode.trim(), { onSuccess: () => setClaimCode('') });
            }}
          >
            <Input
              aria-label="Claim code"
              value={claimCode}
              onChange={(event) => setClaimCode(event.target.value)}
              placeholder="Claim code"
              className="h-11 font-mono sm:h-9"
            />
            <Button size="lg" type="submit" disabled={!claimCode.trim() || claim.isPending}>
              Claim
            </Button>
          </form>
          <ActionError error={claim.error} outcome="Not claimed" className="pl-7" />
        </li>
      </ul>
    </section>
  );
}
