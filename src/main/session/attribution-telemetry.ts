/**
 * Diagnostic-only request lifecycle. No payloads, chat text, credentials or guessed owners.
 * Each event is emitted at most once per request/stage and never confers authority.
 */
import { logInfo, logWarn } from '../logger.js';

export type AttributionStage = 'received-header' | 'page-read' | 'queued' | 'POST /correlations' | 'ACK confirmed' | 'ACK conflict';
export type AttributionVisibility = 'visible' | 'hidden' | 'prerender' | 'unknown';
export type AttributionFailure = 'none' | 'missing-page-evidence' | 'invalid-request' | 'bad-conversation' | 'bad-evidence' | 'stale-document' | 'transport-error' | 'conflict' | 'unconfirmed';
interface Entry {
  calls: number;
  stages: Set<AttributionStage>;
  failures: Set<string>;
  warned: boolean;
  firstAt: number;
  warningTimer: ReturnType<typeof setTimeout> | null;
  aggregateTimer: ReturnType<typeof setTimeout> | null;
  lastAggregate: number;
}
const entries = new Map<string, Entry>();
// Process-lifetime tombstones: cache eviction/TTL never reopens an already warned ID.
interface WarnedSummary { calls: number; lastAggregate: number }
const warnedIds = new Map<string, WarnedSummary>();
const MAX_WARNED_IDS = 100_000;
const MAX_ENTRIES = 1024;
const MAX_AGE_MS = 60 * 60_000;
const REQUEST_ID = /^[a-z0-9_-]{1,100}$/i;
const BUILD = /^[0-9a-f]{12}$/;
function entryFor(id: string): Entry | null {
  if (!REQUEST_ID.test(id)) return null;
  let entry = entries.get(id);
  if (entry && Date.now() - entry.firstAt > MAX_AGE_MS) {
    if (entry.warningTimer) clearTimeout(entry.warningTimer);
    if (entry.aggregateTimer) clearTimeout(entry.aggregateTimer);
    entries.delete(id);
    entry = undefined;
  }
  if (!entry) {
    if (entries.size >= MAX_ENTRIES) {
      const oldest = entries.keys().next().value;
      if (oldest) {
        const retired = entries.get(oldest);
        if (retired?.warningTimer) emitMissing(oldest, retired);
        if (retired?.aggregateTimer) clearTimeout(retired.aggregateTimer);
        entries.delete(oldest);
      }
    }
    const previous = warnedIds.get(id);
    entry = { calls: previous?.calls ?? 0, stages: new Set(), failures: new Set(), warned: previous !== undefined, firstAt: Date.now(), warningTimer: null, aggregateTimer: null, lastAggregate: previous?.lastAggregate ?? 0 };
    entries.set(id, entry);
  }
  return entry;
}
/** No side effects beyond bounded diagnostics; a stage can never create an owner. */
export function noteAttributionStage(id: string, stage: AttributionStage, details: {
  build?: string | null; visibility?: string | null; failure?: AttributionFailure;
} = {}): void {
  const entry = entryFor(id);
  if (!entry) return;
  const failure = details.failure ?? 'none';
  const failureKey = `${stage}:${failure}`;
  if (entry.stages.has(stage) && (failure === 'none' || entry.failures.has(failureKey))) return;
  entry.stages.add(stage);
  if (failure !== 'none') entry.failures.add(failureKey);
  const build = details.build && BUILD.test(details.build) ? details.build : 'unknown';
  const visibility = ['visible', 'hidden', 'prerender'].includes(details.visibility ?? '')
    ? details.visibility : 'unknown';
  logInfo(`request telemetry: ${id} stage=${stage} build=${build} visibility=${visibility} failure=${failure}`);
}
/** Admission count includes calls sharing the same stateless HTTP workflow request. */
export function noteAttributionCall(id: string): void {
  const entry = entryFor(id);
  if (entry) {
    entry.calls += 1;
    const summary = warnedIds.get(id);
    if (summary) summary.calls = entry.calls;
    if (entry.warned && !entry.aggregateTimer && entry.calls > entry.lastAggregate) {
      entry.aggregateTimer = setTimeout(() => {
        entry.aggregateTimer = null;
        if (entry.calls > entry.lastAggregate) {
          entry.lastAggregate = entry.calls;
          const summary = warnedIds.get(id);
          if (summary) { summary.calls = entry.calls; summary.lastAggregate = entry.calls; }
          logInfo(`request attribution aggregate: ${id} aggregate_calls=${entry.calls}`);
        }
      }, 100);
      entry.aggregateTimer.unref?.();
    }
  }
}
function emitMissing(id: string, entry: Entry): void {
  if (entry.warningTimer) clearTimeout(entry.warningTimer);
  entry.warningTimer = null;
  if (entry.warned) return;
  entry.warned = true;
  if (!warnedIds.has(id)) {
    if (warnedIds.size >= MAX_WARNED_IDS) warnedIds.delete(warnedIds.keys().next().value!);
    warnedIds.set(id, { calls: entry.calls, lastAggregate: entry.calls });
  }
  entry.lastAggregate = entry.calls;
  logWarn(`request attribution: no page evidence for ${id} within 20000ms; filing under Unattributed activity; calls=${entry.calls} failure=missing-page-evidence`);
}
/** One warning per request. A short coalescing window includes a simultaneous burst of tools. */
export function noteUnattributedRequest(id: string): void {
  const entry = entryFor(id);
  if (!entry || entry.warned || entry.warningTimer) return;
  entry.warningTimer = setTimeout(() => emitMissing(id, entry), 100);
  entry.warningTimer.unref?.();
}
/** Test/read-only diagnostic seam; never consult this for an ownership decision. */
export function attributionTelemetrySnapshot(id: string): { calls: number; stages: AttributionStage[]; warned: boolean } | null {
  const entry = entries.get(id);
  return entry ? { calls: entry.calls, stages: [...entry.stages], warned: entry.warned } : null;
}
export function flushAttributionTelemetryForTests(): void {
  for (const [id, entry] of entries) if (entry.warningTimer) emitMissing(id, entry);
}
export function resetAttributionTelemetryForTests(): void {
  for (const entry of entries.values()) {
    if (entry.warningTimer) clearTimeout(entry.warningTimer);
    if (entry.aggregateTimer) clearTimeout(entry.aggregateTimer);
  }
  entries.clear();
  warnedIds.clear();
}
