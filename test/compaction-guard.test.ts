import { beforeEach, describe, expect, it } from 'vitest';
import {
  BRIEF_DEADLINE_MS, BRIEF_DEADLINE_PRO_MS, COMPACTION_REFILE_CAP, compactionRefileBlocked, compactionWatchdog,
  noteCompactionStall, resetCompactionGuardForTests, type WaitingTicket
} from '../src/main/compaction-guard.js';

const T0 = 1_000_000;
const ticket = (over: Partial<WaitingTicket> = {}): WaitingTicket => ({
  token: 't1', sessionId: 's1', from: 'c1', state: 'awaiting-summary', handoffId: null, askedAt: T0, openedAt: T0, pro: false, ...over
});

beforeEach(() => resetCompactionGuardForTests());

describe('compaction watchdog', () => {
  it('leaves a ticket alone until its model brief is overdue, then lets the app brief take it', async () => {
    const adopted: string[] = [];
    const deps = (now: number) => ({
      pending: () => [ticket()], now: () => now, brief: async () => 'APP BRIEF',
      adopt: async (_s: string, token: string) => { adopted.push(token); return true; }
    });
    expect(await compactionWatchdog(deps(T0 + BRIEF_DEADLINE_MS - 1))).toBe(0);
    expect(await compactionWatchdog(deps(T0 + BRIEF_DEADLINE_MS))).toBe(1);
    expect(adopted).toEqual(['t1']);
  });

  it('gives a Pro brief longer, and ignores tickets that already hold a brief or are past the summary', async () => {
    let adopts = 0;
    const adopt = async () => { adopts++; return true; };
    const run = (rows: WaitingTicket[], now: number) => compactionWatchdog({ pending: () => rows, now: () => now, brief: async () => 'b', adopt });
    expect(await run([ticket({ pro: true })], T0 + BRIEF_DEADLINE_PRO_MS - 1)).toBe(0);
    expect(await run([ticket({ handoffId: 'h' }), ticket({ state: 'awaiting-chat' })], T0 + 10 * BRIEF_DEADLINE_PRO_MS)).toBe(0);
    expect(adopts).toBe(0);
  });

  it('counts a ticket that was never asked from the moment it opened (a limited chat cannot be asked)', async () => {
    let adopts = 0;
    await compactionWatchdog({ pending: () => [ticket({ askedAt: null })], now: () => T0 + BRIEF_DEADLINE_MS, brief: async () => 'b', adopt: async () => { adopts++; return true; } });
    expect(adopts).toBe(1);
  });

  it('is single-flight per ticket and survives a brief that cannot be built', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let adopts = 0;
    const deps = { pending: () => [ticket()], now: () => T0 + BRIEF_DEADLINE_MS, brief: async () => { await gate; return 'b'; }, adopt: async () => { adopts++; return true; } };
    const first = compactionWatchdog(deps);
    expect(await compactionWatchdog(deps)).toBe(0);
    release();
    expect(await first).toBe(1);
    expect(adopts).toBe(1);
    const lines: string[] = [];
    expect(await compactionWatchdog({ ...deps, brief: async () => { throw new Error('boom'); }, log: l => lines.push(l) })).toBe(0);
    expect(lines.join()).toContain('boom');
  });

  it('caps how often one chat is filed for compaction again, inside a window', () => {
    for (let i = 0; i < COMPACTION_REFILE_CAP - 1; i++) noteCompactionStall('c1', T0 + i);
    expect(compactionRefileBlocked('c1', T0 + 10)).toBe(false);
    noteCompactionStall('c1', T0 + 20);
    expect(compactionRefileBlocked('c1', T0 + 30)).toBe(true);
    expect(compactionRefileBlocked('other', T0 + 30)).toBe(false);
    expect(compactionRefileBlocked('c1', T0 + 3 * 60 * 60_000)).toBe(false);
  });
});
