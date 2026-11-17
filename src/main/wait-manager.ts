/**
 * Durable wait manager (HISTORY-THROTTLE): what happens to a chat whose history ChatGPT limited.
 *
 * The old recovery worked only while the chat's tab stayed open, so every limited chat kept its
 * page polling and retried on its own clock. Here the wait is a fact on disk instead:
 * {session, conversation, retryAfter, reason, priority}. The tab is closed (no polling, less load),
 * ONE global timer wakes the chat at retryAfter plus jitter, opens it in the BACKGROUND, probes
 * cheaply, and lets the pending step and the durable input queue go on. At most a couple of
 * chats wake together, most important first (COO > CTO > employees > workers).
 *
 * FAST PATH: when the wait is long (default 10 minutes) or the chat is high priority, the work
 * continues at once in a NEW chat from the brief the app writes itself, as one logical entry;
 * the limited chat is never asked for anything. Messages sent to a waiting chat stay in the
 * session's durable input queue, which the hold below keeps closed until the probe passes.
 *
 * Owner of: the wait records, the single timer, wake ordering/concurrency, the fast-path decision.
 * Not owner of: the browser, the continuation transaction, the brief (all injected as hooks).
 */
import { z } from 'zod';
import { readDurable, writeDurableNow } from './durable.js';
import { logInfo, logWarn } from './logger.js';
import { PRIORITY_RANK, historyGovernor, type HistoryReadGovernor, type RecoveryPriority } from './history-governor.js';
import type { ChatSlot } from '../shared/slots.js';

export const WAITS_STATE = 'history-waits';
export const FAST_PATH_AFTER_MS = 10 * 60_000;
export const WAKE_JITTER_MS = 20_000;
export const MAX_CONCURRENT_WAKES = 2;
/** Failed wakes (limited again, tab never opened) before the work moves to a new chat. */
export const MAX_WAKE_FAILURES = 3;
/** One fast path per wait, plus one retry: a stuck brief never loops. */
export const MAX_FAST_PATH_ATTEMPTS = 2;
const MAX_ENTRIES = 200;

export const PRIORITIES = ['coo', 'cto', 'employee', 'worker'] as const;

const entrySchema = z.object({
  sessionId: z.string().min(1).max(80),
  /** Durable owner slot; old waits written before slots are slot 1. */
  slot: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(1),
  conversationId: z.string().min(1).max(160),
  retryAfter: z.number(),
  wakeAt: z.number(),
  reason: z.string().max(160),
  priority: z.enum(PRIORITIES),
  createdAt: z.number(),
  failures: z.number().int().nonnegative().default(0),
  fastPathAttempts: z.number().int().nonnegative().default(0),
  state: z.enum(['waiting', 'waking', 'fast-path']).default('waiting')
}).strict();
export type WaitEntry = z.infer<typeof entrySchema>;
const snapshotSchema = z.object({ version: z.literal(1), entries: z.array(entrySchema).max(MAX_ENTRIES) }).strict();

export type ProbeResult = 'ok' | 'limited' | 'missing';
export type WaitNotice =
  | { kind: 'waiting'; until: number }
  | { kind: 'resumed' }
  | { kind: 'fast-path'; reason: 'long-wait' | 'priority' | 'user' | 'failed-wakes' | 'missing' }
  | { kind: 'fast-path-failed' };

export interface WaitHooks {
  /** The session still has this chat as its current one. */
  current(sessionId: string, conversationId: string): Promise<boolean>;
  /** Rechecks the exact stored owner slot before initiating any browser work. */
  slotAvailable?(sessionId: string, slot: ChatSlot): Promise<boolean>;
  /** Configuration only. The governor owns the sole admission and spending. */
  slotHistoryBudgetPerMinute?(slot: ChatSlot): number | null | undefined;
  /** Releases the chat's tab (and its polling). */
  closeTab(conversationId: string): Promise<void>;
  /** Opens the chat in the background, no focus steal. False when no tab could be opened. */
  openBackground(conversationId: string, entry: WaitEntry): Promise<boolean>;
  /** A cheap read: can the page get the history now? `since` is when the wake began. */
  probe(conversationId: string, since: number): Promise<ProbeResult>;
  /** Lets the pending step and the durable input queue go on. */
  resume(sessionId: string, conversationId: string): Promise<void>;
  /**
   * Continues in a new chat from the app's own brief. True once one continuation is open for the
   * session (including one another path already opened); `busy` when a turn or tool is running
   * (try again later, no attempt is spent); false when it could not be opened.
   */
  fastPath(sessionId: string, conversationId: string, why: string): Promise<boolean | 'busy'>;
  notice(sessionId: string, notice: WaitNotice): Promise<void>;
}

export interface WaitManagerOptions {
  now?: () => number;
  random?: () => number;
  governor?: HistoryReadGovernor;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  fastPathAfterMs?: number;
  maxConcurrentWakes?: number;
}

export interface WaitCounters {
  entered: number; wakes: number; resumed: number; wakeFailures: number; fastPaths: number; fastPathFailures: number;
  meanWaitMs: number; waiting: number;
}

const keyOf = (sessionId: string): string => sessionId;
const hasPriorityFastPath = (priority: RecoveryPriority): boolean => priority === 'coo' || priority === 'cto';

export class WaitManager {
  private hooks: WaitHooks | null = null;
  private readonly entries = new Map<string, WaitEntry>();
  private readonly fastPathFlights = new Set<string>();
  private timer: unknown = null;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly governor: HistoryReadGovernor;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancel: (handle: unknown) => void;
  private readonly fastPathAfterMs: number;
  private readonly maxConcurrent: number;
  private stats = { entered: 0, wakes: 0, resumed: 0, wakeFailures: 0, fastPaths: 0, fastPathFailures: 0, waitMs: 0 };
  private readonly bySlot = new Map<ChatSlot, { entered: number; wakes: number; fastPaths: number; wakeFailures: number }>();

  private slotStats(slot: ChatSlot): { entered: number; wakes: number; fastPaths: number; wakeFailures: number } {
    let stats = this.bySlot.get(slot);
    if (!stats) { stats = { entered: 0, wakes: 0, fastPaths: 0, wakeFailures: 0 }; this.bySlot.set(slot, stats); }
    return stats;
  }

  constructor(options: WaitManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.governor = options.governor ?? historyGovernor;
    this.schedule = options.schedule ?? ((fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; });
    this.cancel = options.cancel ?? (h => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.fastPathAfterMs = options.fastPathAfterMs ?? FAST_PATH_AFTER_MS;
    this.maxConcurrent = Math.max(1, options.maxConcurrentWakes ?? MAX_CONCURRENT_WAKES);
  }

  configure(hooks: WaitHooks): void { this.hooks = hooks; }

  /** Who hears about a limit the bridge observed (installed by recovery-coordinator.ts). */
  private limitHandler: ((conversationId: string, until: number) => void) | null = null;
  onLimit(handler: ((conversationId: string, until: number) => void) | null): void { this.limitHandler = handler; }
  noteLimit(conversationId: string, until: number): void {
    try { this.limitHandler?.(conversationId, until); }
    catch (err) { logWarn(`wait-manager: limit handler failed — ${err instanceof Error ? err.message : String(err)}`); }
  }

  private snapshot(): z.infer<typeof snapshotSchema> {
    return { version: 1, entries: [...this.entries.values()].slice(-MAX_ENTRIES) };
  }
  private async persist(): Promise<void> { await writeDurableNow(WAITS_STATE, this.snapshot()); }

  /** After a restart: every wait survives, waking and fast-path states fall back to waiting. */
  async restore(): Promise<void> {
    const parsed = snapshotSchema.safeParse(await readDurable(WAITS_STATE));
    if (!parsed.success) return;
    this.entries.clear();
    for (const entry of parsed.data.entries) this.entries.set(keyOf(entry.sessionId), { ...entry, state: 'waiting' });
    this.arm();
  }

  list(): WaitEntry[] { return [...this.entries.values()].map(entry => ({ ...entry })); }
  waitFor(sessionId: string): WaitEntry | null { const e = this.entries.get(keyOf(sessionId)); return e ? { ...e } : null; }
  isWaiting(conversationId: string): boolean {
    return [...this.entries.values()].some(entry => entry.conversationId === conversationId);
  }
  /** Conversations whose tab should be closed and whose input must not be delivered yet. */
  waitingConversations(): string[] { return [...this.entries.values()].filter(entry => entry.state === 'waiting').map(entry => entry.conversationId); }

  /**
   * The deadline the rest of the app must treat as a history hold for this chat: the wake time,
   * and a rolling minute while it is due but not yet woken, so nothing types into it meanwhile.
   */
  heldUntil(conversationId: string, now = this.now(), openWhileWaking = false): number | null {
    const entry = [...this.entries.values()].find(row => row.conversationId === conversationId);
    if (!entry) return null;
    // The wake itself is a page action: recovery checks do not hold it back (messages still wait).
    if (openWhileWaking && entry.state === 'waking') return null;
    return entry.wakeAt > now ? entry.wakeAt : now + 60_000;
  }

  counters(): WaitCounters {
    return {
      entered: this.stats.entered, wakes: this.stats.wakes, resumed: this.stats.resumed,
      wakeFailures: this.stats.wakeFailures, fastPaths: this.stats.fastPaths, fastPathFailures: this.stats.fastPathFailures,
      meanWaitMs: this.stats.resumed ? Math.round(this.stats.waitMs / this.stats.resumed) : 0,
      waiting: this.entries.size
    };
  }
  /** Supplemental slot counters; existing global counters retain their meaning. */
  countersBySlot(): Record<ChatSlot, { entered: number; wakes: number; fastPaths: number; wakeFailures: number; waiting: number }> {
    return Object.fromEntries(([1, 2, 3] as const).map(slot => [slot, {
      ...this.slotStats(slot), waiting: [...this.entries.values()].filter(entry => entry.slot === slot).length
    }])) as ReturnType<WaitManager['countersBySlot']>;
  }

  /** A chat's history was limited until `retryAfter`. Idempotent for the same session and chat. */
  async enterWait(input: {
    sessionId: string; conversationId: string; retryAfter: number; reason: string; priority: RecoveryPriority;
    slot?: ChatSlot;
  }): Promise<WaitEntry> {
    const now = this.now();
    const existing = this.entries.get(keyOf(input.sessionId));
    if (existing && existing.conversationId === input.conversationId) {
      if (existing.slot !== (input.slot ?? 1)) return { ...existing }; // Never silently move an in-flight wait.
      if (input.retryAfter > existing.retryAfter) {
        existing.retryAfter = input.retryAfter;
        existing.wakeAt = this.wakeTime(input.retryAfter, input.conversationId);
        if (existing.state === 'waking') existing.state = 'waiting';
        await this.persist();
        this.arm();
      }
      return { ...existing };
    }
    const retryAfter = Math.max(input.retryAfter, now);
    const entry: WaitEntry = {
      sessionId: input.sessionId, slot: input.slot ?? 1, conversationId: input.conversationId, retryAfter,
      wakeAt: this.wakeTime(retryAfter, input.conversationId), reason: input.reason.slice(0, 160),
      priority: input.priority, createdAt: now, failures: 0, fastPathAttempts: 0, state: 'waiting'
    };
    this.entries.set(keyOf(entry.sessionId), entry);
    this.stats.entered++;
    this.slotStats(entry.slot).entered++;
    await this.persist();
    logInfo(`wait-manager: ${entry.conversationId} waits until ${new Date(entry.wakeAt).toISOString()} (${entry.priority}, ${entry.reason})`);
    await this.say(entry, { kind: 'waiting', until: entry.wakeAt });
    await this.closeTab(entry);
    const why = this.fastPathReason(entry);
    if (why) await this.runFastPath(entry, why);
    this.arm();
    return { ...entry };
  }

  /** The "continue now in a new chat" button. */
  async continueNow(sessionId: string): Promise<boolean> {
    const entry = this.entries.get(keyOf(sessionId));
    if (!entry) return false;
    return this.runFastPath(entry, 'user');
  }

  /** The session left this chat (or ended): its wait means nothing any more. */
  async forgetSession(sessionId: string): Promise<void> {
    if (this.entries.delete(keyOf(sessionId))) { await this.persist(); this.arm(); }
  }

  private wakeTime(retryAfter: number, conversationId: string): number {
    const hold = this.governor.holdUntil(conversationId) ?? 0;
    return Math.max(retryAfter, hold) + Math.round(this.random() * WAKE_JITTER_MS);
  }

  private fastPathReason(entry: WaitEntry): 'priority' | 'long-wait' | null {
    if (hasPriorityFastPath(entry.priority)) return 'priority';
    return entry.wakeAt - this.now() > this.fastPathAfterMs ? 'long-wait' : null;
  }

  private async say(entry: WaitEntry, notice: WaitNotice): Promise<void> {
    try { await this.hooks?.notice(entry.sessionId, notice); }
    catch (err) { logWarn(`wait-manager: notice failed — ${err instanceof Error ? err.message : String(err)}`); }
  }
  private async closeTab(entry: WaitEntry): Promise<void> {
    try { await this.hooks?.closeTab(entry.conversationId); }
    catch (err) { logWarn(`wait-manager: could not release the tab of ${entry.conversationId} — ${err instanceof Error ? err.message : String(err)}`); }
  }

  /** One fast path per session at a time; a stuck one is retried once, never in a loop. */
  private async runFastPath(entry: WaitEntry, why: 'priority' | 'long-wait' | 'user' | 'failed-wakes' | 'missing'): Promise<boolean> {
    const hooks = this.hooks;
    if (!hooks || this.fastPathFlights.has(entry.sessionId)) return false;
    if (hooks.slotAvailable && !await hooks.slotAvailable(entry.sessionId, entry.slot)) return false;
    if (why !== 'user' && entry.fastPathAttempts >= MAX_FAST_PATH_ATTEMPTS) return false;
    this.fastPathFlights.add(entry.sessionId);
    entry.fastPathAttempts++;
    entry.state = 'fast-path';
    try {
      await this.persist();
      if (!await hooks.current(entry.sessionId, entry.conversationId)) {
        this.entries.delete(keyOf(entry.sessionId)); await this.persist(); return false;
      }
      const opened = await hooks.fastPath(entry.sessionId, entry.conversationId, why);
      if (opened === 'busy') {
        // A running turn is not a failure and costs no attempt: the wake or the button asks again.
        entry.fastPathAttempts = Math.max(0, entry.fastPathAttempts - 1);
        entry.state = 'waiting';
        await this.persist();
        return false;
      }
      if (!opened) throw new Error('the continuation was not opened');
      this.stats.fastPaths++;
    this.slotStats(entry.slot).fastPaths++;
      this.entries.delete(keyOf(entry.sessionId));
      this.governor.forget(entry.conversationId);
      await this.persist();
      await this.say(entry, { kind: 'fast-path', reason: why });
      return true;
    } catch (err) {
      this.stats.fastPathFailures++;
      logWarn(`wait-manager: fast path of ${entry.conversationId} failed — ${err instanceof Error ? err.message : String(err)}`);
      if (this.entries.get(keyOf(entry.sessionId)) === entry) {
        entry.state = 'waiting';
        await this.persist().catch(() => undefined);
        await this.say(entry, { kind: 'fast-path-failed' });
      }
      return false;
    } finally {
      this.fastPathFlights.delete(entry.sessionId);
      this.arm();
    }
  }

  private arm(): void {
    if (this.timer !== null) { this.cancel(this.timer); this.timer = null; }
    const waiting = [...this.entries.values()].filter(entry => entry.state === 'waiting');
    if (!waiting.length) return;
    const at = Math.min(...waiting.map(entry => entry.wakeAt));
    this.timer = this.schedule(() => { this.timer = null; void this.tick(); }, Math.max(0, at - this.now()));
  }

  /** Wakes the due chats, most important first, at most `maxConcurrent` at once. */
  async tick(): Promise<void> {
    const now = this.now();
    const active = [...this.entries.values()].filter(entry => entry.state === 'waking').length;
    const due = [...this.entries.values()]
      .filter(entry => entry.state === 'waiting' && entry.wakeAt <= now)
      .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.wakeAt - b.wakeAt);
    const slots = Math.max(0, this.maxConcurrent - active);
    const picked = due.slice(0, slots);
    for (const entry of picked) entry.state = 'waking';
    if (picked.length) await this.persist().catch(() => undefined);
    await Promise.all(picked.map(entry => this.wake(entry)));
    this.arm();
    // Chats still due (more than the slots) go on right behind the ones that finished.
    if ([...this.entries.values()].some(entry => entry.state === 'waiting' && entry.wakeAt <= this.now()) && picked.length) await this.tick();
  }

  private async wake(entry: WaitEntry): Promise<void> {
    const hooks = this.hooks;
    if (!hooks) { entry.state = 'waiting'; return; }
    if (hooks.slotAvailable && !await hooks.slotAvailable(entry.sessionId, entry.slot)) {
      // Disconnected slot: no history read or browser launch may be attempted.
      // The durable wait stays and can be replayed when its own browser returns.
      entry.state = 'waiting';
      entry.wakeAt = this.now() + 60_000;
      await this.persist().catch(() => undefined);
      return;
    }
    const slotBudget = hooks.slotHistoryBudgetPerMinute?.(entry.slot);
    if (slotBudget === null) {
      entry.state = 'waiting';
      entry.wakeAt = this.now() + 60_000;
      await this.persist().catch(() => undefined);
      return;
    }
    const admission = slotBudget === undefined
      ? this.governor.admit(entry.conversationId)
      : this.governor.admit(entry.conversationId, entry.slot, slotBudget);
    if (!admission.ok) {
      // The governor holds it (shared bucket, single flight or a newer limit): later, not now.
      entry.wakeAt = Math.max(admission.retryAt, this.now() + 1_000) + Math.round(this.random() * WAKE_JITTER_MS);
      entry.state = 'waiting';
      await this.persist().catch(() => undefined);
      return;
    }
    this.stats.wakes++;
    this.slotStats(entry.slot).wakes++;
    try {
      if (!await hooks.current(entry.sessionId, entry.conversationId)) {
        this.entries.delete(keyOf(entry.sessionId)); this.governor.forget(entry.conversationId);
        await this.persist().catch(() => undefined);
        return;
      }
      const started = this.now();
      const opened = await hooks.openBackground(entry.conversationId, { ...entry });
      const result: ProbeResult = opened ? await hooks.probe(entry.conversationId, started) : 'missing';
      if (result === 'ok') {
        this.governor.noteRecovered(entry.conversationId, entry.slot);
        await hooks.resume(entry.sessionId, entry.conversationId);
        this.stats.resumed++;
        this.stats.waitMs += Math.max(0, this.now() - entry.createdAt);
        this.entries.delete(keyOf(entry.sessionId));
        await this.persist().catch(() => undefined);
        await this.say(entry, { kind: 'resumed' });
        return;
      }
      entry.failures++;
      this.stats.wakeFailures++;
      this.slotStats(entry.slot).wakeFailures++;
      const until = result === 'limited' ? this.governor.noteLimited(entry.conversationId, {}, entry.slot) : this.now() + 60_000;
      entry.retryAfter = until;
      entry.wakeAt = this.wakeTime(until, entry.conversationId);
      entry.state = 'waiting';
      await this.persist().catch(() => undefined);
      await this.closeTab(entry);
      const why = result === 'missing' ? 'missing' as const
        : entry.failures >= MAX_WAKE_FAILURES ? 'failed-wakes' as const : this.fastPathReason(entry);
      if (why) await this.runFastPath(entry, why);
    } catch (err) {
      entry.failures++;
      this.stats.wakeFailures++;
      this.slotStats(entry.slot).wakeFailures++;
      entry.wakeAt = this.now() + 60_000;
      entry.state = 'waiting';
      logWarn(`wait-manager: wake of ${entry.conversationId} failed — ${err instanceof Error ? err.message : String(err)}`);
      await this.persist().catch(() => undefined);
    } finally {
      admission.release();
    }
  }

  stop(): void { if (this.timer !== null) { this.cancel(this.timer); this.timer = null; } }
  resetForTests(): void { this.stop(); this.entries.clear(); this.fastPathFlights.clear(); this.hooks = null; this.bySlot.clear(); this.stats = { entered: 0, wakes: 0, resumed: 0, wakeFailures: 0, fastPaths: 0, fastPathFailures: 0, waitMs: 0 }; }
}

export const waitManager = new WaitManager();
