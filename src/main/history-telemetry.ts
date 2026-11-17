/**
 * Bounded, in-process measurements for history recovery. This records observations made by the
 * existing owners; it does not admit work, schedule retries or decide which page to open.
 * Conversation and browser ids stay in memory only so a diagnostics snapshot can count distinct
 * sources without publishing their identities.
 */
import type { ChatSlot } from '../shared/slots.js';
export type HistoryTelemetryKind =
  | 'governor-admitted'
  | 'governor-denied-hold'
  | 'governor-denied-in-flight'
  | 'governor-denied-bucket'
  | 'governor-limited'
  | 'governor-limited-again'
  | 'governor-recovered'
  | 'provider-limit-observed'
  | 'resume-opening-failed'
  | 'resume-abandoned';

export interface HistoryTelemetryDetails {
  slot?: ChatSlot;
  /** Opaque in-memory idempotency key; never appears in snapshots or logs. */
  eventKey?: string;
  at?: number;
  conversationId?: string | null;
  /** Random extension installation id. It does not identify a ChatGPT account. */
  browserId?: string | null;
  browserKind?: 'embedded' | 'external' | 'unknown';
  /** Only supplied when the event owner has an exact browser window id. */
  windowId?: number | null;
  retryAtObserved?: boolean;
}

export interface HistoryTelemetryWindow {
  minutes: 1 | 5 | 15 | 60;
  governor: {
    admitted: number;
    deniedHold: number;
    deniedInFlight: number;
    deniedBucket: number;
    limited: number;
    limitedAgain: number;
    recovered: number;
    distinctConversations: number;
  };
  provider: {
    limitNotices: number;
    retryAtObserved: number;
    distinctConversations: number;
    conversationUnknownEvents: number;
    browserKnownEvents: number;
    distinctBrowserInstallations: number;
    embeddedBrowserEvents: number;
    externalBrowserEvents: number;
    unknownBrowserEvents: number;
    windowKnownEvents: number;
    distinctWindows: number;
    windowUnknownEvents: number;
    accountKnownEvents: 0;
    accountUnknownEvents: number;
    ipKnownEvents: 0;
    ipUnknownEvents: number;
    http429StatusObserved: null;
    providerGetRequestsObserved: null;
  };
  resume: { openingFailures: number; distinctConversations: number };
  retainedEvents: number;
  truncated: boolean;
}

export interface HistoryTelemetrySnapshot {
  capacity: number;
  retainedEvents: number;
  droppedEvents: number;
  windows: HistoryTelemetryWindow[];
  /** Breakdown of the same bounded observations; never an account or IP proof. */
  bySlot?: Record<ChatSlot, HistoryTelemetryWindow[]>;
}

interface Event extends Required<Pick<HistoryTelemetryDetails, 'at'>> {
  slot?: ChatSlot;
  kind: HistoryTelemetryKind;
  conversationId?: string;
  browserId?: string;
  browserKind?: 'embedded' | 'external' | 'unknown';
  windowId?: number;
  retryAtObserved?: boolean;
}

const WINDOW_MINUTES = [1, 5, 15, 60] as const;
const MAX_EVENTS = 8192;
const RETENTION_MS = 60 * 60_000;
const events: Event[] = [];
let droppedEvents = 0;
const seenKeys = new Set<string>();
const slotLifetime = new Map<ChatSlot, { limitWarnings: number; abandonedResumes: number }>();

/** Source-of-truth operational totals. Admission totals come from the governor,
 * not an overlapping routing-layer counter or second bucket. */
export function slotHistoryOperationalTotals(): Record<ChatSlot, { limitWarnings: number; abandonedResumes: number }> {
  const rows = Object.fromEntries(([1, 2, 3] as const).map(slot =>
    [slot, { ...(slotLifetime.get(slot) ?? { limitWarnings: 0, abandonedResumes: 0 }) }]));
  return rows as Record<ChatSlot, { limitWarnings: number; abandonedResumes: number }>;
}

export function recordHistoryTelemetry(kind: HistoryTelemetryKind, details: HistoryTelemetryDetails = {}): void {
  if (details.eventKey && (kind === 'resume-abandoned' || kind === 'provider-limit-observed')) {
    const key = kind + ':' + details.eventKey;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    if (seenKeys.size > 2000) seenKeys.delete(seenKeys.values().next().value!);
  }
  const at = Number.isFinite(details.at) ? Number(details.at) : Date.now();
  const event: Event = { at, kind };
  if (details.slot === 1 || details.slot === 2 || details.slot === 3) {
    event.slot = details.slot;
    if (kind === 'provider-limit-observed' || kind === 'resume-abandoned') {
      const counts = slotLifetime.get(details.slot) ?? { limitWarnings: 0, abandonedResumes: 0 };
      if (kind === 'provider-limit-observed') counts.limitWarnings++;
      else counts.abandonedResumes++;
      slotLifetime.set(details.slot, counts);
    }
  }
  if (typeof details.conversationId === 'string' && details.conversationId.length > 0 && details.conversationId.length <= 256)
    event.conversationId = details.conversationId;
  if (typeof details.browserId === 'string' && /^[a-z0-9]{16,64}$/i.test(details.browserId))
    event.browserId = details.browserId;
  if (details.browserKind) event.browserKind = details.browserKind;
  if (Number.isSafeInteger(details.windowId) && details.windowId! >= 0) event.windowId = details.windowId!;
  if (typeof details.retryAtObserved === 'boolean') event.retryAtObserved = details.retryAtObserved;
  events.push(event);
  if (events.length > MAX_EVENTS) {
    events.shift();
    droppedEvents++;
  }
  prune(at);
}

function prune(now: number): void {
  const floor = now - RETENTION_MS;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.at < floor) events.splice(i, 1);
  }
}

export function historyTelemetrySnapshot(now = Date.now()): HistoryTelemetrySnapshot {
  prune(now);
  const summarize = (slot: ChatSlot | null) => WINDOW_MINUTES.map(minutes => {
    const floor = now - minutes * 60_000;
    const rows = events.filter(event => event.at >= floor && event.at <= now &&
      (slot === null || event.slot === slot));
    const count = (kind: HistoryTelemetryKind) => rows.reduce((total, event) => total + Number(event.kind === kind), 0);
    const governorRows = rows.filter(event => event.kind.startsWith('governor-'));
    const providerRows = rows.filter(event => event.kind === 'provider-limit-observed');
    const resumeRows = rows.filter(event => event.kind === 'resume-opening-failed');
    const conversations = (source: Event[]) => new Set(source.flatMap(event => event.conversationId ? [event.conversationId] : []));
    const browsers = new Set(providerRows.flatMap(event => event.browserId ? [event.browserId] : []));
    const windowIds = new Set(providerRows.flatMap(event => event.windowId !== undefined ? [event.windowId] : []));
    const conversationKnownEvents = providerRows.filter(event => event.conversationId).length;
    const browserKnownEvents = providerRows.filter(event => event.browserId).length;
    const windowKnownEvents = providerRows.filter(event => event.windowId !== undefined).length;
    const limitNotices = providerRows.length;
    return {
      minutes,
      governor: {
        admitted: count('governor-admitted'),
        deniedHold: count('governor-denied-hold'),
        deniedInFlight: count('governor-denied-in-flight'),
        deniedBucket: count('governor-denied-bucket'),
        limited: count('governor-limited'),
        limitedAgain: count('governor-limited-again'),
        recovered: count('governor-recovered'),
        distinctConversations: conversations(governorRows).size
      },
      provider: {
        limitNotices,
        retryAtObserved: providerRows.filter(event => event.retryAtObserved === true).length,
        distinctConversations: conversations(providerRows).size,
        conversationUnknownEvents: limitNotices - conversationKnownEvents,
        browserKnownEvents,
        distinctBrowserInstallations: browsers.size,
        embeddedBrowserEvents: providerRows.filter(event => event.browserKind === 'embedded').length,
        externalBrowserEvents: providerRows.filter(event => event.browserKind === 'external').length,
        unknownBrowserEvents: providerRows.filter(event => !event.browserKind || event.browserKind === 'unknown').length,
        windowKnownEvents,
        distinctWindows: windowIds.size,
        windowUnknownEvents: limitNotices - windowKnownEvents,
        accountKnownEvents: 0 as const,
        accountUnknownEvents: limitNotices,
        ipKnownEvents: 0 as const,
        ipUnknownEvents: limitNotices,
        http429StatusObserved: null,
        providerGetRequestsObserved: null
      },
      resume: { openingFailures: resumeRows.length, distinctConversations: conversations(resumeRows).size },
      retainedEvents: rows.length,
      truncated: events.length >= MAX_EVENTS && events.some(event => event.at >= floor)
    };
  });
  const windows = summarize(null);
  return { capacity: MAX_EVENTS, retainedEvents: events.length, droppedEvents, windows,
    bySlot: { 1: summarize(1), 2: summarize(2), 3: summarize(3) } };
}

/** Test-only reset. Production owners never clear measurement history. */
export function resetHistoryTelemetryForTests(): void {
  events.length = 0;
  droppedEvents = 0;
  seenKeys.clear();
  slotLifetime.clear();
}
