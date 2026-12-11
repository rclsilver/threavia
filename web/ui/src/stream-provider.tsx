import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { EventStream } from '@/api/stream';
import { followPresence } from '@/lib/presence';
import { StreamContext } from '@/use-stream';
import { nextSignal, thinkingSince, type Signal } from '../../../clients/shared/thinking';

/** How long a liveness signal keeps saying the agent is working. */
const ACTIVITY_TTL = 15_000;

/**
 * Holds the one event stream the client has.
 *
 * One stream per user carries every Session, so this sits above the router: a
 * navigation must not drop the connection and replay history to get it back.
 */
export function StreamProvider({ children, demo = false }: { children: ReactNode; demo?: boolean }) {
  const queries = useQueryClient();
  // The demo plays Core events locally through the same cache updates.
  const [connected, setConnected] = useState(demo);
  const [activity, setActivity] = useState<Record<string, Signal>>({});
  const stream = useRef<EventStream | null>(null);

  stream.current ??= new EventStream(queries);

  useEffect(() => {
    const live = stream.current!;
    if (demo) {
      let cancelled = false;
      let stop = () => {};
      void import('./demo/server').then((server) => {
        if (!cancelled) {
          const stopBackend = server.demoBackendLifecycle((event) => live.deliver(event));
          const stopLifecycle = server.demoLifecycleEvents((event) => live.deliver(event));
          stop = () => { stopBackend(); stopLifecycle(); };
        }
      });
      return () => { cancelled = true; stop(); };
    }
    followPresence();
    // The first connection follows a load that just fetched everything, and
    // refetching it all again doubles every page. Only a connection regained
    // after a loss has anything to reconcile.
    let everConnected = false;
    let lost = false;
    const open = () => live.open((connected) => {
      setConnected(connected);
      if (!connected) {
        lost = everConnected;
        return;
      }
      everConnected = true;
      // Reconcile state that may have changed while this client was offline.
      if (lost) {
        lost = false;
        void queries.invalidateQueries({ type: 'active' });
      }
    }, (signal) => {
      setActivity((current) => ({ ...current, [signal.sessionId]: nextSignal(current[signal.sessionId], signal, ACTIVITY_TTL) }));
    });
    // Focus, visibility and network events arrive together, and a healthy
    // stream needs none of them: only a stale or dropped one is replaced.
    const wake = () => {
      if (document.visibilityState === 'visible' && live.stale) open();
    };
    open();
    // Mobile browsers can suspend both fetch and its timeout in the background.
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    window.addEventListener('online', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
      window.removeEventListener('online', wake);
      live.close();
    };
  }, [demo, queries]);

  // A signal is liveness, so it expires rather than lingering as a stale claim
  // that something is still running.
  useEffect(() => {
    const timer = setInterval(() => {
      setActivity((current) => {
        const fresh = Object.fromEntries(
          Object.entries(current).filter(([, signal]) => Date.now() - signal.at < ACTIVITY_TTL),
        );
        return Object.keys(fresh).length === Object.keys(current).length ? current : fresh;
      });
    }, 5_000);
    return () => clearInterval(timer);
  }, []);

  const lastSeen = useCallback(
    (sessionId: string) => {
      const signal = activity[sessionId];
      if (!signal || Date.now() - signal.at >= ACTIVITY_TTL) return null;
      return signal.kind;
    },
    [activity],
  );

  const thinking = useCallback(
    (sessionId: string) => thinkingSince(activity[sessionId], Date.now(), ACTIVITY_TTL),
    [activity],
  );

  return (
    <StreamContext
      value={{
        connected,
        activity: lastSeen,
        thinkingSince: thinking,
      }}
    >
      {children}
    </StreamContext>
  );
}
