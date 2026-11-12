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
  noteLimited(conversationId: string, observed: { retryAt?: number | null; at?: number } = {}): number {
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
    recordHistoryTelemetry('governor-limited', { at: now, conversationId });
    if (again) recordHistoryTelemetry('governor-limited-again', { at: now, conversationId });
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
  noteRecovered(conversationId: string): void {
    if (this.holds.delete(conversationId)) {
      this.stats.recovered++;
      recordHistoryTelemetry('governor-recovered', { at: this.now(), conversationId });
    }
    this.flights.delete(conversationId);
  }

  /** Forgets a chat that no longer exists as a wait subject. */
  forget(conversationId: string): void {
    this.holds.delete(conversationId);
    this.flights.delete(conversationId);
  }

  /**
   * Asks to start one history-triggering action for this chat. Single flight per chat, a hold
   * from an earlier limit, and the shared token bucket all apply. A granted admission must be
   * released (the token is spent either way: a read that fails still cost the server).
   */
  admit(conversationId: string): Admission {
    const now = this.now();
    this.refill(now);
    const hold = this.holdUntil(conversationId, now);
    if (hold !== null) {
      this.stats.deniedHold++;
      recordHistoryTelemetry('governor-denied-hold', { at: now, conversationId });
      return { ok: false, retryAt: hold, reason: 'hold' };
    }
    const started = this.flights.get(conversationId);
    if (started !== undefined && now - started < this.flightTtlMs) {
      this.stats.deniedInFlight++;
      recordHistoryTelemetry('governor-denied-in-flight', { at: now, conversationId });
      return { ok: false, retryAt: started + this.flightTtlMs, reason: 'in-flight' };
    }
    if (this.tokens < 1) {
      this.stats.deniedBucket++;
      recordHistoryTelemetry('governor-denied-bucket', { at: now, conversationId });
      return { ok: false, retryAt: this.refilledAt + this.refillMs, reason: 'bucket' };
    }
    this.tokens -= 1;
    this.flights.set(conversationId, now);
    this.stats.admitted++;
    recordHistoryTelemetry('governor-admitted', { at: now, conversationId });
    let released = false;
    return { ok: true, release: () => { if (!released) { released = true; if (this.flights.get(conversationId) === now) this.flights.delete(conversationId); } } };
  }

  counters(): GovernorCounters {
    return { ...this.stats, tracked: this.holds.size };
  }

  resetForTests(): void {
    this.holds.clear(); this.flights.clear();
    Object.keys(this.stats).forEach(key => { (this.stats as Record<string, number>)[key] = 0; });
    this.tokens = this.capacity; this.refilledAt = this.now();
  }
}

export const historyGovernor = new HistoryReadGovernor();
