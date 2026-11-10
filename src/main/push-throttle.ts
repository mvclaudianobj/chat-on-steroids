/**
 * Leading-and-trailing throttle for pushes to the window. A burst (a busy bridge reports a change on
 * every tool call, tab poll and recording) used to send one full state per notification, and the
 * window repainted all of Settings and Setup for each: about 30 ms of its main thread per push on a
 * synthetic profile (Chat Marks 2.1.50.3 perf round). The first notification after a quiet spell
 * still goes out at once, so a real transition is not delayed; the rest of a burst collapses into
 * one trailing run, so the window sees at most one state a second and always ends on the newest.
 */
export interface Throttled { (): void; cancel(): void }

export function throttleLeadingTrailing(run: () => void, intervalMs: number,
  clock: { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void } = {
    now: () => performance.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout)
  }): Throttled {
  let last = Number.NEGATIVE_INFINITY;
  let timer: unknown = null;
  const fire = (): void => { last = clock.now(); timer = null; run(); };
  const throttled = (() => {
    if (timer !== null) return; // the trailing run already carries this notification
    const wait = last + intervalMs - clock.now();
    // A clock that moved backwards must not hold the window's state for longer than the interval.
    if (wait <= 0 || wait > intervalMs) fire();
    else timer = clock.setTimeout(fire, wait);
  }) as Throttled;
  throttled.cancel = () => { if (timer !== null) { clock.clearTimeout(timer); timer = null; } };
  return throttled;
}
