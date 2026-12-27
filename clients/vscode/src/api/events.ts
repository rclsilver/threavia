import type { Activity } from './stream';
import { payloadOf, type Event } from './types';

/**
 * What an event changes, said as the things a view holds.
 *
 * The same reactions as the web client's stream (web/ui/src/api/stream.ts),
 * written as data so they can be tested without an editor: the stream turns
 * each event into effects, and the views subscribe to the effects they show.
 */
export type Effect =
  /** What waits for the user is stale: re-read /me/attention. */
  | { kind: 'attention' }
  /** What agents told the person is stale: re-read /me/notifications. */
  | { kind: 'notifications' }
  /** Session lists, pinned ones included, are stale. */
  | { kind: 'sessions' }
  /** The snapshot of one Session is stale (title, runs, attention). */
  | { kind: 'snapshot'; sessionId: string }
  /** The git state of one Session may have moved. */
  | { kind: 'repository'; sessionId: string }
  /** A request was answered, here or anywhere else. */
  | { kind: 'resolved'; sessionId?: string; validationId?: string; userInputId?: string }
  /** An interrupted turn no longer needs its earlier requests answered. */
  | { kind: 'attentionCleared'; jobId: string; before: string }
  /** Work ended, recently enough to be news. */
  | { kind: 'jobEnded'; sessionId: string; failed: boolean; text: string }
  /** A Project's Tasks changed; without a Project, any list may be stale. */
  | { kind: 'tasks'; projectId?: string }
  /** A Project's Decisions changed; without a Project, any list may be stale. */
  | { kind: 'decisions'; projectId?: string }
  | { kind: 'artifacts'; projectId?: string }
  | { kind: 'skills'; projectId?: string; skillId?: string }
  | { kind: 'backends' }
  | { kind: 'directories' }
  | { kind: 'projects' }
  /** The instructions read at `path`, a level's `/instructions` path, changed elsewhere. */
  | { kind: 'instructions'; path: string }
  | { kind: 'mcp' }
  /** The account's preferences changed on another client. */
  | { kind: 'preferences' };

/** How old an ended Job can be and still be told: a replay is not news. */
export const JOB_ENDED_FRESH_FOR = 2 * 60_000;

export function effectsOf(event: Event, now: number = Date.now()): Effect[] {
  const sessionId = event.sessionId ?? '';
  switch (event.type) {
    case 'monitor.changed':
      return [{ kind: 'sessions' }];
    case 'mcp.changed':
      return [{ kind: 'mcp' }];
    case 'review.changed':
      return [...snapshot(sessionId)];
    case 'backend.status_changed':
      return [{ kind: 'backends' }, { kind: 'sessions' }, { kind: 'attention' }];
    case 'user.message':
      if (payloadOf(event, 'user.message')?.delivery !== 'NOW' || !event.jobId) return [];
      return [{ kind: 'attentionCleared', jobId: event.jobId, before: event.timestamp }, { kind: 'attention' }, { kind: 'sessions' }, ...snapshot(sessionId)];
    case 'artifact.created':
    case 'artifact.deleted':
    case 'artifact.updated':
      return [{ kind: 'artifacts', projectId: event.projectId }];
    case 'skill.installed':
    case 'skill.removed':
    case 'skill.changed': {
      const payload = payloadOf(event, 'skill.installed') ?? payloadOf(event, 'skill.removed') ?? payloadOf(event, 'skill.changed');
      return [{ kind: 'skills', projectId: event.projectId, skillId: payload?.skillId }];
    }
    case 'backend.registered':
    case 'backend.revoked':
    case 'backend.quotas_updated':
    case 'backend.models_updated':
    case 'backend.default_changed':
      return [{ kind: 'backends' }];
    case 'directory.changed':
      return [{ kind: 'directories' }];
    case 'preferences.changed':
      return [{ kind: 'preferences' }];
    case 'working_directory.changed':
      return [{ kind: 'directories' }, { kind: 'sessions' }, ...snapshot(sessionId), ...repository(sessionId)];
    case 'project.created':
    case 'project.archived':
    case 'project.restored':
      return [{ kind: 'projects' }];
    case 'instructions.updated': {
      const payload = payloadOf(event, 'instructions.updated');
      const path = payload?.level === 'backend' ? `/api/v1/backends/${payload.backendId ?? ''}/instructions` : '/api/v1/me/instructions';
      return [{ kind: 'instructions', path }];
    }
    case 'project.updated': {
      // A Project's instructions are its own fields, announced with the rest.
      const payload = payloadOf(event, 'project.updated');
      const instructions = payload?.changedFields?.some((field) => field === 'instructions' || field === 'supervisionInstructions');
      if (!payload || !instructions) return [{ kind: 'projects' }];
      return [{ kind: 'projects' }, { kind: 'instructions', path: `/api/v1/projects/${payload.projectId}/instructions` }];
    }
    case 'project.deleted':
      return [{ kind: 'projects' }, { kind: 'sessions' }, { kind: 'attention' }, { kind: 'notifications' }];
    // An agent raised one, or one was read on another device: the list is
    // current state, re-read like what waits.
    case 'notification.created':
    case 'notification.read':
      return [{ kind: 'notifications' }];
    // Pending attention is current state, not a count of unread events, so it
    // is re-read rather than built from the event: what makes an item worth a
    // notification is decided by Core, and this payload does not carry it.
    case 'validation.requested':
    case 'user_input.requested':
      return [{ kind: 'attention' }, { kind: 'sessions' }, ...snapshot(sessionId)];

    // A resolution names exactly what it resolved, so a notification or a row
    // showing it goes at once rather than after a round trip.
    case 'validation.resolved':
    case 'user_input.resolved':
      return [
        { kind: 'attention' },
        { kind: 'sessions' },
        ...snapshot(sessionId),
        {
          kind: 'resolved',
          sessionId: event.sessionId,
          validationId: payloadOf(event, 'validation.resolved')?.validationId,
          userInputId: payloadOf(event, 'user_input.resolved')?.requestId,
        },
      ];

    case 'session.deleted': {
      const id = sessionId || payloadOf(event, 'session.deleted')?.sessionId || '';
      return [{ kind: 'sessions' }, { kind: 'attention' }, { kind: 'notifications' }, ...snapshot(id)];
    }
    case 'session.created':
    case 'session.renamed':
    case 'session.archived':
    case 'session.restored':
    case 'session.pinned':
    case 'session.snoozed':
    case 'session.model_changed':
      return [{ kind: 'sessions' }, ...snapshot(sessionId)];

    // Re-filed under another Project: both Projects' lists change, with what
    // followed it, and its directory may have been detached.
    case 'session.project_moved':
      return [
        { kind: 'sessions' },
        { kind: 'projects' },
        { kind: 'attention' },
        { kind: 'notifications' },
        { kind: 'tasks' },
        { kind: 'decisions' },
        { kind: 'artifacts' },
        { kind: 'directories' },
        ...snapshot(sessionId),
        ...repository(sessionId),
      ];

    // Read on one client: the lists, Projects included, stop pointing at it.
    case 'session.read':
      return [{ kind: 'sessions' }];

    // A new Run means the Session moved to another backend, which also moves
    // where its repository is read.
    case 'run.created':
    case 'run.resume_unavailable':
    case 'run.resume_available':
    case 'run.resume_failed':
      return [...snapshot(sessionId), ...repository(sessionId)];

    // The sidebar says which Session is working from the list, so the list
    // follows each Job as it moves.
    case 'job.created':
    case 'job.started':
      return [{ kind: 'sessions' }];

    case 'job.cancelled':
      // An interrupted turn drops what it was waiting on without an event of
      // its own, and work that stopped may have left files behind.
      return [...clearedAttention(event), { kind: 'sessions' }, { kind: 'attention' }, ...repository(sessionId)];

    case 'job.waiting_backend':
      return [...clearedAttention(event), { kind: 'sessions' }, { kind: 'backends' }, { kind: 'attention' }, ...snapshot(sessionId), ...repository(sessionId)];

    case 'job.completed':
    case 'job.failed': {
      const effects: Effect[] = [...clearedAttention(event), { kind: 'sessions' }, { kind: 'attention' }, ...repository(sessionId)];
      // Told as it happens, not as it is replayed: a reconnection resends what
      // was missed, and work that ended an hour ago is not news.
      // A quiet schedule's run that found nothing to report is not news at all,
      // and a delegated Session's end is its manager's to report.
      const delegated = payloadOf(event, 'job.completed')?.delegated || payloadOf(event, 'job.failed')?.delegated;
      if (sessionId && now - Date.parse(event.timestamp) < JOB_ENDED_FRESH_FOR && !payloadOf(event, 'job.completed')?.dismissed && !delegated) {
        const completed = payloadOf(event, 'job.completed');
        const failed = payloadOf(event, 'job.failed');
        effects.push({
          kind: 'jobEnded',
          sessionId,
          failed: Boolean(failed),
          text: completed?.summary ?? failed?.error ?? '',
        });
      }
      return effects;
    }

    // An agent writes project memory through the Core Tools, so these arrive
    // without anyone in the editor having asked. A dependency added or removed
    // is a task.updated too, and it can make other Tasks ready.
    case 'task.created':
    case 'task.updated':
    case 'task.deleted':
      return [{ kind: 'tasks', projectId: event.projectId }];

    case 'decision.created':
    case 'decision.superseded':
    case 'decision.updated':
    case 'decision.deleted':
      return [{ kind: 'decisions', projectId: event.projectId }];

    default:
      return [];
  }
}

function clearedAttention(event: Event): Effect[] {
  return event.jobId ? [{ kind: 'attentionCleared', jobId: event.jobId, before: event.timestamp }] : [];
}

function snapshot(sessionId: string): Effect[] {
  return sessionId ? [{ kind: 'snapshot', sessionId }] : [];
}

function repository(sessionId: string): Effect[] {
  return sessionId ? [{ kind: 'repository', sessionId }] : [];
}

type Topics = {
  /** Every persisted event, for a view that keeps its own copy of a timeline. */
  event: Event;
  effect: Effect;
  activity: Activity;
  connection: boolean;
};

/**
 * Where the stream's news is published, and where every view listens.
 *
 * A plain emitter rather than the editor's EventEmitter, so the logic around
 * it runs in the tests too.
 */
export class EventBus {
  // Keyed by topic; the methods below are what tie each set to its value type.
  private readonly listeners = new Map<keyof Topics, Set<(value: never) => void>>();

  on<K extends keyof Topics>(topic: K, listener: (value: Topics[K]) => void): { dispose: () => void } {
    let set = this.listeners.get(topic);
    if (!set) {
      set = new Set();
      this.listeners.set(topic, set);
    }
    const listeners = set;
    listeners.add(listener);
    return { dispose: () => void listeners.delete(listener) };
  }

  emit<K extends keyof Topics>(topic: K, value: Topics[K]) {
    const set = this.listeners.get(topic) as Set<(value: Topics[K]) => void> | undefined;
    for (const listener of set ?? []) {
      // One view failing must not keep the event from the others.
      try {
        listener(value);
      } catch (error) {
        console.error(`threavia: a ${topic} listener failed`, error);
      }
    }
  }

  /** Publishes an event and everything it changes. */
  publish(event: Event, now?: number) {
    this.emit('event', event);
    for (const effect of effectsOf(event, now)) this.emit('effect', effect);
  }
}
