import { afterEach, describe, expect, it, vi } from 'vitest';
import { throttleLeadingTrailing } from '../src/main/push-throttle.js';

afterEach(() => { vi.useRealTimers(); });

describe('window push throttle', () => {
  it('sends the first notification at once, collapses a burst into one trailing run and ends on the newest', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    let latest = 0, runs = 0;
    const push = throttleLeadingTrailing(() => { runs++; }, 1000);
    const notify = (value: number) => { latest = value; push(); };
    notify(1);
    expect(runs).toBe(1);
    for (let i = 2; i <= 50; i++) { vi.advanceTimersByTime(10); notify(i); }
    expect(runs).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(runs).toBe(2);
    expect(latest).toBe(50);
    vi.advanceTimersByTime(5000);
    expect(runs).toBe(2); // nothing left pending
  });

  it('sends a notification after a quiet spell immediately, and cancel drops a pending run', () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    let runs = 0;
    const push = throttleLeadingTrailing(() => { runs++; }, 1000);
    push();
    vi.advanceTimersByTime(5000);
    push();
    expect(runs).toBe(2);
    push();
    push.cancel();
    vi.advanceTimersByTime(2000);
    expect(runs).toBe(2);
  });

  it('bounds a sustained storm to one push per interval', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let runs = 0;
    const push = throttleLeadingTrailing(() => { runs++; }, 1000);
    for (let ms = 0; ms < 10_000; ms += 20) { push(); vi.advanceTimersByTime(20); }
    expect(runs).toBeLessThanOrEqual(11);
    expect(runs).toBeGreaterThanOrEqual(9);
  });
  it('does not hold a push for longer than the interval when the clock moves backwards', () => {
    let now = 100_000, runs = 0;
    const timers: number[] = [];
    const push = throttleLeadingTrailing(() => { runs++; }, 1000,
      { now: () => now, setTimeout: (_fn, ms) => { timers.push(ms); return timers.length; }, clearTimeout: () => undefined });
    push();
    now = 40_000; // a clock step of one minute backwards
    push();
    expect(runs).toBe(2);
    expect(timers).toEqual([]);
  });
});
