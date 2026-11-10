// Single timer; event bursts never trigger extra fetches. Changes while hidden
// are picked up on the next visible tick, without accumulating timers.
export function createCompanyRefreshCycle(
  visible: () => boolean,
  refresh: () => Promise<void>,
  initialSeconds: 10 | 30 | 60 = 30
) {
  let seconds = initialSeconds;
  let timer: number | null = null;
  let pending: Promise<void> | null = null;
  const stop = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  };
  const run = (): Promise<void> => {
    if (pending) return pending;
    if (!visible()) return Promise.resolve();
    pending = Promise.resolve().then(refresh).finally(() => { pending = null; });
    return pending;
  };
  const arm = (): void => {
    if (!visible() || timer !== null || pending) return;
    timer = window.setTimeout(() => {
      timer = null;
      if (!visible()) return;
      void run().finally(arm);
    }, seconds * 1000);
  };
  const immediately = (): void => { stop(); void run().finally(arm); };
  const configure = (value: 10 | 30 | 60): void => {
    seconds = value;
    stop();
    arm();
  };
  return { arm, stop, immediately, configure };
}
