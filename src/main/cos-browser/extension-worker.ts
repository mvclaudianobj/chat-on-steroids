/**
 * The app's link to the companion extension's service worker inside the CoS browser.
 *
 * Three Chrome behaviours the companion depends on are not Electron's, and this module supplies
 * them:
 *   · Chrome keeps an extension worker alive while its WebSocket is active. The companion's wake
 *     channel is such a socket, but Electron stops an idle worker after 30 seconds anyway, which
 *     closed that channel and left new chats waiting. The link holds every running worker alive
 *     and starts a stopped one again.
 *   · Chrome wakes a stopped worker to deliver its events. The link queues events while no worker
 *     can take them, starts one, and delivers in order once its script has run (only then do its
 *     listeners exist).
 *   · Chrome fires `runtime.onStartup` when the browser starts; the host sends it through here.
 *
 * Nothing here imports Electron: the worker and its registry are the small interfaces below.
 */

import { WORKER_INSTANCE_CALL, mintWorkerInstance, releaseWorkerInstance } from './worker-instance.js';

export interface WorkerLike {
  readonly scope: string;
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
  startTask(): { end(): void };
  readonly ipc: {
    handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
    removeHandler(channel: string): void;
  };
}

export interface WorkerRegistry {
  getWorkerFromVersionID(versionId: number): WorkerLike | undefined;
  getAllRunning(): Record<number, unknown>;
  startWorkerForScope(scope: string): Promise<unknown>;
}

/** Proof carried by this host's currently elected, scope-checked Electron worker. */
export interface NativeWorkerOrigin {
  readonly versionId: number;
  readonly incarnation: number;
  readonly isCurrent: () => boolean;
  readonly refusalReason: () => string | null;
}

export type WorkerStatus = 'starting' | 'running' | 'stopping' | 'stopped';

export const EVENT_CHANNEL = 'cos-browser:event';
export const API_CHANNEL = 'cos-browser:api';
/** Events waiting for a worker. A worker that never comes back must not grow memory without bound. */
export const PENDING_EVENT_LIMIT = 1000;
const WAKE_RETRY_MS = 1000;
const ATTACH_RETRY_MS = 50;
const MAX_ATTACH_RETRIES = 40;

export class ExtensionWorkerLink {
  private readonly workers = new Map<number, WorkerLike>();
  private readonly ready = new Set<number>();
  private readonly keepAlive = new Map<number, { end(): void }>();
  /** The proof each linked worker holds that its polls come from the app's own browser (#2356). */
  private readonly instances = new Map<number, string>();
  private readonly pending: Array<[string, unknown[]]> = [];
  private dropped = 0;
  private closed = false;
  private newestVersionId: number | null = null;
  private boundVersionId: number | null = null;
  private lastIncarnation = 0;
  private readonly incarnations = new Map<number, number>();
  private readonly stopping = new Set<number>();
  private readonly awaitingReplacement = new Set<number>();
  private readonly attachRetryTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly attachRetryAttempts = new Map<number, number>();

  constructor(
    private readonly registry: WorkerRegistry,
    /** `chrome-extension://<id>/`: only this extension's worker is ever linked. */
    private readonly scope: string,
    private readonly answer: (name: string, args: unknown, origin: NativeWorkerOrigin) => Promise<unknown>,
    private readonly warn: (message: string) => void,
    /** Electron Session object, never supplied by the HTTP companion or renderer. */
    private readonly partitionSession: unknown,
    /** Rotation immediately revokes any proof the old HTTP worker still holds. */
    private readonly onNewWorker?: () => void
  ) {
    for (const versionId of Object.keys(registry.getAllRunning())) this.statusChanged(Number(versionId), 'running');
  }

  statusChanged(versionId: number, status: WorkerStatus): void {
    if (this.closed) return;
    if (status === 'starting' || status === 'running') {
      this.stopping.delete(versionId);
      if (!this.awaitingReplacement.has(versionId) && status === 'starting' &&
          this.newestVersionId === versionId && this.workers.has(versionId)) {
        // Same-version restarts can announce `starting` before Electron swaps
        // the registry object. The old handler must not renew its own proof.
        this.awaitingReplacement.add(versionId);
        this.boundVersionId = null;
        this.onNewWorker?.();
      }
      // Revoke the previous proof as soon as Electron announces a successor,
      // even if its ServiceWorkerMain object is not yet in the registry.
      if (this.newestVersionId === null || versionId > this.newestVersionId) {
        this.newestVersionId = versionId;
        this.boundVersionId = null;
        this.onNewWorker?.();
      }
      this.attach(versionId, status === 'running');
      return;
    }
    this.clearAttachRetry(versionId);
    this.stopping.add(versionId);
    if (status === 'stopped') this.awaitingReplacement.delete(versionId);
    // A stopping worker takes no more events; it stays linked until it has stopped.
    this.ready.delete(versionId);
    if (this.boundVersionId === versionId) {
      this.boundVersionId = null;
      this.onNewWorker?.();
    }
    this.keepAlive.delete(versionId);
    if (status === 'stopping') return;
    // A running browser keeps its extension running.
    this.releaseInstance(versionId);
    if (this.workers.delete(versionId)) this.wake();
  }

  /** Activation follows a successful IPC binding, never a worker status or HTTP heartbeat. */
  authorize(versionId: number): void {
    if (this.closed || this.newestVersionId !== versionId ||
        !this.workers.has(versionId)) return;
    this.boundVersionId = versionId;
    // A newer worker's lifecycle event revokes old authority immediately, but its browserId
    // has not yet passed the partition-owned app.slotBinding proof. Keep the old worker linked
    // until that proof succeeds so there is no split-brain gap (and no premature shutdown when
    // the successor cannot bind). authorize() is called only after that native bind is accepted.
    this.retireOlderWorkers(versionId);
    this.flush();
  }

  /** Delivers an extension event now, or as soon as a worker can take it. */
  send(name: string, args: unknown[]): void {
    if (this.closed) return;
    const live = this.live();
    if (live.length > 0 && this.pending.length === 0) {
      for (const worker of live) worker.send(EVENT_CHANNEL, name, args);
      return;
    }
    if (this.pending.length < PENDING_EVENT_LIMIT) this.pending.push([name, args]);
    else if (this.dropped++ === 0) this.warn(`cos browser: the extension worker is not taking events; dropping ${name} and later ones until it does`);
    if (this.workers.size === 0) this.wake();
  }

  /** Releases every worker the link holds alive. The browser is stopping. */
  close(): void {
    this.closed = true;
    for (const task of this.keepAlive.values()) {
      try { task.end(); } catch { /* the worker is already gone */ }
    }
    this.keepAlive.clear();
    for (const versionId of [...this.instances.keys()]) this.releaseInstance(versionId);
    this.workers.clear();
    this.ready.clear();
    this.boundVersionId = null;
    this.incarnations.clear();
    this.stopping.clear();
    this.awaitingReplacement.clear();
    for (const timer of this.attachRetryTimers.values()) clearTimeout(timer);
    this.attachRetryTimers.clear();
    this.attachRetryAttempts.clear();
    this.pending.length = 0;
  }

  private attach(versionId: number, running: boolean): void {
    // A delayed Chromium status event for a retired generation must never
    // reinstall its IPC handler after its successor has taken ownership.
    if (this.newestVersionId !== null && versionId < this.newestVersionId) {
      this.retireWorker(versionId);
      return;
    }
    const worker = this.registry.getWorkerFromVersionID(versionId);
    if (!worker) {
      if (running && !this.stopping.has(versionId) &&
          (this.newestVersionId === null || versionId >= this.newestVersionId)) this.retryAttach(versionId);
      return;
    }
    if (worker.isDestroyed() || worker.scope !== this.scope) {
      this.clearAttachRetry(versionId);
      return;
    }
    const previousWorker = this.workers.get(versionId);
    if (this.awaitingReplacement.has(versionId) && worker === previousWorker) {
      if (running) this.retryAttach(versionId);
      return;
    }
    this.clearAttachRetry(versionId);
    if (worker !== previousWorker) this.awaitingReplacement.delete(versionId);
    const replacement = this.workers.get(versionId) !== worker;
    if (this.newestVersionId === null || versionId > this.newestVersionId ||
        (versionId === this.newestVersionId && replacement && this.boundVersionId === versionId)) {
      this.newestVersionId = versionId;
      this.boundVersionId = null;
      this.onNewWorker?.();
    }
    if (replacement) {
      this.incarnations.set(versionId, ++this.lastIncarnation);
      this.workers.set(versionId, worker);
      const incarnation = this.incarnations.get(versionId)!;
      // A worker that outlived an earlier link still holds that link's handler.
      worker.ipc.removeHandler(API_CHANNEL);
      // A different worker object is a different instance: retire its previous HTTP proof.
      this.releaseInstance(versionId);
      const instance = mintWorkerInstance();
      this.instances.set(versionId, instance);
      worker.ipc.handle(API_CHANNEL, (event, name, args) => {
        const refusalReason = (): string | null => {
          const origin = event as { type?: unknown; versionId?: unknown; serviceWorker?: unknown; session?: unknown } | null;
          if (!origin) return 'ipc-event-missing';
          if (origin.type !== 'service-worker') return 'ipc-event-not-service-worker';
          if (origin.versionId !== versionId) return 'worker-version-mismatch';
          if (origin.serviceWorker !== worker) return 'worker-object-mismatch';
          if (origin.session !== this.partitionSession) return 'partition-session-mismatch';
          if (this.closed) return 'worker-link-closed';
          if (this.stopping.has(versionId)) return 'worker-stopping';
          if (this.awaitingReplacement.has(versionId)) return 'worker-replacement-pending';
          if (this.newestVersionId !== versionId) return 'worker-not-current';
          if (this.workers.get(versionId) !== worker || this.incarnations.get(versionId) !== incarnation) return 'worker-incarnation-mismatch';
          if (this.registry.getWorkerFromVersionID(versionId) !== worker) return 'worker-registry-mismatch';
          if (worker.scope !== this.scope) return 'worker-scope-mismatch';
          if (worker.isDestroyed()) return 'worker-destroyed';
          return null;
        };
        if (name === WORKER_INSTANCE_CALL) return refusalReason() === null ? { ok: true, value: instance } : { ok: false };
        const origin: NativeWorkerOrigin = { versionId, incarnation, refusalReason, isCurrent: () => refusalReason() === null };
        return this.answer(String(name), args, origin);
      });
    }
    if (!running) return;
    if (!this.keepAlive.has(versionId)) {
      try { this.keepAlive.set(versionId, worker.startTask()); }
      catch (error) { this.warn(`cos browser: could not keep the extension worker alive: ${error instanceof Error ? error.message : String(error)}`); }
    }
    this.ready.add(versionId);
    this.flush();
  }

  private retryAttach(versionId: number): void {
    if (this.attachRetryTimers.has(versionId)) return;
    const attempt = (this.attachRetryAttempts.get(versionId) ?? 0) + 1;
    if (attempt > MAX_ATTACH_RETRIES) {
      this.attachRetryAttempts.delete(versionId);
      this.warn(`cos browser: service worker version ${versionId} stayed unavailable in the Electron registry after ${MAX_ATTACH_RETRIES} attach retries`);
      return;
    }
    this.attachRetryAttempts.set(versionId, attempt);
    const timer = setTimeout(() => {
      this.attachRetryTimers.delete(versionId);
      if (this.closed || this.stopping.has(versionId) || this.newestVersionId !== versionId) return;
      this.attach(versionId, true);
    }, ATTACH_RETRY_MS);
    this.attachRetryTimers.set(versionId, timer);
  }

  private clearAttachRetry(versionId: number): void {
    const timer = this.attachRetryTimers.get(versionId);
    if (timer) clearTimeout(timer);
    this.attachRetryTimers.delete(versionId);
    this.attachRetryAttempts.delete(versionId);
  }

  /** The old extension worker must stop its HTTP polling as well as lose IPC custody. */
  private retireOlderWorkers(successorVersionId: number): void {
    for (const versionId of this.workers.keys())
      if (versionId < successorVersionId) this.retireWorker(versionId, successorVersionId);
  }

  private retireWorker(versionId: number, successorVersionId?: number): void {
    this.clearAttachRetry(versionId);
    this.ready.delete(versionId);
    this.stopping.add(versionId);
    const worker = this.workers.get(versionId);
    if (worker && !worker.isDestroyed()) {
      if (successorVersionId !== undefined) {
        // Give the extension a final, one-way notice to close its wake socket
        // and terminate this exact service-worker incarnation.
        worker.send(EVENT_CHANNEL, 'cos.workerReplaced', [successorVersionId]);
      }
      worker.ipc.removeHandler(API_CHANNEL);
    }
    try { this.keepAlive.get(versionId)?.end(); } catch { /* worker already stopped */ }
    this.keepAlive.delete(versionId);
    this.releaseInstance(versionId);
    this.workers.delete(versionId);
    this.incarnations.delete(versionId);
    this.awaitingReplacement.delete(versionId);
  }

  private releaseInstance(versionId: number): void {
    const instance = this.instances.get(versionId);
    if (instance === undefined) return;
    this.instances.delete(versionId);
    releaseWorkerInstance(instance);
  }

  private live(): WorkerLike[] {
    // Never fan an event out to two generations of the same extension. The
    // older worker can have the identical persisted browserId and live tabs.
    const versionId = this.newestVersionId;
    if (versionId === null || this.boundVersionId !== versionId || !this.ready.has(versionId)) return [];
    const worker = this.workers.get(versionId);
    return worker && !worker.isDestroyed() ? [worker] : [];
  }

  private flush(): void {
    const live = this.live();
    if (live.length === 0 || this.pending.length === 0) return;
    if (this.dropped > 0) { this.warn(`cos browser: the extension worker is back; ${this.dropped} event(s) were dropped meanwhile`); this.dropped = 0; }
    for (const [name, args] of this.pending.splice(0)) for (const worker of live) worker.send(EVENT_CHANNEL, name, args);
  }

  /**
   * Starts the worker. A start that races Electron's own (right after the extension loads) is
   * refused although a worker is on its way, so a refusal only counts once a second attempt,
   * made while still no worker has appeared, fails too.
   */
  private wake(retried = false): void {
    void this.registry.startWorkerForScope(this.scope).catch(error => {
      if (this.closed || this.workers.size > 0) return;
      if (!retried) { setTimeout(() => { if (!this.closed && this.workers.size === 0) this.wake(true); }, WAKE_RETRY_MS); return; }
      this.warn(`cos browser: could not start the extension worker: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}
