import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupScheduler, RETRY_AFTER_FAILURE_MS, backupDue, lastScheduledAt, nextScheduledAt, parseTime } from '../src/main/data-backup-schedule.js';
import { DataBackupService } from '../src/main/data-backup-service.js';
import { loadDataBackupSettings, saveDataBackupSettings } from '../src/main/data-backup-settings.js';
import { listBackups } from '../src/main/data-backup.js';

const d = (day: number, h: number, m = 0, s = 0) => new Date(2026, 10, day, h, m, s);
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

describe('clock arithmetic', () => {
  it('finds the last and next scheduled moments around the schedule', () => {
    expect(lastScheduledAt(d(10, 10), '02:00')).toEqual(d(10, 2));
    expect(lastScheduledAt(d(10, 1, 59), '02:00')).toEqual(d(9, 2));
    expect(nextScheduledAt(d(10, 1, 59), '02:00')).toEqual(d(10, 2));
    expect(nextScheduledAt(d(10, 2), '02:00')).toEqual(d(11, 2));
    expect(nextScheduledAt(d(30, 23, 30), '00:15')).toEqual(new Date(2026, 11, 1, 0, 15));
  });
  it('is due when there is no backup or the latest is older than the last scheduled moment', () => {
    expect(backupDue(d(10, 10), '02:00', null)).toBe(true);
    expect(backupDue(d(10, 10), '02:00', d(9, 2, 0, 5))).toBe(true);
    expect(backupDue(d(10, 10), '02:00', d(10, 2, 0, 5))).toBe(false);
    expect(backupDue(d(10, 1), '02:00', d(9, 2, 0, 5))).toBe(false);
  });
  it('parses only HH:MM', () => {
    expect(parseTime('23:59')).toEqual({ hours: 23, minutes: 59 });
    for (const bad of ['24:00', '2:00', '12:60', 'x', '']) expect(parseTime(bad)).toBeNull();
  });
});

function harness(start: Date, options: { enabled?: boolean; last?: Date | null; fail?: boolean } = {}) {
  const state = { now: start, enabled: options.enabled ?? true, last: options.last ?? null, fail: options.fail ?? false, runs: [] as Date[], errors: 0 };
  const timers: Array<{ at: number; callback: () => void; id: number }> = [];
  let ids = 0;
  const scheduler = new BackupScheduler({
    now: () => state.now,
    setTimer: (callback, ms) => { const timer = { at: state.now.getTime() + ms, callback, id: ++ids }; timers.push(timer); return timer.id; },
    clearTimer: handle => { const i = timers.findIndex(timer => timer.id === handle); if (i >= 0) timers.splice(i, 1); },
    settings: () => ({ enabled: state.enabled, time: '02:00' }),
    lastBackupAt: async () => state.last,
    run: async () => { if (state.fail) throw new Error('disk full'); state.runs.push(state.now); state.last = state.now; },
    onError: () => { state.errors++; }
  });
  const advanceTo = async (to: Date) => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > to.getTime()) break;
      timers.shift();
      state.now = new Date(next.at);
      next.callback();
      await flush();
    }
    state.now = to;
  };
  return { state, scheduler, advanceTo, timers };
}

describe('scheduler with a simulated clock', () => {
  it('runs once at the chosen time', async () => {
    const h = harness(d(10, 1, 50), { last: d(9, 2, 0, 3) });
    h.scheduler.start(); await flush();
    expect(h.state.runs).toHaveLength(0);
    await h.advanceTo(d(10, 2, 1));
    expect(h.state.runs).toHaveLength(1);
    await h.advanceTo(d(10, 23));
    expect(h.state.runs).toHaveLength(1);
    await h.advanceTo(d(11, 2, 1));
    expect(h.state.runs).toHaveLength(2);
    h.scheduler.stop();
  });

  it('catches up once at start when the app was closed at the scheduled time', async () => {
    const h = harness(d(10, 9), { last: d(9, 2, 0, 3) });
    h.scheduler.start(); await flush();
    expect(h.state.runs).toEqual([d(10, 9)]);
    await h.advanceTo(d(10, 20));
    expect(h.state.runs).toHaveLength(1);
    h.scheduler.stop();
  });

  it('does not catch up when today\'s backup already exists', async () => {
    const h = harness(d(10, 9), { last: d(10, 2, 0, 3) });
    h.scheduler.start(); await flush();
    expect(h.state.runs).toHaveLength(0);
    h.scheduler.stop();
  });

  it('does nothing while disabled, and takes the missing backup when enabled', async () => {
    const h = harness(d(10, 9), { enabled: false, last: null });
    h.scheduler.start(); await flush();
    await h.advanceTo(d(11, 9));
    expect(h.state.runs).toHaveLength(0);
    h.state.enabled = true;
    h.scheduler.reconfigure(); await flush();
    expect(h.state.runs).toHaveLength(1);
    h.scheduler.stop();
  });

  it('notices a computer that slept through the time', async () => {
    const h = harness(d(10, 1, 0), { last: d(9, 2, 0, 3) });
    h.scheduler.start(); await flush();
    // Timers do not fire during sleep; on wake the clock is hours ahead and the next tick catches up.
    h.state.now = d(10, 8);
    for (const timer of [...h.timers]) { h.timers.splice(h.timers.indexOf(timer), 1); timer.callback(); }
    await flush();
    expect(h.state.runs).toHaveLength(1);
    h.scheduler.stop();
  });

  it('backs off after a failure instead of retrying every tick', async () => {
    const h = harness(d(10, 9), { last: d(9, 2), fail: true });
    h.scheduler.start(); await flush();
    expect(h.state.errors).toBe(1);
    await h.advanceTo(new Date(d(10, 9).getTime() + RETRY_AFTER_FAILURE_MS - 60_000));
    expect(h.state.errors).toBe(1);
    h.state.fail = false;
    await h.advanceTo(new Date(d(10, 9).getTime() + RETRY_AFTER_FAILURE_MS + 6 * 60_000));
    expect(h.state.runs).toHaveLength(1);
    h.scheduler.stop();
  });
});

describe('settings and service', () => {
  let root: string;
  beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-sched-')); });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('stores validated settings privately and falls back to defaults', async () => {
    expect(await loadDataBackupSettings(root)).toEqual({ enabled: false, time: '02:00', directory: '', retention: 14 });
    await expect(saveDataBackupSettings(root, { enabled: true, time: '25:00', directory: '', retention: 14 })).rejects.toThrow();
    await expect(saveDataBackupSettings(root, { enabled: true, time: '03:30', directory: 'relative', retention: 14 })).rejects.toThrow();
    await expect(saveDataBackupSettings(root, { enabled: true, time: '03:30', directory: '', retention: 0 })).rejects.toThrow();
    const saved = await saveDataBackupSettings(root, { enabled: true, time: '03:30', directory: path.join(root, 'out'), retention: 5 });
    expect(await loadDataBackupSettings(root)).toEqual(saved);
    await fs.writeFile(path.join(root, 'data-backup-settings.json'), '{broken');
    expect((await loadDataBackupSettings(root)).enabled).toBe(false);
  });

  it('runs a catch-up backup at start, keeps only N, and refuses to overlap', async () => {
    const userData = path.join(root, 'profile');
    await fs.mkdir(userData);
    await fs.writeFile(path.join(userData, 'config.json'), '{}');
    let now = d(10, 9);
    const messages: string[] = [];
    const service = new DataBackupService({ userData, defaultParent: path.join(root, 'Documents'), appVersion: '2.1.51', now: () => now,
      log: { info: m => messages.push(m), warn: m => messages.push(m) }, setTimer: () => 1, clearTimer: () => undefined });
    await service.saveSettings({ enabled: true, time: '02:00', directory: path.join(root, 'out'), retention: 2 });
    service.startScheduler();
    await vi.waitFor(async () => { expect((await service.list())[0]?.verified).toBe(true); await service.exclusive(async () => undefined); }, { timeout: 5000 });
    expect((await service.list()).map(item => item.kind)).toEqual(['auto']);
    for (let i = 1; i <= 3; i++) { now = d(10, 9, i); await service.backupNow('manual'); }
    expect((await service.list())).toHaveLength(2);
    await expect(service.exclusive(async () => service.backupNow('manual'))).rejects.toThrow('in progress');
    expect(messages.join('\n')).not.toMatch(/config\.json contents/);
    expect((await listBackups(path.join(root, 'out', 'ChatMarks Backups')))).toHaveLength(2);
    service.stopScheduler();
  });
});
