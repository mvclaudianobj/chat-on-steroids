import { beforeEach, describe, expect, it, vi } from 'vitest';

const durable = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../src/main/durable.js', () => ({
  readDurable: async () => durable.value,
  writeDurableNow: async (_name: string, value: unknown) => { durable.value = structuredClone(value); }
}));
vi.mock('../src/main/logger.js', () => ({ logInfo: () => undefined, logWarn: () => undefined }));

const { WaitManager, FAST_PATH_AFTER_MS } = await import('../src/main/wait-manager.js');
const { HistoryReadGovernor } = await import('../src/main/history-governor.js');
import type { ProbeResult, WaitNotice } from '../src/main/wait-manager.js';

const MIN = 60_000;

function rig(options: { probe?: (conv: string) => ProbeResult; opened?: boolean } = {}) {
  const clock = { t: 10_000_000 };
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const log = {
    closed: [] as string[], opened: [] as string[], probed: [] as string[], resumed: [] as string[],
    fast: [] as Array<[string, string]>, notices: [] as Array<[string, WaitNotice['kind']]>
  };
  const governor = new HistoryReadGovernor({ now: () => clock.t, random: () => 0, capacity: 5, refillMs: 1_000 });
  const manager = new WaitManager({
    now: () => clock.t, random: () => 0, governor,
    schedule: (fn, ms) => { const t = { at: clock.t + ms, fn, live: true }; timers.push(t); return t; },
    cancel: handle => { (handle as { live: boolean }).live = false; }
  });
  const hooks = {
    current: async () => true,
    closeTab: async (c: string) => { log.closed.push(c); },
    openBackground: async (c: string) => { log.opened.push(c); return options.opened ?? true; },
    probe: async (c: string) => { log.probed.push(c); return options.probe?.(c) ?? 'ok'; },
    resume: async (s: string) => { log.resumed.push(s); },
    fastPath: async (s: string, _c: string, why: string) => { log.fast.push([s, why]); return true; },
    notice: async (s: string, n: WaitNotice) => { log.notices.push([s, n.kind]); }
  };
  manager.configure(hooks);
  const advance = async (ms: number) => {
    clock.t += ms;
    for (const t of timers.filter(x => x.live && x.at <= clock.t)) { t.live = false; t.fn(); }
    await new Promise(resolve => setTimeout(resolve, 5));
  };
  return { clock, manager, governor, hooks, log, advance, timers };
}

beforeEach(() => { durable.value = null; });

describe('wait manager', () => {
  it('retains a slot-2 wait while its browser is offline and wakes only on its own connection', async () => {
    const r = rig();
    let connected = false;
    r.manager.configure({ ...r.hooks,
      slotAvailable: async (_sessionId: string, slot: number) => slot === 2 && connected });
    await r.manager.enterWait({ sessionId: 's2', slot: 2, conversationId: 'c2',
      retryAfter: r.clock.t + MIN, reason: 'provider history limited', priority: 'employee' });
    expect(r.manager.waitFor('s2')?.slot).toBe(2);
    await r.advance(MIN + 1);
    expect(r.log.opened).toEqual([]);
    expect(r.manager.waitFor('s2')).toMatchObject({ state: 'waiting', slot: 2, failures: 0 });
    expect(r.manager.countersBySlot()[2]?.waiting).toBe(1);
    connected = true;
    await r.advance(MIN + 1);
    expect(r.log.opened).toEqual(['c2']);
    expect(r.log.resumed).toEqual(['s2']);
    expect(r.manager.countersBySlot()[2]?.wakes).toBe(1);
    expect(r.manager.countersBySlot()[1]?.wakes).toBe(0);
  });
  it('persists the wait, closes the tab and wakes it once, in the background', async () => {
    const r = rig();
    await r.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + 3 * MIN, reason: 'history-limit', priority: 'employee' });
    expect(r.log.closed).toEqual(['c1']);
    expect((durable.value as { entries: unknown[] }).entries).toHaveLength(1);
    expect(r.manager.heldUntil('c1')).toBeGreaterThan(r.clock.t);
    expect(r.log.opened).toEqual([]);
    await r.advance(3 * MIN + 1);
    expect(r.log.opened).toEqual(['c1']);
    expect(r.log.probed).toEqual(['c1']);
    expect(r.log.resumed).toEqual(['s1']);
    expect(r.manager.waitFor('s1')).toBeNull();
    expect(r.manager.heldUntil('c1')).toBeNull();
    expect(r.log.notices.map(n => n[1])).toEqual(['waiting', 'resumed']);
  });

  it('survives a restart while waiting and wakes after it', async () => {
    const first = rig();
    await first.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: first.clock.t + 4 * MIN, reason: 'history-limit', priority: 'worker' });
    first.manager.stop();
    const second = rig();
    second.clock.t = first.clock.t;
    await second.manager.restore();
    expect(second.manager.list().map(e => e.conversationId)).toEqual(['c1']);
    expect(second.timers.some(t => t.live)).toBe(true);
    await second.advance(4 * MIN + 1);
    expect(second.log.resumed).toEqual(['s1']);
  });

  it('wakes only two chats at once, the most important first', async () => {
    const r = rig();
    const at = r.clock.t + 2 * MIN;
    for (const [s, priority] of [['w', 'worker'], ['e', 'employee'], ['t', 'cto'], ['e2', 'employee']] as const) {
      // cto is fast path; keep it waiting by failing its fast path
      await r.manager.enterWait({ sessionId: s, conversationId: `c-${s}`, retryAfter: at, reason: 'x', priority });
    }
    // the CTO chat went to the fast path at once and left the queue
    expect(r.log.fast).toEqual([['t', 'priority']]);
    const woken: string[] = [];
    r.hooks.openBackground = async (c: string) => { woken.push(c); await new Promise(res => setTimeout(res, 20)); return true; };
    r.manager.configure(r.hooks);
    r.clock.t = at + 1;
    const run = r.manager.tick();
    await new Promise(res => setTimeout(res, 5));
    expect(woken).toHaveLength(2);
    expect(woken).toEqual(['c-e', 'c-e2']);
    await run;
    expect(r.log.resumed.sort()).toEqual(['e', 'e2', 'w']);
  });

  it('goes to the fast path at once when the wait is long, building no history read', async () => {
    const r = rig();
    await r.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + FAST_PATH_AFTER_MS + MIN, reason: 'history-limit', priority: 'employee' });
    expect(r.log.fast).toEqual([['s1', 'long-wait']]);
    expect(r.manager.waitFor('s1')).toBeNull();
    expect(r.log.opened).toEqual([]);
    expect(r.log.probed).toEqual([]);
    expect(r.manager.counters().fastPaths).toBe(1);
  });

  it('keeps the wait when the fast path fails, and never loops on it', async () => {
    const r = rig();
    let calls = 0;
    r.hooks.fastPath = async () => { calls++; return false; };
    r.manager.configure(r.hooks);
    await r.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + 30 * MIN, reason: 'x', priority: 'employee' });
    expect(calls).toBe(1);
    expect(r.manager.waitFor('s1')?.state).toBe('waiting');
    expect(r.log.notices.map(n => n[1])).toContain('fast-path-failed');
  });

  it('the button continues now in a new chat as one entry, exactly once under double click', async () => {
    const r = rig();
    await r.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + 5 * MIN, reason: 'x', priority: 'employee' });
    const [a, b] = await Promise.all([r.manager.continueNow('s1'), r.manager.continueNow('s1')]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(r.log.fast).toEqual([['s1', 'user']]);
    expect(await r.manager.continueNow('s1')).toBe(false);
  });

  it('limited again after its wait: backs off, closes the tab again, then moves to a new chat after repeated failures', async () => {
    const r = rig({ probe: () => 'limited' });
    await r.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + MIN, reason: 'x', priority: 'worker' });
    const wakeAts: number[] = [];
    for (let i = 0; i < 6 && r.manager.waitFor('s1'); i++) {
      wakeAts.push(r.manager.waitFor('s1')!.wakeAt);
      await r.advance(r.manager.waitFor('s1')!.wakeAt - r.clock.t + 1);
    }
    expect(r.log.opened.length).toBeLessThanOrEqual(3);
    expect(r.log.closed.length).toBeGreaterThanOrEqual(2);
    expect(r.log.fast.length).toBe(1);
    expect(wakeAts[1]! - wakeAts[0]!).toBeGreaterThan(0);
  });

  it('a tab that cannot be opened in the background is not retried blindly: new chat', async () => {
    const r = rig({ opened: false });
    await r.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + MIN, reason: 'x', priority: 'worker' });
    await r.advance(MIN + 1);
    expect(r.log.fast).toEqual([['s1', 'missing']]);
  });

  it('forgets a wait whose session already moved to another chat', async () => {
    const r = rig();
    r.hooks.current = async () => false;
    r.manager.configure(r.hooks);
    await r.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + MIN, reason: 'x', priority: 'worker' });
    await r.advance(MIN + 1);
    expect(r.log.opened).toEqual([]);
    expect(r.manager.waitFor('s1')).toBeNull();
  });

  it('reports a governor denial as later, not as a failure', async () => {
    const r = rig();
    const gov = new HistoryReadGovernor({ now: () => r.clock.t, random: () => 0, capacity: 1, refillMs: 600_000 });
    gov.admit('other');
    const m = new WaitManager({ now: () => r.clock.t, random: () => 0, governor: gov, schedule: () => ({}), cancel: () => undefined });
    m.configure(r.hooks);
    await m.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + MIN, reason: 'x', priority: 'worker' });
    r.clock.t += MIN + 1;
    await m.tick();
    expect(r.log.opened).toEqual([]);
    expect(m.waitFor('s1')).toMatchObject({ state: 'waiting', failures: 0 });
  });

  it('holds messages while waiting, lets the wake itself open the page, and releases after the probe', async () => {
    const r = rig();
    await r.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + 3 * MIN, reason: 'x', priority: 'employee' });
    expect(r.manager.heldUntil('c1')).toBe(r.manager.waitFor('s1')!.wakeAt);
    // due but not yet woken: a rolling hold, never a free composer
    r.clock.t += 4 * MIN;
    expect(r.manager.heldUntil('c1')).toBe(r.clock.t + 60_000);
    const during: Array<number | null> = [];
    r.hooks.openBackground = async (c: string) => { during.push(r.manager.heldUntil(c, r.clock.t, true), r.manager.heldUntil(c, r.clock.t, false)); return true; };
    r.manager.configure(r.hooks);
    await r.manager.tick();
    expect(during[0]).toBeNull();
    expect(during[1]).toBeGreaterThan(r.clock.t);
    expect(r.manager.heldUntil('c1')).toBeNull();
  });

  it('only waiting chats lose their tab; a waking one keeps it', async () => {
    const r = rig();
    await r.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + MIN, reason: 'x', priority: 'worker' });
    expect(r.manager.waitingConversations()).toEqual(['c1']);
    r.hooks.openBackground = async () => { expect(r.manager.waitingConversations()).toEqual([]); expect(r.manager.isWaiting('c1')).toBe(true); return true; };
    r.manager.configure(r.hooks);
    r.clock.t += MIN + 1;
    await r.manager.tick();
  });

  it('turns a limit the bridge saw into a wait through its handler, and a replay changes nothing', async () => {
    const r = rig();
    r.manager.onLimit((conversationId, until) => {
      void r.manager.enterWait({ sessionId: 's1', conversationId, retryAfter: until, reason: 'history-limit', priority: 'worker' });
    });
    r.manager.noteLimit('c1', r.clock.t + 2 * MIN);
    r.manager.noteLimit('c1', r.clock.t + 2 * MIN);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(r.manager.list()).toHaveLength(1);
    expect(r.manager.counters()).toMatchObject({ entered: 1, waiting: 1 });
    expect(r.log.closed).toEqual(['c1']);
  });

  it('keeps counters of wakes, resumes, failures and the mean wait', async () => {
    const r = rig();
    await r.manager.enterWait({ sessionId: 's1', conversationId: 'c1', retryAfter: r.clock.t + 2 * MIN, reason: 'x', priority: 'worker' });
    await r.advance(2 * MIN + 1);
    expect(r.manager.counters()).toMatchObject({ entered: 1, wakes: 1, resumed: 1, wakeFailures: 0, waiting: 0 });
    expect(r.manager.counters().meanWaitMs).toBeGreaterThanOrEqual(2 * MIN);
  });
});
