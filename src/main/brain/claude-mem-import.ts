/** Native Chat Marks -> claude-mem ingest boundary. No worker, network or userData is opened
 * until the integration owner installs an explicit sink and a checkpoint path. */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { indexedSessions, getSession, readEvents, onCommittedTurnEnd } from '../session/store.js';
import type { SessionEvent, SessionSummary } from '../../shared/session.js';
import { redact } from './import/reader.js';
import { stripClaudeMemPrivateBlocks } from './claude-mem-privacy.js';
import { brainAckClaudeMemDeletion, brainAckClaudeMemSessionScan, brainClaudeMemPendingDeleteCount, brainClaudeMemSessionCleanupPending,
  brainClaudeMemSessionDeleted, brainClaudeMemSessionTracked, brainClaudeMemStoreExists, brainListClaudeMemPendingDeletes,
  brainListClaudeMemPendingSessionScans, brainQueueClaudeMemDiscoveredDeletes, brainQueueClaudeMemSessionDeletion,
  brainRecordClaudeMemObservation } from './store.js';
import { logWarn } from '../logger.js';
import { ackClaudeMemSaveAttempt, claudeMemDeletionJournalActivated, claudeMemDeletionJournalConfigured,
  claudeMemDeletionJournalHasSession, claudeMemDeletionJournalPending, claudeMemDeletionJournalPendingCount,
  claudeMemDeletionJournalPendingSessions, completeClaudeMemSessionJournal, configureClaudeMemDeletionJournal,
  markClaudeMemSessionDeletion, recordClaudeMemSaveAttempt } from './claude-mem-deletion-journal.js';
import type { ClaudeMemDiscoveredObservation } from './claude-mem-client.js';

export interface ClaudeMemRecord {
  id: string; namespace: `slot:${1 | 2 | 3}` | 'history'; source: 'native' | 'archived';
  sessionId: string; seq: number; role: 'user' | 'assistant'; content: string;
}
export interface ClaudeMemImportStatus {
  state: 'unavailable' | 'idle' | 'running' | 'done' | 'error';
  done: number; total: number; archivedDone: number; archivedTotal: number;
  historySessions: number; excludedSessions: number; imported: number; skipped: number; pendingDeletes: number; viewerUrl?: string;
}
export type ClaudeMemIngestSink = (record: ClaudeMemRecord) => Promise<string | void>;
export type ClaudeMemDeleteSink = (remoteId: string) => Promise<void>;
export type ClaudeMemDiscoverySink = (sessionId: string) => Promise<ClaudeMemDiscoveredObservation[]>;
export interface ClaudeMemImportSource {
  list(): Promise<SessionSummary[]>;
  lookup?(sessionId: string): Promise<SessionSummary | null>;
  read(sessionId: string, from: number, limit: number): Promise<SessionEvent[]>;
}
interface Checkpoint { version: 1; cursors: Record<string, number>; finished: Record<string, true>; imported: number; skipped: number }
const initial = (): Checkpoint => ({ version: 1, cursors: {}, finished: {}, imported: 0, skipped: 0 });
const KEY = /^(?:slot:[123]:[a-zA-Z0-9_-]{8,120}(?::[a-zA-Z0-9_-]{1,120})?|history:[a-zA-Z0-9_-]{8,120})$/;
/** A session with no persisted slot or move epoch is unowned; do not guess legacy slot 1. */
function provenIdentity(session: SessionSummary): { slot: 1 | 2 | 3; epoch: string; key: string } | null {
  if (session.slot !== 1 && session.slot !== 2 && session.slot !== 3) return null;
  if (typeof session.slotAuthorityEpoch !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(session.slotAuthorityEpoch)) return null;
  const key = `slot:${session.slot}:${session.id}:${session.slotAuthorityEpoch}`;
  return KEY.test(key) ? { slot: session.slot, epoch: session.slotAuthorityEpoch, key } : null;
}
type HistoricalIdentity = { slot: 1 | 2 | 3; epoch: string; namespace: `slot:${1 | 2 | 3}`; key: string }
  | { slot: 1 | 2 | 3 | null; epoch: null; namespace: 'history'; key: string };
/** History without a complete slot+epoch proof stays in the unscoped legacy namespace. */
function historicalIdentity(session: SessionSummary): HistoricalIdentity | null {
  if (!/^[a-zA-Z0-9_-]{8,120}$/.test(session.id)) return null;
  const slot = session.slot;
  const epoch = session.slotAuthorityEpoch;
  if (slot === 1 || slot === 2 || slot === 3) {
    if (typeof epoch === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(epoch))
      return { slot, epoch, namespace: `slot:${slot}`, key: `slot:${slot}:${session.id}:${epoch}` };
    return { slot, epoch: null, namespace: 'history', key: `history:${session.id}` };
  }
  if (slot === undefined || slot === null)
    return { slot: null, epoch: null, namespace: 'history', key: `history:${session.id}` };
  return null;
}
function sameHistoricalOwner(a: SessionSummary, b: SessionSummary | null | undefined): boolean {
  const owner = historicalIdentity(a), current = b && historicalIdentity(b);
  return Boolean(owner && current && owner.key === current.key && owner.slot === current.slot && owner.epoch === current.epoch && a.conversationId === b?.conversationId);
}
function sameAuthority(a: SessionSummary, b: SessionSummary | null | undefined): boolean {
  const owner = provenIdentity(a), current = b && provenIdentity(b);
  return Boolean(owner && current && owner.key === current.key && a.conversationId === b?.conversationId);
}
/** Check only within a caller-selected data directory; reject symlinks and writable strangers. */
function checkCheckpointPath(filename: string): void {
  if (!path.isAbsolute(filename) || path.normalize(filename) !== filename || filename.includes('\0') || path.basename(filename).startsWith('.'))
    throw new Error('Invalid claude-mem checkpoint path');
  const folder = path.dirname(filename);
  const parts = folder.split(path.sep).filter(Boolean);
  let cursor = path.parse(folder).root;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    if (!existsSync(cursor)) { mkdirSync(cursor, { mode: 0o700 }); }
    const stat = lstatSync(cursor);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe claude-mem checkpoint directory');
  }
  const owner = lstatSync(folder);
  if ((owner.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && owner.uid !== process.getuid()))
    throw new Error('Unsafe claude-mem checkpoint permissions');
  let stat;
  try { stat = lstatSync(filename); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (stat) {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 2 * 1024 * 1024 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw new Error('Unsafe claude-mem checkpoint file');
  }
}
const CREDENTIALS = /(?:bearer\s+\S+|(?:api[_-]?key|password|secret|token|private[_ -]?key)\s*[:=]\s*\S+)/i;
const source: ClaudeMemImportSource = {
  list: () => indexedSessions(),
  lookup: id => getSession(id),
  read: (id, from, limit) => readEvents(id, { from, limit, kinds: ['user_message', 'assistant_message'] })
};
let configured: { checkpointFile: string; sink: ClaudeMemIngestSink; deleteSink?: ClaudeMemDeleteSink;
  discoverSink?: ClaudeMemDiscoverySink; source: ClaudeMemImportSource; viewerUrl?: string } | null = null;
let deletionCheckpointFile = '';
let running = false;
let configurationGeneration = 0;
let activeBatchDone: Promise<void> | null = null;
let resolveActiveBatch: (() => void) | null = null;
const activeCaptures = new Set<Promise<void>>();
let lastState: ClaudeMemImportStatus['state'] = 'unavailable';
let cancelled = false;
let stopLiveCapture: (() => void) | null = null;
// One low-priority continuation owner. It schedules only the next bounded batch, then
// yields back to the event loop; runtime activation owns its lifetime.
let autoImportTimer: ReturnType<typeof setTimeout> | null = null;
let autoImportGeneration = 0;
let autoImportEnabled = false;
const AUTO_IMPORT_BATCH = 16;
const AUTO_IMPORT_YIELD_MS = 1_000;
const DETACHED_IMPORT = Symbol('claude-mem-import-detached');
let deleteDrain: Promise<void> | null = null;
let deleteRetry: ReturnType<typeof setTimeout> | null = null;

/** Runtime sets both paths even while disabled; this does not create either file. */
export function configureClaudeMemImportDeletionEvidence(checkpointFile: string | null, journalFile: string | null): void {
  deletionCheckpointFile = checkpointFile ?? '';
  configureClaudeMemDeletionJournal(journalFile);
}
function checkpointProvesSessionExported(sessionId: string): boolean {
  if (!deletionCheckpointFile || !existsSync(deletionCheckpointFile)) return false;
  const checkpoint = readCheckpoint(deletionCheckpointFile);
  if (checkpoint.imported <= 0) return false;
  return [...Object.keys(checkpoint.cursors), ...Object.keys(checkpoint.finished)].some(key =>
    key === `history:${sessionId}` || key.startsWith(`slot:1:${sessionId}:`) || key.startsWith(`slot:2:${sessionId}:`) || key.startsWith(`slot:3:${sessionId}:`));
}
function assertImportOwner(options: NonNullable<typeof configured>, generation: number): void {
  if (configured !== options || configurationGeneration !== generation || cancelled) throw DETACHED_IMPORT;
}
function readCheckpoint(filename: string): Checkpoint {
  checkCheckpointPath(filename);
  if (!existsSync(filename)) return initial();
  const handle = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let data: string;
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > 2 * 1024 * 1024)
      throw new Error('Unsafe claude-mem checkpoint file');
    data = readFileSync(handle, 'utf8');
  } finally { closeSync(handle); }
  const value = JSON.parse(data) as Checkpoint;
  if (value.version !== 1 || !value.cursors || !value.finished || !Number.isSafeInteger(value.imported) || !Number.isSafeInteger(value.skipped) ||
      Object.entries(value.cursors).some(([key, cursor]) => !KEY.test(key) || !Number.isSafeInteger(cursor) || cursor < 0) ||
      Object.entries(value.finished).some(([key, finished]) => !KEY.test(key) || finished !== true))
    throw new Error('Invalid claude-mem import checkpoint');
  return value;
}
function saveCheckpoint(filename: string, checkpoint: Checkpoint): void {
  checkCheckpointPath(filename);
  const temporary = path.join(path.dirname(filename), `.claude-mem-import-${randomUUID()}.tmp`);
  const handle = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { writeFileSync(handle, JSON.stringify(checkpoint)); fsyncSync(handle); }
  finally { closeSync(handle); }
  try { checkCheckpointPath(filename); renameSync(temporary, filename); }
  catch (error) { try { unlinkSync(temporary); } catch { /* best effort */ } throw error; }
}
/** Trim by privacy rules before crossing the observer boundary; never index private tags. */
export function sanitizedClaudeMemText(raw: string): string | null {
  const privateSafe = stripClaudeMemPrivateBlocks(raw);
  if (privateSafe.malformed) return null;
  const clean = privateSafe.text.replaceAll('[private content omitted]', '').trim();
  if (!clean || CREDENTIALS.test(clean)) return null;
  const value = redact(clean).slice(0, 12_000);
  return value.trim() ? value : null;
}
function eventRecord(session: SessionSummary, event: SessionEvent, historical = true): ClaudeMemRecord | null {
  if (event.kind !== 'user_message' && event.kind !== 'assistant_message') return null;
  if (event.message.truncated) return null; // never ingest partial secret-bearing assets
  if (event.kind === 'user_message' && (event.automatic || event.attachments?.length || event.assets?.length)) return null;
  const text = sanitizedClaudeMemText(event.message.text);
  if (!text) return null;
  const owner = historical ? historicalIdentity(session) : (() => {
    const live = provenIdentity(session);
    return live ? { slot: live.slot, namespace: `slot:${live.slot}` as const, key: live.key } : null;
  })();
  if (!owner) return null;
  const namespace = owner.namespace;
  const rawId = event.messageId ?? `${event.kind}:${event.seq}`;
  const id = createHash('sha256').update(JSON.stringify([namespace, session.id, event.kind, rawId, event.seq])).digest('hex');
  return { id, namespace, source: session.archivedAt ? 'archived' : 'native', sessionId: session.id, seq: event.seq,
    role: event.kind === 'user_message' ? 'user' : 'assistant', content: text };
}
/** Integration owner must wire a tested idempotent worker sink. Never default to online API. */
export function configureClaudeMemImport(options: { checkpointFile: string; sink: ClaudeMemIngestSink; deleteSink?: ClaudeMemDeleteSink;
  discoverSink?: ClaudeMemDiscoverySink; source?: ClaudeMemImportSource; viewerUrl?: string } | null): void {
  if (!options) {
    // Revoke the owner synchronously: no new turn may retain the old sink while the
    // worker is shutting down. An in-flight sink is drained by the lifecycle owner.
    cancelled = true;
    stopClaudeMemAutoImport();
    configurationGeneration++;
    stopLiveCapture?.(); stopLiveCapture = null;
    configured = null;
    lastState = 'unavailable';
    return;
  }
  if (running && configured) throw new Error('claude-mem import is running');
  stopClaudeMemAutoImport();
  if (options) checkCheckpointPath(options.checkpointFile);
  if (options?.viewerUrl && !/^http:\/\/127\.0\.0\.1:(?!8701\b)[0-9]{4,5}\/(?:[a-zA-Z0-9/_-]*)$/.test(options.viewerUrl))
    throw new Error('Invalid local claude-mem viewer');
  stopLiveCapture?.(); stopLiveCapture = null;
  cancelled = false;
  configurationGeneration++;
  configured = options ? { ...options, source: options.source ?? source } : null;
  lastState = options ? 'idle' : 'unavailable';
  // Registration follows explicit worker configuration, never module import or app startup.
  if (configured) stopLiveCapture = startClaudeMemLiveCapture();
}
/** Start/resume the durable backfill after the local worker is healthy. Repeated calls
 * are idempotent; one timer owns continuation across batches and app activation. */
export function startClaudeMemAutoImport(): void {
  if (!configured || autoImportEnabled) return;
  autoImportEnabled = true;
  const generation = ++autoImportGeneration;
  scheduleAutoImport(generation);
}
/** Stop future batches and invalidate a scheduled continuation. An in-flight batch is
 * allowed to finish its current acknowledged write; runtime shutdown drains it. */
export function stopClaudeMemAutoImport(): void {
  autoImportEnabled = false;
  autoImportGeneration++;
  if (autoImportTimer) clearTimeout(autoImportTimer);
  autoImportTimer = null;
}
function scheduleAutoImport(generation: number, delay = AUTO_IMPORT_YIELD_MS): void {
  if (!autoImportEnabled || generation !== autoImportGeneration || !configured || autoImportTimer) return;
  autoImportTimer = setTimeout(() => {
    autoImportTimer = null;
    void (async () => {
      if (!autoImportEnabled || generation !== autoImportGeneration || !configured) return;
      // A user-requested batch or live capture has priority; do not compete with it.
      if (running || activeCaptures.size) { scheduleAutoImport(generation); return; }
      try {
        const status = await runClaudeMemImportBatch(AUTO_IMPORT_BATCH);
        if (status.state === 'idle') scheduleAutoImport(generation);
        else if (status.state === 'done') stopClaudeMemAutoImport();
        else if (status.state === 'error') stopClaudeMemAutoImport();
      } catch {
        // A failed sink indicates an unhealthy worker. Runtime health recovery calls
        // startClaudeMemAutoImport again and resumes from the last durable cursor.
        stopClaudeMemAutoImport();
      }
    })();
  }, delay);
  autoImportTimer.unref?.();
}
/** Wait until any already-started batch/live sink call has settled after detaching. */
export async function waitForClaudeMemImportIdle(): Promise<void> {
  while (activeBatchDone) await activeBatchDone;
  while (activeCaptures.size) await Promise.all([...activeCaptures]);
  while (deleteDrain) await deleteDrain.catch(() => undefined);
}
export async function claudeMemImportStatus(): Promise<ClaudeMemImportStatus> {
  if (!configured) return { state: 'unavailable', done: 0, total: 0, archivedDone: 0, archivedTotal: 0, historySessions: 0, excludedSessions: 0,
    imported: 0, skipped: 0, pendingDeletes: await brainClaudeMemPendingDeleteCount() + claudeMemDeletionJournalPendingCount() };
  const checkpoint = readCheckpoint(configured.checkpointFile);
  const sessions = await configured.source.list();
  const eligible = sessions.filter(session => Boolean(historicalIdentity(session)));
  const historySessions = eligible.filter(session => !provenIdentity(session)).length;
  const excludedSessions = sessions.length - eligible.length;
  const done = excludedSessions + eligible.filter(session => checkpoint.finished[historicalIdentity(session)!.key]).length;
  const archived = sessions.filter(session => Boolean(session.archivedAt));
  const archivedTotal = archived.length;
  // An archived row with malformed identity is resolved by exclusion, just like the
  // overall denominator. Eligible rows resolve only after their durable checkpoint.
  const archivedDone = archived.filter(session => {
    const identity = historicalIdentity(session);
    return !identity || Boolean(checkpoint.finished[identity.key]);
  }).length;
  // A completed snapshot is not a permanent terminal state: new sessions can arrive
  // after backfill stopped. Surface them as resumable so the UI can schedule a batch.
  const state = running || autoImportEnabled ? 'running' : lastState === 'done' && done < sessions.length ? 'idle' : lastState;
  return { state, done, total: sessions.length, archivedDone, archivedTotal, historySessions, excludedSessions,
    imported: checkpoint.imported, skipped: checkpoint.skipped,
    pendingDeletes: await brainClaudeMemPendingDeleteCount() + claudeMemDeletionJournalPendingCount(),
    ...(configured.viewerUrl ? { viewerUrl: configured.viewerUrl } : {}) };
}

/** Persist local deletion intent before the caller removes the Chat Marks transcript. */
export async function deleteClaudeMemSessionRecords(sessionId: string): Promise<number> {
  const hasExternalProof = claudeMemDeletionJournalConfigured() && (claudeMemDeletionJournalActivated() ||
    claudeMemDeletionJournalHasSession(sessionId) || checkpointProvesSessionExported(sessionId));
  const brainExists = brainClaudeMemStoreExists();
  const trackedByBrain = brainExists ? await brainClaudeMemSessionTracked(sessionId) : false;
  if (!hasExternalProof && !trackedByBrain) return 0;
  if (claudeMemDeletionJournalConfigured()) markClaudeMemSessionDeletion(sessionId);
  if (!brainExists) {
    logWarn(`brain claude-mem: Chat Marks session ${sessionId.slice(0, 8)} deleted with durable remote cleanup pending; Brain database was missing`);
    return 1;
  }
  const pending = await brainQueueClaudeMemSessionDeletion(sessionId);
  let remaining = pending;
  try {
    await drainClaudeMemDeletions();
    remaining = await brainClaudeMemPendingDeleteCount() + claudeMemDeletionJournalPendingCount();
  } catch {
    remaining = await brainClaudeMemPendingDeleteCount().catch(() => pending) + claudeMemDeletionJournalPendingCount();
    logWarn(`brain claude-mem: remote deletion unavailable; ${remaining} exact observation cleanup task(s) remain durably queued`);
    scheduleClaudeMemDeleteRetry(60_000);
  }
  return remaining;
}

async function drainClaudeMemDeletions(): Promise<void> {
  const options = configured;
  const deleteSink = options?.deleteSink;
  const discoverSink = options?.discoverSink;
  if (!options || !deleteSink || !discoverSink) return;
  if (deleteDrain) return deleteDrain;
  deleteDrain = (async () => {
    for (const sessionId of claudeMemDeletionJournalPendingSessions()) {
      if (configured !== options || cancelled) return;
      await brainQueueClaudeMemSessionDeletion(sessionId);
    }
    const scans = await brainListClaudeMemPendingSessionScans(8);
    let unresolvedAttempts = false;
    for (const sessionId of scans) {
      if (configured !== options || cancelled) return;
      const observations = await discoverSink(sessionId);
      await brainQueueClaudeMemDiscoveredDeletes(sessionId, observations.map(item => item.id));
      const foundFingerprints = new Set(observations.flatMap(item => item.sourceFingerprint ? [item.sourceFingerprint] : []));
      for (const fingerprint of claudeMemDeletionJournalPending(sessionId)) {
        if (foundFingerprints.has(fingerprint)) ackClaudeMemSaveAttempt(sessionId, fingerprint);
      }
      if (claudeMemDeletionJournalPending(sessionId).length) {
        unresolvedAttempts = true;
        continue;
      }
      await brainAckClaudeMemSessionScan(sessionId);
      if (!await brainClaudeMemSessionCleanupPending(sessionId)) completeClaudeMemSessionJournal(sessionId);
    }
    for (let page = 0; page < 8; page++) {
      const rows = await brainListClaudeMemPendingDeletes(64);
      if (!rows.length) break;
      for (const row of rows) {
        if (configured !== options || cancelled) return;
        await deleteSink(row.remoteId);
        await brainAckClaudeMemDeletion(row.remoteId);
        if (!await brainClaudeMemSessionCleanupPending(row.sessionId)) completeClaudeMemSessionJournal(row.sessionId);
      }
    }
    if (unresolvedAttempts) scheduleClaudeMemDeleteRetry(60_000);
    else if (!deleteRetry) scheduleClaudeMemDeleteRetry(1_000);
  })().catch(error => { scheduleClaudeMemDeleteRetry(60_000); throw error; })
    .finally(() => { deleteDrain = null; });
  return deleteDrain;
}

function scheduleClaudeMemDeleteRetry(delayMs: number): void {
  if (deleteRetry || !configured) return;
  deleteRetry = setTimeout(() => {
    deleteRetry = null;
    void drainClaudeMemDeletions().catch(() => {
      logWarn('brain claude-mem: remote deletion retry failed; durable cleanup queue retained');
      scheduleClaudeMemDeleteRetry(60_000);
    });
  }, delayMs);
  deleteRetry.unref?.();
}

async function recordSaveAck(record: ClaudeMemRecord, remoteId: string | void): Promise<void> {
  if (typeof remoteId !== 'string') return;
  const deleted = await brainRecordClaudeMemObservation(record.sessionId, record.id, remoteId);
  ackClaudeMemSaveAttempt(record.sessionId, record.id);
  if (deleted) await drainClaudeMemDeletions();
}
export function cancelClaudeMemImport(): void { cancelled = true; stopClaudeMemAutoImport(); }
/** One bounded page of messages; checkpoint advances only after an acknowledged sink write.
 * If the process dies between sink ACK and checkpoint, record.id makes retry idempotent. */
export async function runClaudeMemImportBatch(maxEvents = 64): Promise<ClaudeMemImportStatus> {
  if (!configured) throw new Error('claude-mem worker sink is not configured');
  if (running) throw new Error('claude-mem import already running');
  if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > 256) throw new Error('Invalid import batch');
  running = true; cancelled = false; lastState = 'running';
  activeBatchDone = new Promise(resolve => { resolveActiveBatch = resolve; });
  const options = configured;
  const generation = configurationGeneration;
  try {
    await drainClaudeMemDeletions();
    assertImportOwner(options, generation);
    const checkpoint = readCheckpoint(options.checkpointFile);
    const listedSessions = await options.source.list();
    const sessions = listedSessions.filter(session => Boolean(historicalIdentity(session)));
    assertImportOwner(options, generation);
    sessions.sort((a, b) => a.id.localeCompare(b.id));
    if (new Set(sessions.map(session => session.id)).size !== sessions.length) throw new Error('Ambiguous session ownership');
    let remaining = maxEvents;
    for (const session of sessions) {
      if (remaining <= 0 || cancelled) break;
      const key = historicalIdentity(session)!.key;
      if (await brainClaudeMemSessionDeleted(session.id)) continue;
      if (checkpoint.finished[key]) continue;
      const events = await options.source.read(session.id, checkpoint.cursors[key] ?? 0, remaining);
      assertImportOwner(options, generation);
      if (!events.length) {
        const current = options.source.lookup ? await options.source.lookup(session.id) : (await options.source.list()).find(row => row.id === session.id);
        assertImportOwner(options, generation);
        if (!sameHistoricalOwner(session, current)) throw new Error('Slot authority changed');
        checkpoint.finished[key] = true; saveCheckpoint(options.checkpointFile, checkpoint); continue;
      }
      for (const event of events) {
        if (remaining <= 0 || cancelled) break;
        const record = eventRecord(session, event);
        // Slot moves are a security boundary: re-check before sending to a namespace.
        const authority = options.source.lookup ? await options.source.lookup(session.id)
          : (await options.source.list()).find(entry => entry.id === session.id);
        assertImportOwner(options, generation);
        if (!sameHistoricalOwner(session, authority))
          throw new Error('Slot authority changed');
        if (record) {
          recordClaudeMemSaveAttempt(record.sessionId, record.id);
          const remoteId = await options.sink(record);
          await recordSaveAck(record, remoteId);
          assertImportOwner(options, generation);
          const afterSink = options.source.lookup ? await options.source.lookup(session.id)
            : (await options.source.list()).find(entry => entry.id === session.id);
          assertImportOwner(options, generation);
          if (!sameHistoricalOwner(session, afterSink)) throw new Error('Slot authority changed');
          checkpoint.imported++;
        }
        else checkpoint.skipped++;
        // Recheck slot authority before advancing an older namespace's cursor.
        const fresh = options.source.lookup ? await options.source.lookup(session.id)
          : (await options.source.list()).find(entry => entry.id === session.id);
        assertImportOwner(options, generation);
        if (!sameHistoricalOwner(session, fresh))
          throw new Error('Slot authority changed');
        checkpoint.cursors[key] = event.seq + 1;
        saveCheckpoint(options.checkpointFile, checkpoint);
        remaining--;
      }
    }
    const historySessions = sessions.filter(session => !provenIdentity(session)).length;
    const excludedSessions = listedSessions.length - sessions.length;
    const done = excludedSessions + sessions.filter(session => checkpoint.finished[historicalIdentity(session)!.key]).length;
    const archived = listedSessions.filter(session => Boolean(session.archivedAt));
    const archivedTotal = archived.length;
    const archivedDone = archived.filter(session => {
      const identity = historicalIdentity(session);
      return !identity || Boolean(checkpoint.finished[identity.key]);
    }).length;
    lastState = done === listedSessions.length ? 'done' : 'idle';
    return { state: lastState, done, total: listedSessions.length, archivedDone, archivedTotal, historySessions, excludedSessions,
      imported: checkpoint.imported, skipped: checkpoint.skipped,
      pendingDeletes: await brainClaudeMemPendingDeleteCount() + claudeMemDeletionJournalPendingCount() };
  } catch (error) {
    if (error === DETACHED_IMPORT) return { state: configured ? 'idle' : 'unavailable', done: 0, total: 0, archivedDone: 0,
      archivedTotal: 0, historySessions: 0, excludedSessions: 0, imported: 0, skipped: 0,
      pendingDeletes: await brainClaudeMemPendingDeleteCount() + claudeMemDeletionJournalPendingCount() };
    if (configurationGeneration === generation && configured === options) lastState = 'error';
    throw new Error('claude-mem local import failed');
  }
  finally {
    running = false;
    resolveActiveBatch?.(); resolveActiveBatch = null; activeBatchDone = null;
  }
}
/** Read every transcript message in one completed turn using the store's inclusive seq cursor.
 * Pages stay bounded; the end event bounds the scan, and message identity filters the page. */
async function captureCompletedTurn(options: NonNullable<typeof configured>, session: SessionSummary,
  end: Extract<SessionEvent, { kind: 'turn_end' }>, generation: number): Promise<void> {
  const turnId = end.turnId;
  const turn = turnId ? session.timelineTurns?.[turnId] : undefined;
  if (!turnId || !turn || !Number.isSafeInteger(end.seq) || !Number.isSafeInteger(turn.origin)) return;
  const question = session.nativeQuestion;
  const questionOrigin = question && question.messageId === turn.questionId ? question.origin : turn.origin;
  let cursor = Math.max(0, Math.min(turn.origin, questionOrigin));
  let pages = 0;
  // Bound both memory and work for corrupted turn summaries. A later backfill can resume.
  while (cursor <= end.seq && pages < 256) {
    if (configured !== options || configurationGeneration !== generation || cancelled) return;
    pages++;
    const events = await options.source.read(session.id, cursor, 100);
    if (configured !== options || configurationGeneration !== generation || cancelled) return;
    if (!events.length) return;
    let maxSeq = cursor - 1;
    for (const event of events) {
      if (!Number.isSafeInteger(event.seq) || event.seq < cursor) continue;
      maxSeq = Math.max(maxSeq, event.seq);
      if (event.seq > end.seq) continue;
      if (event.kind === 'assistant_message' && event.turnId !== turnId) continue;
      if (event.kind === 'user_message' && event.messageId !== turn.questionId) continue;
      if (event.kind !== 'assistant_message' && event.kind !== 'user_message') continue;
      const record = eventRecord(session, event, false);
      if (configured !== options || configurationGeneration !== generation || cancelled) return;
      const current = options.source.lookup ? await options.source.lookup(session.id)
        : (await options.source.list()).find(item => item.id === session.id);
      if (configured !== options || configurationGeneration !== generation || cancelled) return;
      if (!sameAuthority(session, current)) return;
      if (record) {
        recordClaudeMemSaveAttempt(record.sessionId, record.id);
        const remoteId = await options.sink(record); // stable IDs make a replay safe
        await recordSaveAck(record, remoteId);
        if (configured !== options || configurationGeneration !== generation || cancelled) return;
        const afterSink = options.source.lookup ? await options.source.lookup(session.id)
          : (await options.source.list()).find(item => item.id === session.id);
        if (configured !== options || configurationGeneration !== generation || cancelled) return;
        if (!sameAuthority(session, afterSink)) return;
      }
    }
    if (maxSeq < cursor) throw new Error('claude-mem transcript cursor did not advance');
    if (maxSeq >= end.seq) return;
    cursor = maxSeq + 1;
  }
  if (cursor <= end.seq) throw new Error('claude-mem completed turn exceeded its bounded scan');
}

/** Only a committed completed turn enters the live stream; no polling or startup replay. */
export function startClaudeMemLiveCapture(): () => void {
  return onCommittedTurnEnd((sessionId, conversationId, end) => {
    const options = configured;
    if (!options || !conversationId || end.outcome !== 'completed' || end.continued) return;
    const generation = configurationGeneration;
    const capture = (async () => {
      const sessions = await options.source.list();
      if (configured !== options || configurationGeneration !== generation || cancelled) return;
      const session = sessions.find(item => item.id === sessionId && item.conversationId === conversationId);
      if (!session || !provenIdentity(session)) return;
      await captureCompletedTurn(options, session, end, generation);
    })().catch(() => { if (configured === options) lastState = 'error'; })
      .finally(() => { activeCaptures.delete(capture); }); // no content in diagnostics
    activeCaptures.add(capture);
  });
}
