import { updateNotices, type UpdateNotice, type UpdatesReport } from '../../../shared/updates';
import type { CoreClient } from '../api/client';
import type { EventBus } from '../api/events';

/** Releases come out rarely, and Core asks GitHub on its own schedule. */
const REFRESH_EVERY = 30 * 60_000;

/**
 * What should be updated on one Core: Core itself, the person's backends, and
 * this extension when it is older than Core. Re-read when a backend changes,
 * since one that reconnects may run another version, and every half hour.
 */
export class UpdateStore {
  private report: UpdatesReport | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private interval: ReturnType<typeof setInterval> | undefined;
  private readonly listeners = new Set<(notices: readonly UpdateNotice[]) => void>();

  constructor(
    private readonly client: Pick<CoreClient, 'updates'>,
    bus: Pick<EventBus, 'on'>,
    private readonly extensionVersion: string,
  ) {
    bus.on('effect', (effect) => {
      if (effect.kind === 'backends') this.schedule();
    });
  }

  get current(): readonly UpdateNotice[] {
    return updateNotices(this.report, { extension: this.extensionVersion });
  }

  /** The raw report, for a backend's row. */
  get raw(): UpdatesReport | undefined {
    return this.report;
  }

  onChange(listener: (notices: readonly UpdateNotice[]) => void): { dispose: () => void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Starts reading: now, then every half hour until reset. */
  start() {
    void this.refresh();
    clearInterval(this.interval);
    this.interval = setInterval(() => void this.refresh(), REFRESH_EVERY);
  }

  schedule(delay = 1_000) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), delay);
  }

  async refresh(): Promise<void> {
    try {
      this.set(await this.client.updates());
    } catch {
      // Kept as it was: an older Core has no such route, and a failed read
      // is asked again on the next change.
    }
  }

  reset() {
    clearTimeout(this.timer);
    clearInterval(this.interval);
    this.set(undefined);
  }

  private set(report: UpdatesReport | undefined) {
    this.report = report;
    const notices = this.current;
    for (const listener of this.listeners) listener(notices);
  }

  dispose() {
    clearTimeout(this.timer);
    clearInterval(this.interval);
    this.listeners.clear();
  }
}
