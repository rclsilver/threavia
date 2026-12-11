import { describe, expect, it } from 'vitest';
import { elapsed, nextSignal, thinkingSince } from '../../shared/thinking';

// The web keeps a liveness signal fifteen seconds; the editor uses the same
// logic with its own lifetime.
const ttl = 15_000;

describe('a thought shown with how long it has lasted', () => {
  it('starts counting at the first thinking signal', () => {
    expect(nextSignal(undefined, { kind: 'thinking', at: 1000 }, ttl).since).toBe(1000);
  });

  it('keeps counting while thinking signals arrive before the previous one expires', () => {
    // Backends repeat the signal every five seconds: a long thought must not
    // restart its counter at each one.
    const first = nextSignal(undefined, { kind: 'thinking', at: 1000 }, ttl);
    expect(nextSignal(first, { kind: 'thinking', at: 6000 }, ttl).since).toBe(1000);
  });

  it('keeps counting a thought that lasts longer than a signal lives', () => {
    let signal = nextSignal(undefined, { kind: 'thinking', at: 0 }, ttl);
    for (const at of [5000, 10_000, 15_000, 20_000]) signal = nextSignal(signal, { kind: 'thinking', at }, ttl);
    expect(signal.since).toBe(0);
    expect(thinkingSince(signal, 25_000, ttl)).toBe(0);
  });

  it('counts a new thought from zero once the previous one has expired', () => {
    const stale = { kind: 'thinking', at: 6000, since: 1000 };
    expect(nextSignal(stale, { kind: 'thinking', at: 30_000 }, ttl).since).toBe(30_000);
  });

  it('counts a thought that follows an action from zero', () => {
    const working = { kind: 'agent.working', at: 5000 };
    expect(nextSignal(working, { kind: 'thinking', at: 6000 }, ttl).since).toBe(6000);
  });

  it('ends the thought when the agent acts', () => {
    const thinking = { kind: 'thinking', at: 6000, since: 1000 };
    expect(nextSignal(thinking, { kind: 'agent.working', at: 7000 }, ttl).since).toBeUndefined();
  });
});

describe('whether the agent is thinking now', () => {
  it('is when the latest signal is a fresh thought', () => {
    expect(thinkingSince({ kind: 'thinking', at: 1000, since: 1000 }, 10_000, ttl)).toBe(1000);
  });

  it('is not once that signal has expired, so a stalled backend does not look busy', () => {
    expect(thinkingSince({ kind: 'thinking', at: 1000, since: 1000 }, 16_001, ttl)).toBeNull();
  });

  it('is not when the agent is doing something else', () => {
    expect(thinkingSince({ kind: 'agent.working', at: 1000 }, 2000, ttl)).toBeNull();
    expect(thinkingSince(undefined, 2000, ttl)).toBeNull();
  });
});

describe('how long a thought has lasted', () => {
  it('reads in whole seconds, then minutes, then hours', () => {
    expect(elapsed(400)).toBe('0s');
    expect(elapsed(45_000)).toBe('45s');
    expect(elapsed(125_000)).toBe('2m 05s');
    expect(elapsed(3_720_000)).toBe('1h 02m');
  });
});
