import { describe, expect, it, vi } from 'vitest';
import {
  HISTORY_HOLD_SPREAD_MS, HistoryReadGovernor
} from '../src/main/history-governor.js';

function make(capacity = 2, refillMs = 20_000) {
  const clock = { t: 1_000_000 };
  const governor = new HistoryReadGovernor({ now: () => clock.t, random: () => 0, capacity, refillMs });
  return { clock, governor };
}

describe('history read governor', () => {
  it('keeps the legacy slot 1 bucket at two admissions per 20 seconds, independent from slot 2', () => {
    const { governor, clock } = make();
    const a = governor.admit('legacy-a');
    const b = governor.admit('legacy-b');
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    a.ok && a.release();
    b.ok && b.release();
    expect(governor.admit('legacy-c')).toMatchObject({ ok: false, reason: 'bucket' });
    const other = governor.admit('secondary-a', 2, 1);
    expect(other.ok).toBe(true);
    other.ok && other.release();
    expect(governor.admit('secondary-b', 2, 1)).toMatchObject({ ok: false, reason: 'bucket' });
    expect(governor.countersBySlot()[1].admitted).toBe(2);
    expect(governor.countersBySlot()[2].admitted).toBe(1);
    clock.t += 20_000;
    expect(governor.admit('legacy-c').ok).toBe(true);
    expect(governor.admit('secondary-b', 2, 1)).toMatchObject({ ok: false, reason: 'bucket' });
    clock.t += 40_001;
    expect(governor.admit('secondary-b', 2, 1).ok).toBe(true);
    expect(governor.counters().admitted).toBe(5);
  });

  it('denies a third globally concurrent read without spending either slot budget', () => {
    const { governor } = make();
    const a = governor.admit('a', 2, 3), b = governor.admit('b', 3, 3);
    expect(a.ok && b.ok).toBe(true);
    expect(governor.admit('c', 1, 6)).toMatchObject({ ok: false, reason: 'in-flight' });
    a.ok && a.release();
    expect(governor.admit('c', 1, 6).ok).toBe(true);
    b.ok && b.release();
  });

  it('also counts two legacy slot-1 flights when a secondary slot first appears', () => {
    const { governor } = make();
    const a = governor.admit('legacy-a'), b = governor.admit('legacy-b');
    expect(a.ok && b.ok).toBe(true);
    const denied = governor.admit('slot-two', 2, 2);
    expect(denied).toMatchObject({ ok: false, reason: 'in-flight' });
    expect(denied.ok ? 0 : Number.isFinite(denied.retryAt)).toBe(true);
    a.ok && a.release();
    b.ok && b.release();
    expect(governor.admit('slot-two', 2, 2).ok).toBe(true);
  });

  it('resets secondary slot holds and counters without leaking state between harness fixtures', () => {
    const { governor } = make();
    governor.noteLimited('a', {}, 2);
    expect(governor.admit('a', 2, 3)).toMatchObject({ ok: false, reason: 'hold' });
    governor.resetForTests();
    expect(governor.countersBySlot()[2].limited).toBe(0);
    expect(governor.admit('a', 2, 3).ok).toBe(true);
  });
  it('uses the current clock for later admissions, including after the clock is replaced', () => {
    const at = Date.now();
    const governor = new HistoryReadGovernor({ capacity: 1, refillMs: 20_000 });
    const original = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      expect(governor.admit('first').ok).toBe(true);
      expect(governor.admit('second')).toMatchObject({ ok: false, reason: 'bucket' });
      original.mockReturnValue(at + 20_001);
      expect(governor.admit('second').ok).toBe(true);
    } finally { original.mockRestore(); }
  });
  it('honours the server wait as a floor and adds jitter on top', () => {
    const { clock, governor } = make();
    const jittered = new HistoryReadGovernor({ now: () => clock.t, random: () => 1 });
    expect(governor.noteLimited('a', { retryAt: clock.t + 300_000 })).toBe(clock.t + 300_000);
    expect(jittered.noteLimited('a', { retryAt: clock.t + 300_000 })).toBeGreaterThan(clock.t + 300_000);
  });

  it('holds longer each time the limit returns after its wait', () => {
    const { clock, governor } = make();
    const first = governor.noteLimited('a');
    clock.t = first + 1;
    const second = governor.noteLimited('a');
    clock.t = second + 1;
    const third = governor.noteLimited('a');
    expect(second - first).toBeGreaterThan(0);
    expect(third - clock.t).toBeGreaterThan(second - (first + 1));
    expect(governor.counters().limitedAgain).toBe(2);
  });

  it('does not count a replay inside the hold as a failed retry', () => {
    const { clock, governor } = make();
    const first = governor.noteLimited('a');
    clock.t += 1_000;
    expect(governor.noteLimited('a')).toBe(first);
    expect(governor.counters().limitedAgain).toBe(0);
  });

  it('starts over after a quiet quarter of an hour', () => {
    const { clock, governor } = make();
    governor.noteLimited('a');
    clock.t += 60 * 60_000;
    const hold = governor.noteLimited('a');
    expect(hold - clock.t).toBe(120_000);
  });

  it('is shared: chats limited together are spread apart, not retried together', () => {
    const { governor, clock } = make();
    const due = ['a', 'b', 'c', 'd'].map(id => governor.noteLimited(id));
    const sorted = [...due].sort((x, y) => x - y);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]! - sorted[i - 1]!).toBeGreaterThanOrEqual(HISTORY_HOLD_SPREAD_MS);
    expect(due.every(at => at > clock.t)).toBe(true);
  });

  it('is single-flight per chat and spends a shared token bucket', () => {
    const { governor, clock } = make(2, 20_000);
    const a = governor.admit('a');
    expect(a.ok).toBe(true);
    expect(governor.admit('a')).toMatchObject({ ok: false, reason: 'in-flight' });
    expect(governor.admit('b').ok).toBe(true);
    expect(governor.admit('c')).toMatchObject({ ok: false, reason: 'bucket' });
    clock.t += 20_000;
    expect(governor.admit('c').ok).toBe(true);
    if (a.ok) a.release();
    expect(governor.counters()).toMatchObject({ admitted: 3, deniedBucket: 1, deniedInFlight: 1 });
  });

  it('refuses a chat that is inside its hold and recovers when it reads fine', () => {
    const { governor } = make();
    const until = governor.noteLimited('a');
    expect(governor.admit('a')).toMatchObject({ ok: false, reason: 'hold', retryAt: until });
    governor.noteRecovered('a');
    expect(governor.holdUntil('a')).toBeNull();
    expect(governor.admit('a').ok).toBe(true);
  });

  it('frees the single flight of a read that never reported back', () => {
    const { governor, clock } = make(5);
    expect(governor.admit('a').ok).toBe(true);
    clock.t += 91_000;
    expect(governor.admit('a').ok).toBe(true);
  });
});
