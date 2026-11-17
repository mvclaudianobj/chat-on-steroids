/**
 * Global governor for everything that makes ChatGPT read a conversation's history.
 *
 * The reads themselves happen in the ChatGPT page (open, reload, Retry), so what this app can
 * govern is every action it triggers that causes one: opening a tab for a chat, reloading it,
 * probing it. Before this, each chat kept its own two-minute cadence, so a dozen limited chats
 * retried together and fed the very limit they were waiting out.
 *
 * One shared scheduler: single-flight per chat, a token bucket across chats, jittered exponential
 * backoff per chat (longer when the limit answers again after its wait) that always honours the
 * server's own wait, and counters for diagnostics. Clock and randomness are injected for tests.
 */
import { recordHistoryTelemetry } from './history-telemetry.js';
import type { ChatSlot } from '../shared/slots.js';

export type RecoveryPriority = 'coo' | 'cto' | 'employee' | 'worker';
export const PRIORITY_RANK: Record<RecoveryPriority, number> = { coo: 0, cto: 1, employee: 2, worker: 3 };

export interface GovernorOptions {
  now?: () => number;
  random?: () => number;
  /** Reads that may start together across every chat. */
  capacity?: number;
  /** Time to earn one more read. */
  refillMs?: number;
  /** A read that never reported back stops holding the chat's single flight after this long. */
  flightTtlMs?: number;
  /** Internal owner of telemetry for a per-slot child governor. */
  slot?: ChatSlot;
}

export type Admission =
  | { ok: true; release: () => void }
  | { ok: false; retryAt: number; reason: 'hold' | 'in-flight' | 'bucket' };

export interface GovernorCounters {
  admitted: number;
  deniedHold: number;
  deniedInFlight: number;
  deniedBucket: number;
  limited: number;
  limitedAgain: number;
  recovered: number;
  tracked: number;
}

export const HISTORY_BACKOFF_BASE_MS = 120_000;
export const HISTORY_BACKOFF_MAX_MS = 30 * 60_000;
export const HISTORY_STREAK_RESET_MS = 15 * 60_000;
/** Holds of different chats are kept at least this far apart, so they do not wake together. */
export const HISTORY_HOLD_SPREAD_MS = 20_000;

interface Streak { strikes: number; until: number; lastAt: number }

export class HistoryReadGovernor {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly capacity: number;
  private readonly refillMs: number;
  private readonly flightTtlMs: number;
  private readonly slot: ChatSlot;
  /** Slot 1 is this object: its original capacity 2 / refill 20s is untouched. */
  private readonly otherSlots = new Map<2 | 3, HistoryReadGovernor>();
  private readonly minuteReads = new Map<ChatSlot, number[]>();
  private readonly activeGlobal = new Map<string, number>();
  private tokens: number;
  private refilledAt: number;
  private readonly holds = new Map<string, Streak>();
  private readonly flights = new Map<string, number>();
  private readonly stats: Omit<GovernorCounters, 'tracked'> = {
    admitted: 0, deniedHold: 0, deniedInFlight: 0, deniedBucket: 0, limited: 0, limitedAgain: 0, recovered: 0
  };

  constructor(options: GovernorOptions = {}) {
    // Read the current clock at admission. Capturing Date.now itself bypasses
    // clocks installed after module initialization (notably bridge restart tests).
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.capacity = Math.max(1, options.capacity ?? 2);
    this.refillMs = Math.max(1, options.refillMs ?? 20_000);
    this.flightTtlMs = Math.max(1_000, options.flightTtlMs ?? 90_000);
    this.slot = options.slot ?? 1;
    this.tokens = this.capacity;
    this.refilledAt = this.now();
  }

  private refill(now: number): void {
    if (now < this.refilledAt) { this.refilledAt = now; return; }
    const earned = Math.floor((now - this.refilledAt) / this.refillMs);
    if (earned <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + earned);
    this.refilledAt += earned * this.refillMs;
  }

  /** The instant before which no history read may be started for this chat, if any. */
  holdUntil(conversationId: string, now = this.now()): number | null {
    const hold = this.holds.get(conversationId);
    if (!hold) return null;
    if (hold.until <= now) return null;
    return hold.until;
  }

  /**
   * A limit was observed for this chat. `retryAt` is the server's own wait when it gave one.
   * Returns the hold actually applied: never shorter than the server's wait, longer for each
   * limit that came back after its wait, jittered, and spread away from other chats' holds.
   */
  noteLimited(conversationId: string, observed: { retryAt?: number | null; at?: number } = {},
    slot: ChatSlot = this.slot): number {
    if (this.slot === 1 && slot !== 1) return this.child(slot).noteLimited(conversationId, observed);
    const now = observed.at ?? this.now();
    const prior = this.holds.get(conversationId);
    let strikes = 0;
    if (prior && now - prior.lastAt <= HISTORY_STREAK_RESET_MS) {
      // Only a limit seen after the previous hold ran out is a failed retry.
      strikes = now >= prior.until ? prior.strikes + 1 : prior.strikes;
    }
    if (prior && now < prior.until && strikes === prior.strikes) {
      // A replay of the notice that started this hold: it keeps the hold, extended only by a later server wait.
      const server = Number.isFinite(observed.retryAt) && observed.retryAt! > prior.until ? observed.retryAt! : 0;
      if (server) prior.until = this.spread(conversationId, server);
      prior.lastAt = now;
      return prior.until;
    }
    const again = strikes > 0;
    const exponential = Math.min(HISTORY_BACKOFF_MAX_MS, HISTORY_BACKOFF_BASE_MS * 2 ** Math.min(strikes, 8));
    const wait = again ? Math.round(exponential * 1.5) : HISTORY_BACKOFF_BASE_MS;
    const server = Number.isFinite(observed.retryAt) && observed.retryAt! > now ? observed.retryAt! : 0;
    // Jitter rides on top of the server's wait: it is a floor, never a target to hit exactly.
    const jitter = Math.round(this.random() * Math.min(60_000, 10_000 + strikes * 15_000));
    let until = (again ? Math.max(server, now + wait) : server || now + wait) + jitter;
    until = this.spread(conversationId, until);
    this.holds.set(conversationId, { strikes, until: Math.max(until, prior && strikes === prior.strikes ? prior.until : 0), lastAt: now });
    this.stats.limited++;
    if (again) this.stats.limitedAgain++;
    recordHistoryTelemetry('governor-limited', { at: now, conversationId, slot: this.slot });
    if (again) recordHistoryTelemetry('governor-limited-again', { at: now, conversationId, slot: this.slot });
    return this.holds.get(conversationId)!.until;
  }

  /** Pushes `until` later in small steps until no other chat is due within the spread window. */
  private spread(conversationId: string, until: number): number {
    for (let step = 0; step < 40; step++) {
      const clash = [...this.holds].some(([id, hold]) => id !== conversationId && Math.abs(hold.until - until) < HISTORY_HOLD_SPREAD_MS);
      if (!clash) break;
      until += HISTORY_HOLD_SPREAD_MS;
    }
    return until;
  }

  /** The chat read its history fine: the episode is over. */
  noteRecovered(conversationId: string, slot: ChatSlot = this.slot): void {
    if (this.slot === 1 && slot !== 1) { this.child(slot).noteRecovered(conversationId); return; }
    if (this.holds.delete(conversationId)) {
      this.stats.recovered++;
      recordHistoryTelemetry('governor-recovered', { at: this.now(), conversationId, slot: this.slot });
    }
    this.flights.delete(conversationId);
  }

  /** Forgets a chat that no longer exists as a wait subject. */
  forget(conversationId: string): void {
    this.holds.delete(conversationId);
    this.flights.delete(conversationId);
    if (this.slot === 1) {
      for (const governor of this.otherSlots.values()) governor.forget(conversationId);
      for (const key of this.activeGlobal.keys()) if (key.endsWith(':' + conversationId)) this.activeGlobal.delete(key);
    }
  }

  /**
   * Asks to start one history-triggering action for this chat. Single flight per chat, a hold
   * from an earlier limit, and the shared token bucket all apply. A granted admission must be
   * released (the token is spent either way: a read that fails still cost the server).
   */
  admit(conversationId: string, slot: ChatSlot = 1, perMinute?: number): Admission {
    if (this.slot === 1 && slot !== 1) {
      return this.slotAdmission(this.child(slot), conversationId, slot, perMinute);
    }
    if (this.slot === 1 && (perMinute !== undefined || this.otherSlots.size > 0))
      return this.slotAdmission(this, conversationId, 1, perMinute);
    return this.admitLegacy(conversationId);
  }

  private child(slot: 2 | 3): HistoryReadGovernor {
    let child = this.otherSlots.get(slot);
    if (!child) {
      child = new HistoryReadGovernor({ now: this.now, random: this.random, capacity: this.capacity,
        refillMs: this.refillMs, flightTtlMs: this.flightTtlMs, slot });
      this.otherSlots.set(slot, child);
    }
    return child;
  }

  private slotAdmission(child: HistoryReadGovernor, conversationId: string, slot: ChatSlot, perMinute?: number): Admission {
    const now = this.now();
    // Explicit per-slot rolling budget does not refill the legacy token bucket;
    // it is a separate ceiling. No account identity is inferred from slot.
    const budget = perMinute === undefined ? 120 : Math.max(1, Math.floor(perMinute));
    const recent = (this.minuteReads.get(slot) ?? []).filter(at => at > now - 60_000 && at <= now);
    this.minuteReads.set(slot, recent);
    if (recent.length >= budget) {
      child.stats.deniedBucket++;
      recordHistoryTelemetry('governor-denied-bucket', { at: now, conversationId, slot });
      return { ok: false, retryAt: recent[0]! + 60_000, reason: 'bucket' };
    }
    for (const [key, at] of this.activeGlobal) if (now - at >= this.flightTtlMs) this.activeGlobal.delete(key);
    const earlierLegacyStarts = this.slot === 1 ? [...this.flights].filter(([id, at]) =>
      now >= at && now - at < this.flightTtlMs && !this.activeGlobal.has('1:' + id))
      .map(([, at]) => at) : [];
    // Retain the old slot-1 behavior until multiple slots are used; in multi-slot
    // mode never multiply the number of concurrently running history reads.
    if (this.activeGlobal.size + earlierLegacyStarts.length >= this.capacity) {
      child.stats.deniedInFlight++;
      recordHistoryTelemetry('governor-denied-in-flight', { at: now, conversationId, slot });
      return { ok: false, retryAt: Math.min(...this.activeGlobal.values(),
        ...earlierLegacyStarts) + this.flightTtlMs, reason: 'in-flight' };
    }
    const admitted = child.admitLegacy(conversationId);
    if (!admitted.ok) return admitted;
    recent.push(now);
    const key = slot + ':' + conversationId;
    this.activeGlobal.set(key, now);
    return { ok: true, release: () => {
      admitted.release();
      if (this.activeGlobal.get(key) === now) this.activeGlobal.delete(key);
    } };
  }

  private admitLegacy(conversationId: string): Admission {
    const now = this.now();
    this.refill(now);
    const hold = this.holdUntil(conversationId, now);
    if (hold !== null) {
      this.stats.deniedHold++;
      recordHistoryTelemetry('governor-denied-hold', { at: now, conversationId, slot: this.slot });
      return { ok: false, retryAt: hold, reason: 'hold' };
    }
    const started = this.flights.get(conversationId);
    if (started !== undefined && now - started < this.flightTtlMs) {
      this.stats.deniedInFlight++;
      recordHistoryTelemetry('governor-denied-in-flight', { at: now, conversationId, slot: this.slot });
      return { ok: false, retryAt: started + this.flightTtlMs, reason: 'in-flight' };
    }
    if (this.tokens < 1) {
      this.stats.deniedBucket++;
      recordHistoryTelemetry('governor-denied-bucket', { at: now, conversationId, slot: this.slot });
      return { ok: false, retryAt: this.refilledAt + this.refillMs, reason: 'bucket' };
    }
    this.tokens -= 1;
    this.flights.set(conversationId, now);
    this.stats.admitted++;
    recordHistoryTelemetry('governor-admitted', { at: now, conversationId, slot: this.slot });
    let released = false;
    return { ok: true, release: () => { if (!released) { released = true; if (this.flights.get(conversationId) === now) this.flights.delete(conversationId); } } };
  }

  counters(): GovernorCounters {
    if (this.slot !== 1 || this.otherSlots.size === 0) return { ...this.stats, tracked: this.holds.size };
    const totals = { ...this.stats, tracked: this.holds.size };
    for (const governor of this.otherSlots.values()) {
      const counters = governor.counters();
      for (const key of Object.keys(totals) as (keyof GovernorCounters)[]) totals[key] += counters[key];
    }
    return totals;
  }

  /** Independent admissions, globally aggregated only by counters(). */
  countersBySlot(): Record<ChatSlot, GovernorCounters> {
    const own = { ...this.stats, tracked: this.holds.size };
    const zero = (): GovernorCounters => ({ admitted: 0, deniedHold: 0, deniedInFlight: 0,
      deniedBucket: 0, limited: 0, limitedAgain: 0, recovered: 0, tracked: 0 });
    return { 1: own, 2: this.otherSlots.get(2)?.counters() ?? zero(),
      3: this.otherSlots.get(3)?.counters() ?? zero() };
  }

  resetForTests(): void {
    this.holds.clear(); this.flights.clear();
    Object.keys(this.stats).forEach(key => { (this.stats as Record<string, number>)[key] = 0; });
    this.tokens = this.capacity; this.refilledAt = this.now();
    this.otherSlots.clear();
    this.minuteReads.clear();
    this.activeGlobal.clear();
  }
}

export const historyGovernor = new HistoryReadGovernor();
