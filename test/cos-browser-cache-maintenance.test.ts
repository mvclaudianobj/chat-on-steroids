import { describe, expect, it, vi } from 'vitest';
import { createCacheMaintenance } from '../src/main/cos-browser/cache-maintenance.js';

function fixture() {
  const clearCache = vi.fn(async () => undefined);
  const clearCodeCaches = vi.fn(async (_options: object) => undefined);
  let config = { enabled: true, intervalDays: 1, idleMinutes: 10, lastClearedAt: null as number | null };
  const persistLastCleared = vi.fn(async (at: number) => { config = { ...config, lastClearedAt: at }; });
  const log = vi.fn();
  let idleSeconds = 900;
  let workIdle = true;
  let now = 1_800_000_000_000;
  const maintenance = createCacheMaintenance({
    session: { clearCache, clearCodeCaches } as never,
    config: () => config,
    systemIdleSeconds: () => idleSeconds,
    appWorkIdle: async () => workIdle,
    persistLastCleared,
    log,
    now: () => now
  });
  return {
    maintenance, clearCache, clearCodeCaches, persistLastCleared, log,
    setIdle: (value: number) => { idleSeconds = value; },
    setWorkIdle: (value: boolean) => { workIdle = value; },
    setNow: (value: number) => { now = value; },
    setConfig: (value: Partial<typeof config>) => { config = { ...config, ...value }; }
  };
}

describe('built-in browser cache maintenance', () => {
  it('clears only HTTP and V8 code caches once daily after OS and app are idle', async () => {
    const f = fixture();
    expect(await f.maintenance.tick()).toBe(true);
    expect(f.clearCache).toHaveBeenCalledOnce();
    expect(f.clearCodeCaches).toHaveBeenCalledWith({});
    expect(f.persistLastCleared).toHaveBeenCalledWith(1_800_000_000_000);
    expect(f.log).toHaveBeenCalledWith(expect.stringContaining('http+code'));
    f.setNow(1_800_000_000_000 + 86_399_999);
    expect(await f.maintenance.tick()).toBe(false);
    expect(f.clearCache).toHaveBeenCalledOnce();
  });

  it('does nothing while the OS or app is busy, disabled, or before the configured interval', async () => {
    const f = fixture();
    f.setIdle(599);
    expect(await f.maintenance.tick()).toBe(false);
    f.setIdle(900);
    f.setWorkIdle(false);
    expect(await f.maintenance.tick()).toBe(false);
    f.setWorkIdle(true);
    f.setConfig({ enabled: false });
    expect(await f.maintenance.tick()).toBe(false);
    f.setConfig({ enabled: true, lastClearedAt: 1_800_000_000_000 });
    f.setNow(1_800_000_000_000 + 86_399_999);
    expect(await f.maintenance.tick()).toBe(false);
    expect(f.clearCache).not.toHaveBeenCalled();
  });

  it('rechecks app activity immediately before clearing and does not persist a failed cleanup', async () => {
    const f = fixture();
    f.setWorkIdle(true);
    let checks = 0;
    const maintenance = createCacheMaintenance({
      session: { clearCache: f.clearCache, clearCodeCaches: f.clearCodeCaches } as never,
      config: () => ({ enabled: true, intervalDays: 1, idleMinutes: 10, lastClearedAt: null }),
      systemIdleSeconds: () => 900,
      appWorkIdle: async () => ++checks === 1,
      persistLastCleared: f.persistLastCleared,
      log: f.log
    });
    expect(await maintenance.tick()).toBe(false);
    expect(f.clearCache).not.toHaveBeenCalled();
    expect(f.persistLastCleared).not.toHaveBeenCalled();
  });

  it('logs failures and leaves the schedule eligible for a later retry', async () => {
    const f = fixture();
    f.clearCodeCaches.mockRejectedValueOnce(new Error('cache failure'));
    expect(await f.maintenance.tick()).toBe(false);
    expect(f.persistLastCleared).not.toHaveBeenCalled();
    expect(f.log).toHaveBeenCalledWith(expect.stringContaining('cleanup failed'));
  });
});
