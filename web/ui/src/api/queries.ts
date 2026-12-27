import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';

import { api, idempotencyKey } from './client';
import { dropInterruptedAttention, dropResolvedAttention } from './attention-cache';
import { keys } from './keys';
import { projectsByName } from '../../../../clients/shared/sessions';
import { sortNotifications } from '../../../../clients/shared/notifications';
import { updateNotices, type UpdateNotice, type UpdatesReport } from '../../../../clients/shared/updates';
import type {
  Notification,
  Preferences,
  Artifact,
  AuditEntry,
  BackendInstance,
  BackendSkill,
  Decision,
  Event,
  ExecutionPolicy,
  Instructions,
  InstructionsView,
  ProjectInstructionsUpdate,
  PolicyView,
  PushConfig,
  FileDiff,
  SessionPolicy,
  Handoff,
  HandoffPreview,
  Job,
  KnownDirectory,
  KnownDirectoryBinding,
  List,
  Me,
  Project,
  Repository,
  WorkspaceFiles,
  Schedule,
  Session,
  SessionMoveKnowledge,
  Skill,
  SkillFile,
  SkillSource,
  Snapshot,
  Task,
  UserInputRequest,
  TaskStatus,
  ValidationRequest,
} from './types';

const items = <T>(list: List<T>) => list.items ?? [];

// ------------------------------------------------------------------ projects

export function useProjects() {
  return useQuery({
    queryKey: keys.projects(),
    queryFn: () => api.get<List<Project>>('/api/v1/projects').then(items),
    // Alphabetical wherever they are listed, whatever order Core answers in.
    select: projectsByName,
  });
}

export function useProject(projectId: string | undefined) {
  return useQuery({
    queryKey: keys.project(projectId ?? ''),
    queryFn: () => api.get<Project>(`/api/v1/projects/${projectId}`),
    enabled: Boolean(projectId),
  });
}

export function useCreateProject() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.post<Project>('/api/v1/projects', { name }),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['projects'] }),
  });
}

export function useUpdateProject(projectId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<Pick<Project, 'name' | 'description' | 'instructions'>>) =>
      api.patch<Project>(`/api/v1/projects/${projectId}`, patch),
    onSuccess: (project) => {
      queries.setQueryData(keys.project(projectId), project);
      void queries.invalidateQueries({ queryKey: ['projects'] });
      // The agent text is also the Project level of the layered instructions.
      void queries.invalidateQueries({ queryKey: ['instructions'] });
    },
  });
}

export function useDeleteProject(projectId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: () => api.delete(`/api/v1/projects/${projectId}`),
    onSuccess: () => {
      queries.removeQueries({ queryKey: keys.project(projectId) });
      void queries.invalidateQueries({ queryKey: ['projects'] });
      void queries.invalidateQueries({ queryKey: ['sessions'] });
      void queries.invalidateQueries({ queryKey: keys.attention() });
    },
  });
}

// --------------------------------------------------------------- directories

export function useDirectories(projectId: string | undefined) {
  return useQuery({
    queryKey: keys.directories(projectId ?? ''),
    queryFn: () =>
      api.get<List<KnownDirectory>>(projectId ? `/api/v1/projects/${projectId}/directories` : '/api/v1/directories').then(items),
    enabled: projectId !== undefined,
  });
}

export function useCreateDirectory(projectId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (input: { name: string; description?: string; gitRemote?: string | null }) =>
      api.post<KnownDirectory>(projectId ? `/api/v1/projects/${projectId}/directories` : '/api/v1/directories', input),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['directories'] }),
  });
}

export function useUpdateDirectory(directoryId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (patch: { name?: string; description?: string; gitRemote?: string }) => api.patch<KnownDirectory>(`/api/v1/directories/${directoryId}`, patch),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['directories'] }),
  });
}

export function useMakeDirectoryGlobal(directoryId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<KnownDirectory>(`/api/v1/directories/${directoryId}/global`),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['directories'] }),
  });
}

export function useDeleteDirectory(directoryId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: () => api.delete(`/api/v1/directories/${directoryId}`),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['directories'] }),
  });
}

export function useBindDirectory(directoryId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (input: { backendInstanceId: string; path: string }) => api.post<KnownDirectoryBinding>(`/api/v1/directories/${directoryId}/bindings`, input),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.bindings(directoryId) }),
  });
}

export function useUnbindDirectory(directoryId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (backendId: string) => api.delete(`/api/v1/directories/${directoryId}/bindings/${backendId}`),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.bindings(directoryId) }),
  });
}

export function useBindings(directoryId: string | undefined) {
  return useQuery({
    queryKey: keys.bindings(directoryId ?? ''),
    queryFn: () =>
      api
        .get<List<KnownDirectoryBinding>>(`/api/v1/directories/${directoryId}/bindings`)
        .then(items),
    enabled: Boolean(directoryId),
  });
}

// ------------------------------------------------------------------ backends

export function useBackends() {
  return useQuery({
    queryKey: keys.backends(),
    queryFn: () => api.get<List<BackendInstance>>('/api/v1/backends').then(items),
  });
}

// ------------------------------------------------------------------- updates

/** Where Core and the person's backends stand against their releases. */
export function useUpdates() {
  return useQuery({
    queryKey: keys.updates(),
    queryFn: () => api.get<UpdatesReport>('/api/v1/updates'),
    // Releases come out rarely, and Core asks GitHub on its own schedule.
    staleTime: 10 * 60_000,
    refetchInterval: 30 * 60_000,
  });
}

// The Core version this page loaded with: a later one means the tab still
// runs the previous Web.
let loadedCore: string | undefined;
const dismissedKey = 'threavia.updates.dismissed';

function dismissedNotices(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(dismissedKey) ?? '[]');
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * What should be updated, less what this browser dismissed. A dismissed
 * notice comes back with the next version, whose id differs.
 */
export function useUpdateNotices(): { notices: UpdateNotice[]; dismiss: (id: string) => void } {
  const updates = useUpdates();
  const [dismissed, setDismissed] = useState(dismissedNotices);
  if (updates.data?.core?.version && !loadedCore) loadedCore = updates.data.core.version;
  const notices = updateNotices(updates.data, { loadedCore }).filter((notice) => !dismissed.includes(notice.id));
  const dismiss = useCallback((id: string) => {
    setDismissed((current) => {
      const next = [...current.slice(-50), id];
      localStorage.setItem(dismissedKey, JSON.stringify(next));
      return next;
    });
  }, []);
  return { notices, dismiss };
}

// --------------------------------------------------------------- preferences

/** How Threavia looks to this person, on every client and device. */
export function usePreferences() {
  return useQuery({
    queryKey: keys.preferences(),
    queryFn: () => api.get<Preferences>('/api/v1/me/preferences'),
    staleTime: Infinity,
  });
}

/** Changes the preferences named; the stream tells the other clients. */
export function useUpdatePreferences() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<Preferences>) => api.patch<Preferences>('/api/v1/me/preferences', patch),
    onMutate: (patch) => {
      queries.setQueryData<Preferences>(keys.preferences(), (current) => current && { ...current, ...patch });
    },
    onSuccess: (preferences) => queries.setQueryData(keys.preferences(), preferences),
    onError: () => void queries.invalidateQueries({ queryKey: keys.preferences() }),
  });
}

export function useSetDefaultBackend() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (backendInstanceId: string | null) => api.put<void>('/api/v1/me/default-backend', { backendInstanceId }),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.backends() }),
  });
}

/** Who Core thinks it is talking to, and whether anyone proved it. */
export function useMe() {
  return useQuery({
    queryKey: keys.me(),
    queryFn: () => api.get<Me>('/api/v1/me'),
    staleTime: Infinity,
  });
}

/**
 * A one-shot token a new backend registers with.
 *
 * Core returns it once and never again, so the result is held by the caller
 * rather than refetched: a token nobody copied in time is replaced by issuing
 * another, not by asking for the same one.
 */
export function useIssueBackendToken() {
  return useMutation({
    mutationFn: (input: { label: string; ttlSeconds: number }) =>
      api.post<{ token: string; expiresAt: string }>('/api/v1/backend-tokens', input),
  });
}

/**
 * Revoking the persistent credential of a backend.
 *
 * The record stays, because Sessions point at it; what goes is the credential,
 * and a returning backend must register anew.
 */
export function useRevokeBackend() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (backendId: string) => api.post<void>(`/api/v1/backends/${backendId}/revoke`, {}),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.backends() }),
  });
}

/** Taking ownership of an instance that registered without a user. */
export function useClaimBackend() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (claimCode: string) =>
      api.post<BackendInstance>('/api/v1/backends/claim', { claimCode }),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.backends() }),
  });
}

export function useBackendSkills(backendId: string | undefined) {
  return useQuery({
    queryKey: keys.backendSkills(backendId ?? ''),
    queryFn: () =>
      api.get<List<BackendSkill>>(`/api/v1/backends/${backendId}/skills`).then(items),
    enabled: Boolean(backendId),
  });
}

// ------------------------------------------------------------------ sessions

export function useSessions(projectId: string | undefined, includeArchived = false, enabled = true) {
  return useQuery({
    queryKey: keys.sessions(projectId ?? '', includeArchived),
    queryFn: () =>
      api
        .get<List<Session>>(
          `/api/v1/projects/${projectId}/sessions?includeArchived=${includeArchived}`,
        )
        .then(items),
    enabled: Boolean(projectId) && enabled,
  });
}

/**
 * The active Sessions of every Project, read from each Project's own list so
 * the cache, and every refresh of it, is the same one the sidebar uses.
 */
export function useAllSessions(projectIds: string[], enabled = true) {
  return useQueries({
    queries: projectIds.map((projectId) => ({
      queryKey: keys.sessions(projectId, false),
      queryFn: () => api.get<List<Session>>(`/api/v1/projects/${projectId}/sessions?includeArchived=false`).then(items),
      enabled,
    })),
    combine: (results) => ({
      data: results.flatMap((result) => result.data ?? []),
      isPending: results.some((result) => result.isPending),
    }),
  });
}

/**
 * Archiving a Session, and bringing it back.
 *
 * Archiving is not deleting: the timeline, the costs and the decisions that
 * came out of it stay. It only takes the Session out of the list of what is
 * being worked on, which is the list a person reads twenty times a day.
 */
export function useArchiveSession() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, archived }: { sessionId: string; archived: boolean }) =>
      api.post<Session>(`/api/v1/sessions/${sessionId}/${archived ? 'archive' : 'restore'}`, {}),
    onSuccess: (_session, { sessionId }) => {
      void queries.invalidateQueries({ queryKey: ['sessions'] });
      void queries.invalidateQueries({ queryKey: keys.snapshot(sessionId) });
      void queries.invalidateQueries({ queryKey: keys.audit() });
    },
  });
}

export function useSnapshot(sessionId: string | undefined) {
  const queries = useQueryClient();
  return useQuery({
    queryKey: keys.snapshot(sessionId ?? ''),
    queryFn: async () => {
      const fresh = await api.get<Snapshot>(`/api/v1/sessions/${sessionId}`);
      // A snapshot is re-read when an event says something it cannot patch,
      // and it comes back as the recent window only. History the reader
      // already reached past that window stays, or it would vanish from under
      // them in the middle of reading it.
      const cached = queries.getQueryData<Snapshot>(keys.snapshot(sessionId ?? ''));
      // On a slow network, events can overtake the HTTP response. Never put
      // the Session back in the state it had before those events arrived.
      if (cached && cached.cursor > fresh.cursor) return cached;
      const start = fresh.events[0]?.sequence;
      if (!cached || start === undefined) return fresh;
      const older = cached.events.filter((event) => event.sequence < start);
      return older.length ? { ...fresh, events: [...older, ...fresh.events] } : fresh;
    },
    enabled: Boolean(sessionId),
    // The stream keeps it current from here on: refetching on every focus would
    // only reorder what is already correct.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
}

/**
 * The diff of one file a Job changed, computed by the backend when asked.
 *
 * Kept for the visit once read: the trees it compares never change, so asking
 * again would only cost the backend a git run.
 */
export function useFileDiff(sessionId: string, event: number, path: string, enabled: boolean) {
  return useQuery({
    queryKey: ['diff', sessionId, event, path],
    queryFn: () =>
      api.get<FileDiff>(
        `/api/v1/sessions/${sessionId}/diff?event=${event}&path=${encodeURIComponent(path)}`,
      ),
    enabled,
    staleTime: Infinity,
    retry: false,
  });
}

/**
 * Where the Session's working directory stands in git, read by its backend.
 *
 * Read again when the window comes back and when work ends, since both are
 * when it may have changed; never fetched from the remote unless asked, with
 * useFetchRepository.
 */
export function useRepository(sessionId: string) {
  return useQuery({
    queryKey: keys.repository(sessionId),
    queryFn: () => api.get<Repository>(`/api/v1/sessions/${sessionId}/repository`),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

/**
 * The files of the Session's working directory that match what was typed
 * after @, listed by its backend. The previous answer stays on screen while
 * the next one comes, so the list does not blink at each key.
 */
export function useWorkspaceFiles(sessionId: string, query: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.files(sessionId, query),
    queryFn: () =>
      api.get<WorkspaceFiles>(`/api/v1/sessions/${sessionId}/files?${new URLSearchParams({ query, limit: '30' })}`),
    enabled,
    staleTime: 15_000,
    retry: false,
    placeholderData: (previous) => previous,
  });
}

/** Fetches the remote first, so ahead and behind are true as of now. */
export function useFetchRepository(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: () => api.get<Repository>(`/api/v1/sessions/${sessionId}/repository?fetch=true`),
    onSuccess: (repository) => queries.setQueryData(keys.repository(sessionId), repository),
  });
}

const EARLIER_PAGE = 200;

/**
 * Reaches past the window a snapshot opened with, one page at a time.
 *
 * Pages are folded into the cached snapshot rather than kept apart, so the
 * timeline has one list to read and the stream keeps appending to the same one.
 * A page shorter than asked for is the beginning of the Session.
 */
export function useEarlierEvents(sessionId: string) {
  const queries = useQueryClient();
  const [exhausted, setExhausted] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setExhausted(false);
  }, [sessionId]);

  const snapshot = queries.getQueryData<Snapshot>(keys.snapshot(sessionId));
  const first = snapshot?.events[0];
  // The Session's own first event is the start of its history.
  const more = !exhausted && Boolean(first) && first?.type !== 'session.created';

  const load = useCallback(async () => {
    const oldest = queries.getQueryData<Snapshot>(keys.snapshot(sessionId))?.events[0];
    if (!oldest || loading || exhausted) return;
    setLoading(true);
    try {
      const page = items(
        await api.get<List<Event>>(
          `/api/v1/sessions/${sessionId}/events?before=${oldest.sequence}&limit=${EARLIER_PAGE}`,
        ),
      );
      if (page.length < EARLIER_PAGE) setExhausted(true);
      queries.setQueryData<Snapshot>(keys.snapshot(sessionId), (current) => {
        if (!current) return current;
        const known = new Set(current.events.map((event) => event.sequence));
        const earlier = page.filter((event) => !known.has(event.sequence));
        return { ...current, events: [...earlier, ...current.events] };
      });
    } finally {
      setLoading(false);
    }
  }, [queries, sessionId, loading, exhausted]);

  return { more, loading, load };
}

interface StartSession {
  projectId: string;
  backendInstanceId: string;
  workingDirectoryId: string | null;
  model?: string;
  effort?: string;
  title?: string;
  message: string;
  nativeSessionId?: string | null;
  artifactIds?: string[];
}

export function useStartSession() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (input: StartSession) =>
      api.post<{ session: Session; run: unknown; job: Job }>(
        '/api/v1/sessions/start',
        input,
        idempotencyKey(),
      ),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: ['sessions'] });
      void queries.invalidateQueries({ queryKey: keys.audit() });
    },
  });
}

/** How a message reaches a Session already working (spec section 3.5). */
export type Delivery = 'QUEUE' | 'NEXT' | 'NOW';

export function usePostMessage(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ message, delivery = 'QUEUE', artifactIds }: { message: string; delivery?: Delivery; artifactIds?: string[] }) =>
      api.post<Job>(
        `/api/v1/sessions/${sessionId}/messages`,
        { message, delivery, artifactIds },
        delivery === 'QUEUE' ? idempotencyKey() : undefined,
      ),
    onSuccess: (job, { delivery }) => {
      // The response already names the accepted Job. Show it immediately,
      // leaving a Job the stream knows alone: it may already have finished.
      queries.setQueryData<Snapshot>(keys.snapshot(sessionId), (snapshot) => {
        if (!snapshot || snapshot.jobs.some((known) => known.id === job.id)) return snapshot;
        return { ...snapshot, jobs: [...snapshot.jobs, job] };
      });
      // An interruption drops what the interrupted turn was waiting on, which
      // Core resolves without an event of its own.
      if (delivery === 'NOW') {
        if (job.status === 'RUNNING') dropInterruptedAttention(queries, sessionId, job.id, job.updatedAt);
        void queries.invalidateQueries({ queryKey: keys.attention() });
      }
      // HTTP acceptance must be visible even while the event stream recovers.
      void queries.invalidateQueries({ queryKey: keys.snapshot(sessionId) });
      void queries.invalidateQueries({ queryKey: ['sessions'] });
    },
  });
}

/**
 * Renaming a Session.
 *
 * The title is how a Session is found again in a list of fifty, and the one the
 * agent wrote is a guess made from the first message.
 */
export function useSessionModel(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (settings: { model: string; effort: string }) => api.patch<Session>(`/api/v1/sessions/${sessionId}`, settings),
    onSuccess: async (session) => {
      queries.setQueryData<Snapshot>(keys.snapshot(sessionId), (snapshot) => snapshot && (
        Date.parse(snapshot.session.updatedAt) > Date.parse(session.updatedAt) ? snapshot : { ...snapshot, session }
      ));
      void queries.invalidateQueries({ queryKey: ['sessions'] });
      await queries.invalidateQueries({ queryKey: keys.snapshot(sessionId) });
    },
  });
}

export function useRenameSession(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (title: string) => api.patch<Session>(`/api/v1/sessions/${sessionId}`, { title }),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: keys.snapshot(sessionId) });
      void queries.invalidateQueries({ queryKey: ['sessions'] });
    },
  });
}

/** The Sessions pinned from every Project, in the order they were pinned. */
export function usePinnedSessions() {
  return useQuery({
    queryKey: keys.pinned(),
    queryFn: () => api.get<List<Session>>('/api/v1/me/pinned-sessions').then(items),
  });
}

/**
 * Pinning or unpinning a Session. The list moves at once: a pin is a shortcut,
 * and one that appears a round trip later reads as a click that missed.
 */

/**
 * Puts a Session out of the way until a time or until something changes, or
 * brings it back. The lists follow from the session.snoozed event on every
 * client; this one re-reads them at once.
 */
export function useSnoozeSession() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, until, untilChange }: { sessionId: string; until?: Date; untilChange?: boolean }) =>
      until || untilChange
        ? api.put<Session>(`/api/v1/sessions/${sessionId}/snooze`, until ? { until: until.toISOString() } : { untilChange: true })
        : api.delete<Session>(`/api/v1/sessions/${sessionId}/snooze`),
    onSettled: (_data, _error, { sessionId }) => {
      void queries.invalidateQueries({ queryKey: ['sessions'] });
      void queries.invalidateQueries({ queryKey: keys.snapshot(sessionId) });
    },
  });
}

/**
 * Re-files a Session under another Project. The answer says which tasks and
 * decisions stayed behind, linked to one that did not move; the lists follow
 * from the session.project_moved event, and this one re-reads them at once.
 */
export function useMoveSessionToProject() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, projectId }: { sessionId: string; projectId: string }) =>
      api.post<{ session: Session; knowledge: SessionMoveKnowledge }>(`/api/v1/sessions/${sessionId}/move`, { projectId }),
    onSettled: (_data, _error, { sessionId }) => {
      for (const queryKey of [['sessions'], ['projects'], ['tasks'], ['decisions'], ['artifacts'], ['directories'], keys.attention()]) {
        void queries.invalidateQueries({ queryKey });
      }
      void queries.invalidateQueries({ queryKey: keys.snapshot(sessionId) });
      void queries.invalidateQueries({ queryKey: keys.repository(sessionId) });
    },
  });
}

export function usePinSession() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ session, pinned }: { session: Session; pinned: boolean }) =>
      api.patch<Session>(`/api/v1/sessions/${session.id}`, { pinned }),
    onMutate: async ({ session, pinned }) => {
      await queries.cancelQueries({ queryKey: keys.pinned() });
      const before = queries.getQueryData<Session[]>(keys.pinned());
      queries.setQueryData<Session[]>(keys.pinned(), (current = []) =>
        pinned
          ? current.some((entry) => entry.id === session.id)
            ? current
            : [...current, { ...session, pinnedAt: new Date().toISOString() }]
          : current.filter((entry) => entry.id !== session.id),
      );
      return { before };
    },
    onError: (_error, _variables, context) => queries.setQueryData(keys.pinned(), context?.before),
    onSettled: (_data, _error, { session }) => {
      void queries.invalidateQueries({ queryKey: ['sessions'] });
      void queries.invalidateQueries({ queryKey: keys.snapshot(session.id) });
    },
  });
}

/**
 * Marking a Session read up to the last event the person was shown.
 *
 * The snapshot moves at once, so the same events are not sent again while the
 * call is on its way. The lists follow the session.read event Core sends every
 * client. A failed call is not retried: the next snapshot brings back the mark
 * Core holds, and the Session is marked again while it is still on screen.
 */
export function useMarkSessionRead(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (sequence: number) => api.post(`/api/v1/sessions/${sessionId}/read`, { sequence }),
    onMutate: (sequence) => {
      queries.setQueryData<Snapshot>(keys.snapshot(sessionId), (current) =>
        current && {
          ...current,
          session: { ...current.session, readSequence: Math.max(current.session.readSequence, sequence) },
        },
      );
    },
  });
}

/**
 * Deleting a Session.
 *
 * Core refuses while a Job is still running, so the error is worth showing
 * rather than swallowing: it names what has to be stopped first.
 */
export function useDeleteSession() {
  const queries = useQueryClient();
  return useMutation({
    // Its files stay with the project unless asked to go with it.
    mutationFn: ({ sessionId, artifacts = 'keep' }: { sessionId: string; artifacts?: 'keep' | 'delete' }) => {
      const query = artifacts === 'delete' ? '?artifacts=delete' : '';
      return api.delete(`/api/v1/sessions/${sessionId}${query}`);
    },
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: ['sessions'] });
      void queries.invalidateQueries({ queryKey: ['artifacts'] });
      void queries.invalidateQueries({ queryKey: keys.audit() });
    },
  });
}

export function useHandoffPreview(sessionId: string, backendInstanceId: string) {
  return useQuery({
    queryKey: [...keys.snapshot(sessionId), 'handoff', backendInstanceId],
    queryFn: () => api.get<HandoffPreview>(`/api/v1/sessions/${sessionId}/handoff?backendInstanceId=${encodeURIComponent(backendInstanceId)}`),
    enabled: Boolean(backendInstanceId),
    refetchInterval: 5000,
  });
}

export function useMoveSession(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (input: { backendInstanceId: string; expectedRunId: string }) =>
      api.patch<Handoff>(`/api/v1/sessions/${sessionId}`, input),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.snapshot(sessionId) }),
    onError: () => queries.invalidateQueries({ queryKey: keys.snapshot(sessionId) }),
  });
}

export function useCancelJob(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (jobId: string) =>
      api.post<Job>(`/api/v1/jobs/${jobId}/cancel`, { reason: 'cancelled from the web client' }),
    // CANCELLING has no event of its own, so the snapshot and the sidebar are
    // re-read to show it.
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: ['sessions'] });
      return queries.invalidateQueries({ queryKey: keys.snapshot(sessionId) });
    },
  });
}

/**
 * Takes back a message that has not started, to rewrite it. One that started
 * in the meantime keeps running: Core answers a conflict rather than stop it.
 */
export function useWithdrawJob(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (jobId: string) =>
      api.post<Job>(`/api/v1/jobs/${jobId}/cancel`, { reason: 'taken back to be rewritten', ifQueued: true }),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: ['sessions'] });
      return queries.invalidateQueries({ queryKey: keys.snapshot(sessionId) });
    },
  });
}

// ----------------------------------------------------------------- attention

export function useAttention() {
  return useQuery({
    queryKey: keys.attention(),
    queryFn: () => api.get<{ validations: unknown; userInputs: unknown }>('/api/v1/me/attention'),
    select: (data) => ({
      validations: (data.validations ?? []) as NonNullable<Snapshot['attention']['validations']>,
      userInputs: (data.userInputs ?? []) as NonNullable<Snapshot['attention']['userInputs']>,
    }),
  });
}

export function useResolveValidation() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ id, approved, note }: { id: string; approved: boolean; note?: string }) =>
      api.post<ValidationRequest>(`/api/v1/validations/${id}/resolve`, {
        approved,
        note: note ?? '',
      }),
    onSuccess: (resolved) => {
      void queries.invalidateQueries({ queryKey: keys.attention() });
      // The stream normally does this first. Doing it here too is what makes
      // the card go when this client's own stream is down.
      dropResolvedAttention(queries, resolved.scope.sessionId, { validationId: resolved.id });
    },
  });
}

export function useResolveUserInput() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ id, value }: { id: string; value: string }) =>
      api.post<UserInputRequest>(`/api/v1/user-input/${id}/resolve`, { value }),
    onSuccess: (resolved) => {
      void queries.invalidateQueries({ queryKey: keys.attention() });
      dropResolvedAttention(queries, resolved.scope.sessionId, { userInputId: resolved.id });
    },
  });
}

// -------------------------------------------------------------------- policy

export function usePolicy(sessionId: string | undefined) {
  return useQuery({
    queryKey: keys.policy(sessionId ?? ''),
    queryFn: () => api.get<SessionPolicy>(`/api/v1/sessions/${sessionId}/policy`),
    enabled: Boolean(sessionId),
  });
}

/**
 * Sets a Session policy, or hands the Session back to its Project.
 *
 * Null is how it goes back: an empty body is what Core reads as "follow the
 * Project", and it is a different act from setting a policy that happens to
 * match the Project's today.
 */
export function useSetPolicy(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (policy: ExecutionPolicy | null) =>
      api.put<ExecutionPolicy>(`/api/v1/sessions/${sessionId}/policy`, policy ?? {}),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: keys.policy(sessionId) });
      void queries.invalidateQueries({ queryKey: keys.audit() });
      // Its supervision is the Session layer of what the reviewer reads.
      void queries.invalidateQueries({ queryKey: ['instructions', 'preview'] });
    },
  });
}

export function useProjectPolicy(projectId: string | undefined) {
  return useQuery({
    queryKey: keys.projectPolicy(projectId ?? ''),
    queryFn: () => api.get<ExecutionPolicy>(`/api/v1/projects/${projectId}/policy`),
    enabled: Boolean(projectId),
  });
}

export function useSetProjectPolicy(projectId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (policy: ExecutionPolicy | null) =>
      api.put<ExecutionPolicy>(`/api/v1/projects/${projectId}/policy`, policy ?? {}),
    onSuccess: (policy) => {
      queries.setQueryData(keys.projectPolicy(projectId), policy);
      void queries.invalidateQueries({ queryKey: ['policy-origin'] });
      // Every Session that never overrode it now reads differently.
      void queries.invalidateQueries({ queryKey: ['policy'] });
      void queries.invalidateQueries({ queryKey: keys.audit() });
    },
  });
}

export function useProjectPolicyOrigin(projectId: string) {
  return useQuery({
    queryKey: ['policy-origin', projectId],
    queryFn: () => api.get<PolicyView>(`/api/v1/projects/${projectId}/policy/origin`),
  });
}

export function useDefaultPolicy(backendId?: string) {
  return useQuery({
    queryKey: ['default-policy', backendId ?? 'instance'],
    queryFn: () => backendId
      ? api.get<PolicyView>(`/api/v1/backends/${backendId}/policy`)
      : api.get<PolicyView>('/api/v1/me/policy'),
  });
}

export function useSetDefaultPolicy(backendId?: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (policy: ExecutionPolicy | null) => backendId
      ? api.put<PolicyView>(`/api/v1/backends/${backendId}/policy`, policy ?? {})
      : api.put<PolicyView>('/api/v1/me/policy', policy ?? {}),
    onSuccess: () => {
      for (const key of ['default-policy', 'policy-origin', 'project-policy', 'policy', 'audit']) {
        void queries.invalidateQueries({ queryKey: [key] });
      }
    },
  });
}

// -------------------------------------------------------------- instructions

/** A level that holds its own agent and supervisor instructions. */
export type InstructionsScope =
  | { kind: 'instance' }
  | { kind: 'project'; projectId: string }
  | { kind: 'backend'; backendId: string };

function instructionsPath(scope: InstructionsScope) {
  if (scope.kind === 'project') return `/api/v1/projects/${scope.projectId}/instructions`;
  if (scope.kind === 'backend') return `/api/v1/backends/${scope.backendId}/instructions`;
  return '/api/v1/me/instructions';
}

function instructionsKey(scope: InstructionsScope) {
  const id = scope.kind === 'project' ? scope.projectId : scope.kind === 'backend' ? scope.backendId : 'me';
  return ['instructions', scope.kind, id] as const;
}

export function useInstructions(scope: InstructionsScope) {
  return useQuery({
    queryKey: instructionsKey(scope),
    queryFn: () => api.get<InstructionsView>(instructionsPath(scope)),
  });
}

/**
 * The texts of a level. The global and backend levels take the pair, so a
 * caller that edits one sends the other as it stands; a project may leave out
 * its agent text, which Core then keeps.
 */
export function useSetInstructions(scope: InstructionsScope) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (instructions: Instructions | ProjectInstructionsUpdate) => api.put<InstructionsView>(instructionsPath(scope), instructions),
    onSuccess: (view) => {
      queries.setQueryData(instructionsKey(scope), view);
      // The levels below read this one as inherited, the preview reads them
      // all, and the project agent text is the Project's own field.
      for (const key of ['instructions', 'project', 'audit']) {
        void queries.invalidateQueries({ queryKey: [key] });
      }
    },
  });
}

/**
 * What a Job of this Project on that backend would read, assembled by Core
 * exactly as for the Job. Under 'instructions', so saving any level refreshes it.
 */
export function useInstructionsPreview(projectId: string, backendId: string | undefined, sessionId?: string) {
  return useQuery({
    queryKey: ['instructions', 'preview', projectId, backendId ?? '', sessionId ?? ''],
    queryFn: () => {
      const query = new URLSearchParams({ backendId: backendId ?? '', ...(sessionId && { sessionId }) });
      return api.get<Instructions>(`/api/v1/projects/${projectId}/instructions/preview?${query}`);
    },
    enabled: Boolean(projectId && backendId),
  });
}

// ----------------------------------------------------------------- knowledge

export function useTasks(projectId: string | undefined, includeDone: boolean) {
  return useQuery({
    queryKey: keys.tasks(projectId ?? '', includeDone),
    queryFn: () =>
      api
        .get<List<Task>>(`/api/v1/projects/${projectId}/tasks?includeDone=${includeDone}`)
        .then(items),
    enabled: Boolean(projectId),
  });
}

/**
 * The Tasks that can be started now: TODO with every dependency done.
 *
 * Core derives this from the graph and never stores it, so asking is the only
 * way to know; computing it in the client would be a second opinion on the same
 * question.
 */
export function useReadyTasks(projectId: string | undefined) {
  return useQuery({
    queryKey: keys.readyTasks(projectId ?? ''),
    queryFn: () =>
      api.get<List<Task>>(`/api/v1/projects/${projectId}/tasks/ready`).then(items),
    enabled: Boolean(projectId),
  });
}

export function useCreateTask(projectId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (task: { title: string; description?: string; dependsOn?: string[] }) =>
      api.post<Task>(`/api/v1/projects/${projectId}/tasks`, { description: '', ...task }),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['tasks'] }),
  });
}

export function useUpdateTask() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ id, status }: { id: string; status: TaskStatus }) =>
      api.patch<Task>(`/api/v1/tasks/${id}`, { status }),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['tasks'] }),
  });
}

/**
 * Deleting a Task.
 *
 * An agent files tasks freely, so taking one back has to be as cheap as filing
 * it, or the list of what is left to do fills with work nobody meant to do.
 */
export function useDeleteTask() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (taskId: string) => api.delete(`/api/v1/tasks/${taskId}`),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['tasks'] }),
  });
}

/**
 * Making a Task wait on another, or stopping it.
 *
 * The graph decides what is ready, so an edge is a change to the whole list and
 * not only to the Task that was edited.
 */
export function useAddTaskDependency() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ id, dependsOn }: { id: string; dependsOn: string }) =>
      api.post<Task>(`/api/v1/tasks/${id}/dependencies`, { dependsOn }),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['tasks'] }),
  });
}

export function useRemoveTaskDependency() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ id, dependsOn }: { id: string; dependsOn: string }) =>
      api.delete<Task>(`/api/v1/tasks/${id}/dependencies/${dependsOn}`),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['tasks'] }),
  });
}

/**
 * Deleting a Decision.
 *
 * For one that should never have been recorded. Superseding is the move when a
 * decision was changed, and Core restores whatever this one had replaced.
 */
export function useDeleteDecision() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (decisionId: string) => api.delete(`/api/v1/decisions/${decisionId}`),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['decisions'] }),
  });
}

export function useDecisions(projectId: string | undefined) {
  return useQuery({
    queryKey: keys.decisions(projectId ?? ''),
    queryFn: () => api.get<List<Decision>>(projectId ? `/api/v1/projects/${projectId}/decisions` : '/api/v1/me/decisions').then(items),
    enabled: projectId !== undefined,
  });
}

export function useMakeDecisionGlobal() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<Decision>(`/api/v1/decisions/${id}/global`),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['decisions'] }),
  });
}

export function useCreateDecision(projectId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (input: { title: string; content: string; importance: string }) =>
      api.post<Decision>(projectId ? `/api/v1/projects/${projectId}/decisions` : '/api/v1/me/decisions', input),
    onSuccess: () => queries.invalidateQueries({ queryKey: ['decisions'] }),
  });
}

/**
 * Pinning a Decision to every Job, or unpinning it.
 *
 * Shown at once: the row moves between its groups as the mark is pressed, and
 * goes back if Core refuses.
 */
export function useSetDecisionImportance(projectId: string | undefined) {
  const queries = useQueryClient();
  const key = keys.decisions(projectId ?? '');
  return useMutation({
    mutationFn: ({ id, importance }: { id: string; importance: Decision['importance'] }) =>
      api.patch<Decision>(`/api/v1/decisions/${id}`, { importance }),
    onMutate: async ({ id, importance }) => {
      await queries.cancelQueries({ queryKey: key });
      const before = queries.getQueryData<Decision[]>(key);
      queries.setQueryData<Decision[]>(key, (list) =>
        list?.map((decision) => (decision.id === id ? { ...decision, importance } : decision)),
      );
      return { before };
    },
    onError: (_error, _input, context) => queries.setQueryData(key, context?.before),
    onSettled: () => queries.invalidateQueries({ queryKey: ['decisions'] }),
  });
}

export function useProjectSearch(projectId: string | undefined, query: string) {
  return useQuery({
    queryKey: ['search', projectId, query],
    queryFn: () =>
      api.get<{ tasks: Task[]; decisions: Decision[]; history: Event[] }>(
        `/api/v1/projects/${projectId}/search?q=${encodeURIComponent(query)}`,
      ),
    enabled: Boolean(projectId) && query.trim().length > 1,
  });
}

// ----------------------------------------------------------------- artifacts

/** The files made in one Session, for the person deciding what becomes of them. */
export function useSessionArtifacts(projectId: string | undefined, sessionId: string) {
  return useQuery({
    queryKey: [...keys.artifacts(projectId ?? ''), sessionId],
    queryFn: () =>
      api
        .get<List<Artifact>>(`/api/v1/projects/${projectId}/artifacts?sessionId=${sessionId}&limit=200`)
        .then(items),
    enabled: Boolean(projectId),
  });
}

export function useArtifacts(projectId: string | undefined) {
  return useQuery({
    queryKey: keys.artifacts(projectId ?? ''),
    queryFn: () => api.get<List<Artifact>>(`/api/v1/projects/${projectId}/artifacts`).then(items),
    enabled: Boolean(projectId),
  });
}

export function useUploadArtifact(projectId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (file: File) =>
      api.upload<Artifact>(`/api/v1/projects/${projectId}/artifacts`, file),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.artifacts(projectId) }),
  });
}

export function useDeleteArtifact(projectId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (artifactId: string) => api.delete(`/api/v1/artifacts/${artifactId}`),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.artifacts(projectId) }),
  });
}

// -------------------------------------------------------------------- skills

/** The Skills of a Project, or the global ones of the user without a Project. */
export function useSkills(projectId: string | undefined) {
  return useQuery({
    queryKey: keys.skills(projectId ?? ''),
    queryFn: () => api.get<List<Skill>>(projectId ? `/api/v1/projects/${projectId}/skills` : '/api/v1/me/skills').then(items),
    enabled: projectId !== undefined,
  });
}

/**
 * What an installed Skill holds, read from the bundle Core stored. Asked for
 * only when someone opens it; a bundle never changes, so it is not asked twice.
 */
export function useSkillFiles(skillId: string | undefined) {
  return useQuery({
    queryKey: ['skill-files', skillId],
    queryFn: () => api.get<List<SkillFile>>(`/api/v1/skills/${skillId}/files`).then(items),
    enabled: Boolean(skillId),
    staleTime: Infinity,
  });
}

/** Installs a Skill in a Project, or a global one without a Project. */
export function useInstallSkill(projectId: string) {
  const queries = useQueryClient();
  const path = projectId ? `/api/v1/projects/${projectId}/skills` : '/api/v1/me/skills';
  return useMutation({
    mutationFn: (input: { source: SkillSource; file?: File; name?: string }) =>
      input.file
        ? api.upload<Skill>(path, input.file, {
            name: input.name ?? '',
            path: input.source.path ?? '',
          })
        : api.post<Skill>(path, {
            name: input.name,
            source: input.source,
          }),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: keys.skills(projectId) });
      void queries.invalidateQueries({ queryKey: ['skill-files'] });
      void queries.invalidateQueries({ queryKey: keys.audit() });
    },
  });
}

export function useUninstallSkill() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (skillId: string) => api.delete(`/api/v1/skills/${skillId}`),
    onSuccess: () => {
      // A global Skill is listed in every Project's page too.
      void queries.invalidateQueries({ queryKey: ['skills'] });
      void queries.invalidateQueries({ queryKey: ['skill-files'] });
      void queries.invalidateQueries({ queryKey: keys.audit() });
    },
  });
}

/** Moves a Project Skill to the global ones: it leaves one list for the other. */
export function useMakeSkillGlobal() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (skillId: string) => api.post<Skill>(`/api/v1/skills/${skillId}/global`),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: ['skills'] });
      void queries.invalidateQueries({ queryKey: keys.audit() });
    },
  });
}

/** Turns a global Skill on or off in one Project. */
export function useSetSkillActivation(projectId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ skillId, enabled }: { skillId: string; enabled: boolean }) =>
      api.put(`/api/v1/projects/${projectId}/skills/${skillId}/activation`, { enabled }),
    onSuccess: () => {
      void queries.invalidateQueries({ queryKey: keys.skills('') });
      void queries.invalidateQueries({ queryKey: keys.audit() });
    },
  });
}

// --------------------------------------------------------------------- audit

/** The audit trail, of one Project or of every one. */
export function useAudit(projectId?: string) {
  return useQuery({
    queryKey: [...keys.audit(), projectId ?? ''],
    queryFn: () =>
      api
        .get<List<AuditEntry>>(
          `/api/v1/me/audit?limit=200${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ''}`,
        )
        .then(items),
  });
}

/** The client used by the stream, which writes to the same cache the hooks read. */
export type Cache = QueryClient;

// ------------------------------------------------------------------ schedules

export interface ScheduleInput {
  cron?: string;
  timezone?: string;
  message?: string;
  enabled?: boolean;
  quiet?: boolean;
}

export function useSchedules(sessionId: string) {
  return useQuery({
    queryKey: keys.schedules(sessionId),
    queryFn: () => api.get<List<Schedule>>(`/api/v1/sessions/${sessionId}/schedules`).then(items),
  });
}

export function useCreateSchedule(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (input: ScheduleInput) =>
      api.post<Schedule>(`/api/v1/sessions/${sessionId}/schedules`, input),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.schedules(sessionId) }),
  });
}

export function useUpdateSchedule(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: ScheduleInput & { id: string }) =>
      api.patch<Schedule>(`/api/v1/schedules/${id}`, input),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.schedules(sessionId) }),
  });
}

export function useDeleteSchedule(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/schedules/${id}`),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.schedules(sessionId) }),
  });
}

export function useRunSchedule(sessionId: string) {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<Job>(`/api/v1/schedules/${id}/run`),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.schedules(sessionId) }),
  });
}

// ---------------------------------------------------------------------- push

export function usePushConfig() {
  return useQuery({
    queryKey: keys.push(),
    queryFn: () => api.get<PushConfig>('/api/v1/me/push'),
  });
}

export function useSubscribePush() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (input: { endpoint: string; keys: { p256dh: string; auth: string }; label: string }) =>
      api.post<{ id: string }>('/api/v1/me/push/subscriptions', input),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.push() }),
  });
}

export function useUnsubscribePush() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/me/push/subscriptions/${id}`),
    onSuccess: () => queries.invalidateQueries({ queryKey: keys.push() }),
  });
}

export function useTestPush() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ browsers: number }>('/api/v1/me/push/test'),
    // Delivery is recorded on each subscription, a moment after.
    onSuccess: () => setTimeout(() => void queries.invalidateQueries({ queryKey: keys.push() }), 3000),
  });
}

/** A client instance with a live stream, as Core sees it. */
export interface ConnectedClient {
  id: string;
  name: string;
  channel: string;
  active: boolean;
  since: string;
}

export function useConnectedClients() {
  return useQuery({
    queryKey: ['clients'],
    queryFn: () => api.get<List<ConnectedClient>>('/api/v1/me/clients').then(items),
    // Presence changes without an event; a dialog left open follows it.
    refetchInterval: 15_000,
  });
}

// --------------------------------------------------------------- notifications

/** What agents told the person, unread first by level and recency. */
export function useNotifications() {
  return useQuery({
    queryKey: keys.notifications(),
    queryFn: () => api.get<List<Notification>>('/api/v1/me/notifications?unread=true').then(items),
    select: sortNotifications,
  });
}

/** Dismissing one, or joining its conversation. The stream confirms it everywhere. */
export function useMarkNotificationRead() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post(`/api/v1/notifications/${id}/read`),
    onMutate: (id) => {
      queries.setQueryData<Notification[]>(keys.notifications(), (current) => current?.filter((n) => n.id !== id));
    },
    onSettled: () => void queries.invalidateQueries({ queryKey: keys.notifications() }),
  });
}

export function useMarkAllNotificationsRead() {
  const queries = useQueryClient();
  return useMutation({
    mutationFn: () => api.post('/api/v1/notifications/read'),
    onMutate: () => queries.setQueryData<Notification[]>(keys.notifications(), []),
    onSettled: () => void queries.invalidateQueries({ queryKey: keys.notifications() }),
  });
}
