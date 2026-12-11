/**
 * When the agent is thinking, and for how long, from the liveness signals both
 * clients receive. A backend repeats the thinking signal every few seconds
 * while the model reasons, and sends another kind once the agent acts.
 */

/** The kind of signal that says the agent is reasoning before it acts. */
export const THINKING = 'thinking';

/** The latest liveness signal of a session, and when its thought began. */
export interface Signal {
  kind: string;
  /** When the client received it, in milliseconds. */
  at: number;
  /** When the thought under way began, on a thinking signal. */
  since?: number;
}

/**
 * The signal to keep once `next` arrives. A thinking signal that follows a
 * fresh one continues the same thought and keeps its start; any other one
 * starts a new thought, and another kind ends it.
 */
export function nextSignal(previous: Signal | undefined, next: { kind: string; at: number }, ttl: number): Signal {
  if (next.kind !== THINKING) return { kind: next.kind, at: next.at };
  const continues = previous?.kind === THINKING && previous.since !== undefined && next.at - previous.at < ttl;
  return { kind: next.kind, at: next.at, since: continues ? previous.since : next.at };
}

/** When the thought under way began, if the latest signal is a fresh thought. */
export function thinkingSince(signal: Signal | undefined, now: number, ttl: number): number | null {
  if (!signal || signal.kind !== THINKING || signal.since === undefined || now - signal.at >= ttl) return null;
  return signal.since;
}

/** How long a thought has lasted, in whole units: 45s, 2m 05s, 1h 02m. */
export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}
