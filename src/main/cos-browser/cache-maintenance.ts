import type { Session } from 'electron';

export interface CacheMaintenanceConfig {
  enabled: boolean;
  intervalDays: number;
  idleMinutes: number;
  lastClearedAt: number | null;
}

export interface CacheMaintenanceDeps {
  session: Pick<Session, 'clearCache' | 'clearCodeCaches'>;
  config(): CacheMaintenanceConfig;
  systemIdleSeconds(): number;
  appWorkIdle(): Promise<boolean>;
  persistLastCleared(at: number): Promise<void>;
  log(message: string): void;
  now?: () => number;
}

/** Clears only Chromium's HTTP and V8 code caches; never calls storage/cookie APIs. */
export function createCacheMaintenance(deps: CacheMaintenanceDeps) {
  let flight: Promise<boolean> | null = null;
  const now = deps.now ?? Date.now;

  async function tick(): Promise<boolean> {
    if (flight) return flight;
    const config = deps.config();
    if (!config.enabled) return false;
    const current = now();
    const interval = Math.max(1, config.intervalDays) * 86_400_000;
    if (config.lastClearedAt !== null && current - config.lastClearedAt < interval) return false;
    if (deps.systemIdleSeconds() < Math.max(5, config.idleMinutes) * 60) return false;
    flight = (async () => {
      try {
        if (!(await deps.appWorkIdle())) return false;
        // Recheck immediately before touching the partition; work may have started
        // while the app-wide idle snapshot was being collected.
        if (deps.systemIdleSeconds() < Math.max(5, config.idleMinutes) * 60 || !(await deps.appWorkIdle())) return false;
        await deps.session.clearCache();
        await deps.session.clearCodeCaches({});
        const at = now();
        await deps.persistLastCleared(at);
        deps.log(`cos browser: slot cache cleared (http+code) at=${new Date(at).toISOString()}`);
        return true;
      } catch {
        deps.log('cos browser: slot cache cleanup failed (http+code); persistent browser data was not targeted');
        return false;
      }
    })();
    try { return await flight; } finally { flight = null; }
  }

  return { tick };
}
