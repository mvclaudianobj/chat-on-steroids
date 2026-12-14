import { afterEach, describe, expect, it, vi } from 'vitest';
import { WORKER_INSTANCE_CALL, isWorkerInstance, resetWorkerInstances } from '../src/main/cos-browser/worker-instance.js';
import { API_CHANNEL, EVENT_CHANNEL, ExtensionWorkerLink, PENDING_EVENT_LIMIT, type NativeWorkerOrigin, type WorkerLike, type WorkerRegistry } from '../src/main/cos-browser/extension-worker.js';

const SCOPE = 'chrome-extension://companion/';
const SESSION = {};

function worker(scope = SCOPE) {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const sent: Array<[string, unknown[]]> = [];
  const tasks: Array<{ ended: boolean }> = [];
  const value: WorkerLike & { destroyed: boolean } = {
    scope,
    destroyed: false,
    isDestroyed() { return value.destroyed; },
    send(channel, name, args) { expect(channel).toBe(EVENT_CHANNEL); sent.push([name as string, args as unknown[]]); },
    startTask() { const task = { ended: false }; tasks.push(task); return { end: () => { task.ended = true; } }; },
    ipc: {
      handle(channel, listener) { if (handlers.has(channel)) throw new Error('Attempted to register a second handler'); handlers.set(channel, listener); },
      removeHandler(channel) { handlers.delete(channel); }
    }
  };
  return { value, handlers, sent, tasks };
}

function registry(workers: Record<number, ReturnType<typeof worker>>, running: number[] = []) {
  const starts: string[] = [];
  const value: WorkerRegistry = {
    getWorkerFromVersionID: id => workers[id]?.value,
    getAllRunning: () => Object.fromEntries(running.map(id => [id, {}])),
    startWorkerForScope: async scope => { starts.push(scope); return {}; }
  };
  return { value, starts };
}

function link(reg: WorkerRegistry, answer: (name: string, args: unknown, origin: NativeWorkerOrigin) => Promise<unknown> =
  vi.fn(async (name: string) => ({ ok: true, value: name }))) {
  const warn = vi.fn();
  return { link: new ExtensionWorkerLink(reg, SCOPE, answer, warn, SESSION), answer, warn };
}

it('holds events until the worker has run its script, then delivers them in order', () => {
  const w = worker();
  const reg = registry({ 7: w });
  const { link: channel } = link(reg.value);
  channel.send('runtime.onStartup', []);
  expect(reg.starts).toEqual([SCOPE]);
  channel.statusChanged(7, 'starting');
  channel.send('tabs.onCreated', [{ id: 1 }]);
  expect(w.sent).toEqual([]);
  channel.statusChanged(7, 'running');
  channel.authorize(7);
  channel.send('tabs.onRemoved', [1, {}]);
  expect(w.sent.map(([name]) => name)).toEqual(['runtime.onStartup', 'tabs.onCreated', 'tabs.onRemoved']);
});

it('answers calls from the moment the worker starts, before it runs', async () => {
  const w = worker();
  const { link: channel, answer } = link(registry({ 3: w }).value);
  channel.statusChanged(3, 'starting');
  await expect(w.handlers.get(API_CHANNEL)!({}, 'tabs.query', [{}])).resolves.toEqual({ ok: true, value: 'tabs.query' });
  expect(answer).toHaveBeenCalledWith('tabs.query', [{}], expect.objectContaining({ versionId: 3 }));
});

it('retries native IPC attachment when Electron reports running before its worker registry is ready', async () => {
  const w = worker();
  let registered = false;
  const reg: WorkerRegistry = {
    getWorkerFromVersionID: id => id === 12 && registered ? w.value : undefined,
    getAllRunning: () => ({}),
    startWorkerForScope: async () => ({})
  };
  const answer = vi.fn(async (_name: string, _args: unknown, origin: NativeWorkerOrigin) => ({
    current: origin.isCurrent(), reason: origin.refusalReason()
  }));
  const { link: channel, warn } = link(reg, answer);
  channel.statusChanged(12, 'starting');
  channel.statusChanged(12, 'running');
  expect(w.handlers.has(API_CHANNEL)).toBe(false);
  await new Promise(resolve => setTimeout(resolve, 80));
  registered = true;
  await vi.waitFor(() => expect(w.handlers.has(API_CHANNEL)).toBe(true));

  const event = { type: 'service-worker', versionId: 12, serviceWorker: w.value, session: SESSION };
  await expect(w.handlers.get(API_CHANNEL)!(event, 'app.slotBinding', ['a'.repeat(32)]))
    .resolves.toEqual({ current: true, reason: null });
  expect(answer).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
  channel.authorize(12);
  channel.close();
});

it('does not let the old same-version worker renew its proof while Electron replaces it', async () => {
  const oldWorker = worker(), nextWorker = worker();
  let current = oldWorker;
  const reg: WorkerRegistry = {
    getWorkerFromVersionID: id => id === 30 ? current.value : undefined,
    getAllRunning: () => ({}),
    startWorkerForScope: async () => ({})
  };
  const answer = vi.fn(async (_name: string, _args: unknown, origin: NativeWorkerOrigin) => ({
    current: origin.isCurrent(), reason: origin.refusalReason()
  }));
  const { link: channel, warn } = link(reg, answer);
  const event = (w: ReturnType<typeof worker>) =>
    ({ type: 'service-worker', versionId: 30, serviceWorker: w.value, session: SESSION });
  channel.statusChanged(30, 'running');
  channel.authorize(30);
  await expect(oldWorker.handlers.get(API_CHANNEL)!(event(oldWorker), 'app.slotBinding', ['a'.repeat(32)]))
    .resolves.toEqual({ current: true, reason: null });

  channel.statusChanged(30, 'starting');
  await expect(oldWorker.handlers.get(API_CHANNEL)!(event(oldWorker), 'app.slotBinding', ['a'.repeat(32)]))
    .resolves.toEqual({ current: false, reason: 'worker-replacement-pending' });
  channel.statusChanged(30, 'running');
  await new Promise(resolve => setTimeout(resolve, 80));
  await expect(oldWorker.handlers.get(API_CHANNEL)!(event(oldWorker), 'app.slotBinding', ['a'.repeat(32)]))
    .resolves.toEqual({ current: false, reason: 'worker-replacement-pending' });
  current = nextWorker;
  await vi.waitFor(() => expect(nextWorker.handlers.has(API_CHANNEL)).toBe(true));
  await expect(nextWorker.handlers.get(API_CHANNEL)!(event(nextWorker), 'app.slotBinding', ['b'.repeat(32)]))
    .resolves.toEqual({ current: true, reason: null });
  await expect(oldWorker.handlers.get(API_CHANNEL)!(event(oldWorker), 'app.slotBinding', ['a'.repeat(32)]))
    .resolves.toEqual({ current: false, reason: 'worker-incarnation-mismatch' });
  channel.authorize(30);
  channel.close();
  expect(warn).not.toHaveBeenCalled();
});

it('keeps the old worker linked without authority until the successor binds, then retires it', async () => {
  const oldWorker = worker(), newerWorker = worker();
  const channel = link(registry({ 8: oldWorker, 9: newerWorker }).value,
    vi.fn(async (_name: string, _args: unknown, origin: { isCurrent(): boolean }) => origin.isCurrent()));
  const event = (w: ReturnType<typeof worker>, versionId: number) =>
    ({ type: 'service-worker', serviceWorker: w.value, versionId, session: SESSION });
  channel.link.statusChanged(8, 'running');
  channel.link.authorize(8);
  expect(oldWorker.tasks).toHaveLength(1);
  expect(await oldWorker.handlers.get(API_CHANNEL)!(event(oldWorker, 8), 'app.slotBinding', ['a'.repeat(32)])).toBe(true);
  channel.link.statusChanged(9, 'running');
  // The new lifecycle event revokes v8 immediately, but v9 has not proved its native slot bind.
  // Keep v8 available until that bind succeeds; it cannot execute calls during this interval.
  expect(oldWorker.tasks[0]!.ended).toBe(false);
  expect(oldWorker.handlers.has(API_CHANNEL)).toBe(true);
  expect(await oldWorker.handlers.get(API_CHANNEL)!(event(oldWorker, 8), 'tabs.query', [])).toBe(false);
  expect(oldWorker.sent).not.toContainEqual(['cos.workerReplaced', [9]]);
  expect(newerWorker.tasks).toHaveLength(1);
  expect(await newerWorker.handlers.get(API_CHANNEL)!(event(newerWorker, 9), 'app.slotBinding', ['b'.repeat(32)])).toBe(true);
  // CosBrowser.authorize() is called only after app.slotBinding issues a native proof.
  channel.link.authorize(9);
  expect(oldWorker.tasks[0]!.ended).toBe(true);
  expect(oldWorker.sent).toContainEqual(['cos.workerReplaced', [9]]);
  expect(oldWorker.handlers.has(API_CHANNEL)).toBe(false);
  expect(newerWorker.tasks[0]!.ended).toBe(false);
  expect(await newerWorker.handlers.get(API_CHANNEL)!({}, 'app.slotBinding', ['b'.repeat(32)])).toBe(false);
  expect(await newerWorker.handlers.get(API_CHANNEL)!({ ...event(newerWorker, 9), session: {} }, 'app.slotBinding', ['b'.repeat(32)])).toBe(false);
  expect(await newerWorker.handlers.get(API_CHANNEL)!({ ...event(newerWorker, 9), serviceWorker: oldWorker.value }, 'app.slotBinding', ['b'.repeat(32)])).toBe(false);
  channel.link.close();
  expect(await newerWorker.handlers.get(API_CHANNEL)!(event(newerWorker, 9), 'app.slotBinding', ['b'.repeat(32)])).toBe(false);
});

it('keeps a running worker alive, as Chrome does while its WebSocket is open, and releases it on close', () => {
  const w = worker();
  const { link: channel } = link(registry({ 4: w }, [4]).value);
  channel.statusChanged(4, 'running');
  expect(w.tasks).toHaveLength(1);
  channel.close();
  expect(w.tasks[0]!.ended).toBe(true);
});

it('starts a stopped worker again while the browser runs, but not after it closed', () => {
  const w = worker();
  const reg = registry({ 5: w }, [5]);
  const { link: channel } = link(reg.value);
  channel.statusChanged(5, 'stopping');
  channel.statusChanged(5, 'stopped');
  expect(reg.starts).toEqual([SCOPE]);
  channel.close();
  channel.statusChanged(5, 'running');
  channel.send('tabs.onCreated', []);
  expect(reg.starts).toEqual([SCOPE]);
  expect(w.sent).toEqual([]);
});

it('never links a worker of another scope, such as chatgpt.com\'s own', () => {
  const page = worker('https://chatgpt.com/');
  const { link: channel } = link(registry({ 9: page }).value);
  channel.statusChanged(9, 'running');
  channel.send('tabs.onCreated', []);
  expect(page.handlers.size).toBe(0);
  expect(page.sent).toEqual([]);
  expect(page.tasks).toEqual([]);
});

it('replaces the handler a worker kept from an earlier link', () => {
  const w = worker();
  const reg = registry({ 2: w }, [2]);
  link(reg.value).link.close();
  expect(() => link(reg.value)).not.toThrow();
  expect(w.handlers.has(API_CHANNEL)).toBe(true);
});

it('bounds the queue for a worker that does not come back and says so once', () => {
  const w = worker();
  const { link: channel, warn } = link(registry({ 1: w }).value);
  for (let i = 0; i < PENDING_EVENT_LIMIT + 5; i++) channel.send('tabs.onUpdated', [i]);
  expect(warn).toHaveBeenCalledTimes(1);
  channel.statusChanged(1, 'running');
  channel.authorize(1);
  expect(w.sent).toHaveLength(PENDING_EVENT_LIMIT);
  expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('5 event(s) were dropped'));
});

it('delivers tab events only to the natively bound generation, holding them while a successor binds', () => {
  const old = worker(), newer = worker();
  const { link: channel } = link(registry({ 21: old, 22: newer }).value);
  channel.statusChanged(21, 'running');
  channel.authorize(21);
  channel.send('tabs.onCreated', [{ id: 1 }]);
  expect(old.sent).toHaveLength(1);
  channel.statusChanged(22, 'running');
  expect(old.tasks[0]!.ended).toBe(false);
  expect(old.sent).not.toContainEqual(['cos.workerReplaced', [22]]);
  channel.send('tabs.onRemoved', [1, {}]);
  expect(old.sent.filter(([name]) => name === 'tabs.onCreated')).toHaveLength(1);
  expect(old.sent.filter(([name]) => name === 'tabs.onRemoved')).toHaveLength(0);
  expect(newer.sent).toHaveLength(0);
  channel.authorize(21); // Old generation cannot reactivate after successor appeared.
  expect(old.sent.filter(([name]) => name === 'tabs.onCreated')).toHaveLength(1);
  expect(old.sent).not.toContainEqual(['cos.workerReplaced', [22]]);
  channel.authorize(22);
  expect(old.sent).toContainEqual(['cos.workerReplaced', [22]]);
  expect(old.tasks[0]!.ended).toBe(true);
  expect(newer.sent.map(([name]) => name)).toEqual(['tabs.onRemoved']);
  channel.send('tabs.onUpdated', [2]);
  expect(old.sent.filter(([name]) => name === 'tabs.onCreated')).toHaveLength(1);
  expect(newer.sent.map(([name]) => name)).toEqual(['tabs.onRemoved', 'tabs.onUpdated']);
});

afterEach(() => vi.useRealTimers());

it("does not report a start that raced Electron's own, and reports one that keeps failing", async () => {
  vi.useFakeTimers();
  const w = worker();
  const starts: string[] = [];
  const reg: WorkerRegistry = {
    getWorkerFromVersionID: id => (id === 8 ? w.value : undefined),
    getAllRunning: () => ({}),
    startWorkerForScope: async scope => { starts.push(scope); throw new Error('Failed to start service worker.'); }
  };
  const raced = link(reg);
  raced.link.send('runtime.onStartup', []);
  raced.link.statusChanged(8, 'starting');
  await vi.advanceTimersByTimeAsync(2000);
  expect(raced.warn).not.toHaveBeenCalled();
  expect(starts).toHaveLength(1);

  const failing = link({ ...reg, getWorkerFromVersionID: () => undefined });
  failing.link.send('runtime.onStartup', []);
  await vi.advanceTimersByTimeAsync(2000);
  expect(failing.warn).toHaveBeenCalledWith(expect.stringContaining('could not start the extension worker'));
});

describe('the worker instance proof (#2356)', () => {
  afterEach(() => resetWorkerInstances());
  const ask = (w: ReturnType<typeof worker>, versionId: number) => w.handlers.get(API_CHANNEL)!(
    { type: 'service-worker', versionId, serviceWorker: w.value, session: SESSION }, WORKER_INSTANCE_CALL, []
  ) as Promise<{ ok: true; value: string }>;

  it('hands each worker its own proof over its own channel, and never forwards the call to chrome', async () => {
    const a = worker(), b = worker();
    const { link: channel, answer } = link(registry({ 1: a, 2: b }).value);
    channel.statusChanged(1, 'running');
    const one = await ask(a, 1);
    channel.statusChanged(2, 'running');
    const two = await ask(b, 2);
    expect(one.ok && two.ok).toBe(true);
    expect(one.value).not.toBe(two.value);
    expect(isWorkerInstance(one.value) && isWorkerInstance(two.value)).toBe(true);
    expect(answer).not.toHaveBeenCalled();
  });
  it('gives the same worker the same proof until it stops, then a new one', async () => {
    const first = worker(), again = worker();
    const reg = registry({ 1: first });
    const { link: channel } = link(reg.value);
    channel.statusChanged(1, 'running');
    const proof = (await ask(first, 1)).value;
    expect((await ask(first, 1)).value).toBe(proof);
    channel.statusChanged(1, 'stopped');
    expect(isWorkerInstance(proof)).toBe(false);
    reg.value.getWorkerFromVersionID = id => (id === 4 ? again.value : undefined);
    channel.statusChanged(4, 'running');
    const next = (await ask(again, 4)).value;
    expect(next).not.toBe(proof);
    expect(isWorkerInstance(next)).toBe(true);
  });
  it('keeps the proof while a worker is only stopping, and releases every proof when the link closes', async () => {
    const w = worker();
    const { link: channel } = link(registry({ 1: w }).value);
    channel.statusChanged(1, 'running');
    const proof = (await ask(w, 1)).value;
    channel.statusChanged(1, 'stopping');
    expect(isWorkerInstance(proof)).toBe(true);
    channel.close();
    expect(isWorkerInstance(proof)).toBe(false);
  });
});
