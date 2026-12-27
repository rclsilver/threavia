import { describe, expect, it, vi } from 'vitest';

import { UpdateStore } from '../src/notifications/updates';

describe('update store', () => {
  it('reads the report, adds the extension, and follows backend changes', async () => {
    vi.useFakeTimers();
    const updates = vi.fn().mockResolvedValue({
      core: { version: '0.50.0', status: 'CURRENT' },
      backends: [{ backendInstanceId: 'b', name: 'laptop', version: '0.49.0', status: 'OUTDATED', target: '0.50.0' }],
    });
    let effect: ((effect: { kind: string }) => void) | undefined;
    const store = new UpdateStore({ updates }, { on: (_topic: string, listener: (effect: { kind: string }) => void) => { effect = listener; return { dispose() {} }; } } as never, '0.49.3');
    const seen = vi.fn();
    store.onChange(seen);
    await store.refresh();
    expect(store.current.map((notice) => notice.kind)).toEqual(['backend', 'extension']);
    expect(seen).toHaveBeenCalledOnce();

    effect?.({ kind: 'backends' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updates).toHaveBeenCalledTimes(2);

    updates.mockRejectedValueOnce(new Error('404'));
    await store.refresh();
    expect(store.current).toHaveLength(2);
    store.reset();
    expect(store.current).toEqual([]);
    store.dispose();
    vi.useRealTimers();
  });
});
