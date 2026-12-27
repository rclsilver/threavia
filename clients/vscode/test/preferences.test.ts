import { describe, expect, it, vi } from 'vitest';

import { PreferenceStore } from '../src/preferences';

describe('preference store', () => {
  it('starts from the defaults, follows the stream, and tells only real changes', async () => {
    const preferences = vi.fn().mockResolvedValue({ showSessionModel: true });
    const updatePreferences = vi.fn().mockResolvedValue({ showSessionModel: false });
    let effect: ((effect: { kind: string }) => void) | undefined;
    const store = new PreferenceStore({ preferences, updatePreferences }, { on: (_topic: string, listener: (effect: { kind: string }) => void) => { effect = listener; return { dispose() {} }; } } as never);
    const seen = vi.fn();
    store.onChange(seen);
    expect(store.current.showSessionModel).toBe(false);

    effect?.({ kind: 'preferences' });
    await vi.waitFor(() => expect(store.current.showSessionModel).toBe(true));
    await store.refresh();
    expect(seen).toHaveBeenCalledOnce();

    await store.update({ showSessionModel: false });
    expect(updatePreferences).toHaveBeenCalledWith({ showSessionModel: false });
    expect(seen).toHaveBeenCalledTimes(2);

    preferences.mockRejectedValueOnce(new Error('404'));
    await store.refresh();
    expect(store.current.showSessionModel).toBe(false);
  });
});
