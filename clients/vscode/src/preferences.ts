import type { CoreClient } from './api/client';
import type { EventBus } from './api/events';
import type { Preferences } from './api/types';

/**
 * How Threavia looks to the person on one Core. They are the account's, set
 * from any client: read when signed in, and again when the stream says they
 * changed. Until then, and on an older Core, every preference has its default.
 */
export class PreferenceStore {
  private value: Preferences = { showSessionModel: false };
  private readonly listeners = new Set<(preferences: Preferences) => void>();

  constructor(
    private readonly client: Pick<CoreClient, 'preferences' | 'updatePreferences'>,
    bus: Pick<EventBus, 'on'>,
  ) {
    bus.on('effect', (effect) => {
      if (effect.kind === 'preferences') void this.refresh();
    });
  }

  get current(): Preferences {
    return this.value;
  }

  onChange(listener: (preferences: Preferences) => void): { dispose: () => void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  async refresh(): Promise<void> {
    try {
      this.set(await this.client.preferences());
    } catch {
      // Kept as it was: an older Core has no preferences to read.
    }
  }

  async update(patch: Partial<Preferences>): Promise<Preferences> {
    const updated = await this.client.updatePreferences(patch);
    this.set(updated);
    return updated;
  }

  reset() {
    this.set({ showSessionModel: false });
  }

  private set(preferences: Preferences) {
    const changed = preferences.showSessionModel !== this.value.showSessionModel;
    this.value = { ...preferences };
    if (changed) for (const listener of this.listeners) listener(this.value);
  }

  dispose() {
    this.listeners.clear();
  }
}
