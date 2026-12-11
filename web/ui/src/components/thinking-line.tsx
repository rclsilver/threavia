import { Brain } from 'lucide-react';
import { useEffect, useState } from 'react';

import { elapsed } from '../../../../clients/shared/thinking';

/**
 * Says the agent is thinking, and for how long, under the conversation.
 *
 * A thought can last minutes with nothing else reaching the timeline, which
 * looks like a stalled Job. The count goes on every second from the first
 * signal this client received. It is not a live region: a screen reader would
 * otherwise announce it every second.
 */
export function ThinkingLine({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="mx-auto w-full max-w-reading px-3 pt-2 sm:px-6">
      <div className="text-accent flex items-center gap-x-2 text-[0.8125rem] leading-5">
        <Brain className="size-3.5 shrink-0" aria-hidden />
        <span>Thinking… {elapsed(now - since)}</span>
      </div>
    </div>
  );
}
