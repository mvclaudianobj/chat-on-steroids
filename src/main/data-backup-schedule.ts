/**
 * When the daily backup runs. Pure clock arithmetic plus a small scheduler that takes its clock
 * and timers from the caller, so tests drive it with a simulated clock.
 *
 * The time is local wall-clock HH:MM. A backup missed because the app was closed (or the computer
 * asleep) at that time runs once, as soon as the app is up and sees that the latest backup is older
 * than the most recent scheduled moment.
 */
export const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseTime(time: string): { hours: number; minutes: number } | null {
  const match = TIME_PATTERN.exec(time);
  return match ? { hours: Number(match[1]), minutes: Number(match[2]) } : null;
}

function at(day: Date, hours: number, minutes: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes, 0, 0);
}

/** The latest scheduled moment that is not after `now`. */
export function lastScheduledAt(now: Date, time: string): Date {
  const parsed = parseTime(time) ?? { hours: 2, minutes: 0 };
  const today = at(now, parsed.hours, parsed.minutes);
  if (today.getTime() <= now.getTime()) return today;
  return at(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12), parsed.hours, parsed.minutes);
}

/** The first scheduled moment after `now`. */
export function nextScheduledAt(now: Date, time: string): Date {
  const parsed = parseTime(time) ?? { hours: 2, minutes: 0 };
  const today = at(now, parsed.hours, parsed.minutes);
  if (today.getTime() > now.getTime()) return today;
  return at(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12), parsed.hours, parsed.minutes);
}

/** True when the latest backup (if any) is older than the most recent scheduled moment. */
export function backupDue(now: Date, time: string, lastBackupAt: Date | null): boolean {
  return !lastBackupAt || lastBackupAt.getTime() < lastScheduledAt(now, time).getTime();
}

export interface SchedulerSettings { enabled: boolean; time: string }
export interface SchedulerDeps {
  now: () => Date;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  settings: () => SchedulerSettings;
  /** When the latest automatic or manual backup was made; null when there is none. */
  lastBackupAt: () => Promise<Date | null>;
  run: () => Promise<void>;
  onError?: (error: unknown) => void;
}

const TICK_MS = 5 * 60 * 1000;
const MIN_TICK_MS = 1000;
/** After a failed run nothing retries for this long, so a full disk is not hammered. */
export const RETRY_AFTER_FAILURE_MS = 30 * 60 * 1000;

export class BackupScheduler {
  private timer: unknown = null;
  private running = false;
  private stopped = true;
  private retryNotBefore = 0;
  private last: Date | null | undefined;

  constructor(private readonly deps: SchedulerDeps) {}

  /** Starts ticking and checks for a missed backup straight away. */
  start(): void {
    this.stopped = false;
    this.last = undefined;
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  /** The settings changed: look again now (enabling counts as a start, so a missing first backup is taken). */
  reconfigure(): void {
    if (this.stopped) return;
    this.last = undefined;
    void this.tick();
  }

  private arm(): void {
    if (this.stopped) return;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    const settings = this.deps.settings();
    const now = this.deps.now();
    const wait = settings.enabled ? Math.min(TICK_MS, Math.max(MIN_TICK_MS, nextScheduledAt(now, settings.time).getTime() - now.getTime())) : TICK_MS;
    this.timer = this.deps.setTimer(() => { this.timer = null; void this.tick(); }, wait);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.running) return;
    this.running = true;
    try {
      const settings = this.deps.settings();
      if (!settings.enabled) return;
      const now = this.deps.now();
      if (this.last === undefined) this.last = await this.deps.lastBackupAt();
      if (!backupDue(now, settings.time, this.last) || now.getTime() < this.retryNotBefore) return;
      try {
        await this.deps.run();
        this.last = now;
      } catch (error) {
        this.retryNotBefore = now.getTime() + RETRY_AFTER_FAILURE_MS;
        this.deps.onError?.(error);
      }
    } catch (error) {
      this.deps.onError?.(error);
    } finally {
      this.running = false;
      this.arm();
    }
  }
}
