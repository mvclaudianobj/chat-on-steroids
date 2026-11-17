/** Local presentation archive. Provider archive and tab removal remain separate confirmed steps. */
import { randomUUID } from 'node:crypto';
import { logWarn } from '../logger.js';
import { getConfig } from '../config.js';
import { readDurable, writeDurableNow } from '../durable.js';
import {
  agentInfoForOwnedConversation, completedIdleWorkerAssignments, isOwnedWorkerArchiveReserved,
  hasPrimeWorkerFamily, reserveOwnedWorkerArchive, workerPrimeOwner, type OwnedWorkerArchiveReservation,
  type OwnedWorkerArchiveSnapshot
} from '../agents.js';
import { approvalWaitingChats } from '../approval-wait.js';
import { sessionInputActivity, sessionActivityExpiresAt, releaseAutomaticallyClosedConversation } from '../bridge.js';
import { getCompany } from '../company-store.js';
import { isApiConversationId } from '../../shared/api-chat.js';
import type { SessionSummary } from '../../shared/session.js';
import { goalPendingReplyFor, goalSwitchFor } from '../goal.js';
import { runningToolCalls } from '../mcp/call-context.js';
import { sessionFinishWaiting } from './finish.js';
import { pendingContinuations } from './continuation.js';
import { listInputs } from './input.js';
import {
  compareAndSetSessionArchived, findSessionByConversation, getSession, setSessionArchived
} from './store.js';
import {
  providerArchiveConfirmed, providerUnarchiveConfirmed, queueWorkerArchives, requestWorkerArchiveRestore,
  workerArchiveIntentAfter, workerArchiveWritten
} from '../worker-archive.js';

type FamilyArchiveState = 'applying' | 'rolling-back' | 'committed' | 'restoring' | 'undone' | 'rolled-back' | 'recovery-required';
interface FamilyArchiveItem {
  sessionId: string;
  conversationId: string;
  role: 'owner' | 'worker';
  agentId?: string;
  runId?: string;
  updatedAtBefore: number;
  archivedAtBefore: number | null;
  archivedAtAfter?: number;
  restored?: boolean;
}
interface FamilyArchiveBatch {
  id: string;
  ownerSessionId: string;
  ownerConversationId: string;
  createdAt: number;
  sequence: number;
  undoUntil: number | null;
  state: FamilyArchiveState;
  items: FamilyArchiveItem[];
  /** Provider jobs are retried from this durable intent after restart. */
  providerPending: boolean;
  providerRestorePending: boolean;
  /** Stable source identity across WAL replay/crash; generation belongs to worker-archive. */
  providerArchiveSourceKey?: string;
  providerRestoreSourceKey?: string;
  providerIntentAt?: number;
  recoveryMode?: 'rollback' | 'restore';
  error?: string;
}
interface FamilyArchiveLedger { version: 1; nextSequence: number; batches: FamilyArchiveBatch[] }
interface ArchiveGuardOptions {
  allowPrimeOwner?: boolean;
  /** Recovery from a separately answered B hides only A; broker inbox and worker history survive. */
  allowResumedPrimeSource?: boolean;
  familyReservationOwner?: string;
  reservation?: OwnedWorkerArchiveReservation;
  expected?: Pick<SessionSummary, 'conversationId' | 'updatedAt' | 'archivedAt'>;
  assertAuthorized?: () => void;
  requireExactParent?: boolean;
  requireDurableParentAck?: boolean;
}

const LEDGER_NAME = 'archive-family';
const DEFAULT_UNDO_DAYS = 30;
let familyLedger: FamilyArchiveLedger = { version: 1, nextSequence: 1, batches: [] };
let familyLedgerReady = false;
let familyLedgerError: string | null = null;
const ownerOperations = new Map<string, Promise<void>>();

function validArchiveItem(value: unknown): value is FamilyArchiveItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<FamilyArchiveItem>;
  return typeof item.sessionId === 'string' && typeof item.conversationId === 'string' &&
    (item.role === 'owner' || item.role === 'worker') && Number.isFinite(item.updatedAtBefore) &&
    (item.archivedAtBefore === null || (typeof item.archivedAtBefore === 'number' && Number.isFinite(item.archivedAtBefore))) &&
    (item.archivedAtAfter === undefined || (typeof item.archivedAtAfter === 'number' && Number.isFinite(item.archivedAtAfter))) &&
    (item.restored === undefined || typeof item.restored === 'boolean');
}

function validFamilyLedger(value: unknown): value is FamilyArchiveLedger {
  if (!value || typeof value !== 'object') return false;
  const ledger = value as Partial<FamilyArchiveLedger>;
  const states: FamilyArchiveState[] = ['applying', 'rolling-back', 'committed', 'restoring', 'undone', 'rolled-back', 'recovery-required'];
  return ledger.version === 1 && (ledger.nextSequence === undefined ||
    (Number.isSafeInteger(ledger.nextSequence) && (ledger.nextSequence as number) > 0)) &&
    Array.isArray(ledger.batches) && ledger.batches.every(raw => {
    if (!raw || typeof raw !== 'object') return false;
    const batch = raw as Partial<FamilyArchiveBatch>;
    return typeof batch.id === 'string' && typeof batch.ownerSessionId === 'string' &&
      typeof batch.ownerConversationId === 'string' && Number.isFinite(batch.createdAt) &&
      (batch.sequence === undefined || (Number.isSafeInteger(batch.sequence) && (batch.sequence as number) > 0)) &&
      (batch.undoUntil === undefined || batch.undoUntil === null || (typeof batch.undoUntil === 'number' && Number.isFinite(batch.undoUntil))) &&
      states.includes(batch.state as FamilyArchiveState) && Array.isArray(batch.items) &&
      batch.items.length > 0 && batch.items.every(validArchiveItem) &&
      typeof batch.providerPending === 'boolean' && typeof batch.providerRestorePending === 'boolean' &&
      (batch.providerArchiveSourceKey === undefined || typeof batch.providerArchiveSourceKey === 'string') &&
      (batch.providerRestoreSourceKey === undefined || typeof batch.providerRestoreSourceKey === 'string') &&
      (batch.providerIntentAt === undefined || (typeof batch.providerIntentAt === 'number' && Number.isFinite(batch.providerIntentAt))) &&
      (batch.recoveryMode === undefined || batch.recoveryMode === 'rollback' || batch.recoveryMode === 'restore');
  });
}

async function persistFamilyLedger(): Promise<void> {
  await writeDurableNow(LEDGER_NAME, structuredClone(familyLedger));
}

function migrateFamilyLedger(saved: FamilyArchiveLedger): FamilyArchiveLedger {
  let next = 1;
  const batches = [...saved.batches].sort((a, b) => a.createdAt - b.createdAt).map(batch => {
    const sequence = batch.sequence ?? next;
    next = Math.max(next, sequence + 1);
    return { ...batch, sequence,
      providerArchiveSourceKey: batch.providerArchiveSourceKey ?? `family:${batch.id}:archive`,
      providerRestoreSourceKey: batch.providerRestoreSourceKey ?? `family:${batch.id}:restore`,
      undoUntil: batch.undoUntil === undefined
        ? (archiveUndoDays() === 0 ? null : batch.createdAt + Math.max(DEFAULT_UNDO_DAYS, archiveUndoDays()) * 86_400_000)
        : batch.undoUntil };
  });
  return { version: 1, nextSequence: Math.max(saved.nextSequence ?? 1, next), batches };
}

function latestFamilyBatch(ownerSessionId: string): FamilyArchiveBatch | undefined {
  return familyLedger.batches.filter(batch => batch.ownerSessionId === ownerSessionId)
    .sort((a, b) => b.sequence - a.sequence)[0];
}

/** Read-only crash repair proof: the exact family WAL committed the owner's
 * local archive generation and every child item. An arbitrary archivedAt
 * timestamp without this receipt is never enough to retire a rescue fence. */
export function committedOwnerFamilyArchiveReceipt(ownerSessionId: string,
  ownerConversationId: string, archivedAt: number): boolean {
  if (!familyLedgerReady || familyLedgerError) return false;
  const batch = latestFamilyBatch(ownerSessionId);
  return !!batch && batch.state === 'committed' &&
    batch.ownerConversationId === ownerConversationId &&
    batch.items.some(item => item.role === 'owner' && item.sessionId === ownerSessionId &&
      item.conversationId === ownerConversationId && item.archivedAtAfter === archivedAt) &&
    batch.items.every(item => item.archivedAtBefore !== null ||
      typeof item.archivedAtAfter === 'number');
}

function archiveUndoDays(): number { return getConfig().ui.archiveRetentionDays ?? DEFAULT_UNDO_DAYS; }

async function withOwnerOperation<T>(ownerConversationId: string, operation: () => Promise<T>): Promise<T> {
  const previous = ownerOperations.get(ownerConversationId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => gate);
  ownerOperations.set(ownerConversationId, tail);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (ownerOperations.get(ownerConversationId) === tail) ownerOperations.delete(ownerConversationId);
  }
}

function pendingInputForSession(row: Awaited<ReturnType<typeof listInputs>>[number], id: string, chatId: string | null): boolean {
  if (row.sessionId !== id && row.deliveredSessionId !== id && (!chatId || row.conversationId !== chatId)) return false;
  return !['sent', 'cancelled', 'failed'].includes(row.state) ||
    (row.state === 'sent' && row.deliveredAt === undefined) ||
    (row.state === 'cancelled' && !!row.sendAuthorizedAt && row.deliveredAt === undefined);
}

async function archiveBlocker(summary: SessionSummary, options: ArchiveGuardOptions = {}): Promise<string | null> {
  options.assertAuthorized?.();
  const chatId = summary.conversationId;
  if (!chatId && summary.origin?.kind !== 'worker') return 'This chat has not opened yet';
  if (summary.activeTurnId || sessionInputActivity(summary).possible ||
      (sessionActivityExpiresAt(summary) ?? 0) > Date.now() || (chatId && runningToolCalls(chatId) > 0))
    return 'The chat still has an active or unresolved turn/tool';
  if (chatId && approvalWaitingChats().includes(chatId)) return 'A tool approval is waiting';
  if (chatId && (goalSwitchFor(chatId).enabled || goalPendingReplyFor(chatId))) return 'Goal or Loop still owns this conversation';
  if (chatId && pendingContinuations().some(entry => entry.from === chatId)) return 'A Compact & Resume continuation is still pending';
  if (await sessionFinishWaiting(summary.id, summary.finishTurn?.turnId ?? summary.activeTurnId, chatId))
    return 'A finish/Goal decision is still waiting';
  options.assertAuthorized?.();

  const inputs = await listInputs();
  options.assertAuthorized?.();
  if (inputs.some(row => pendingInputForSession(row, summary.id, chatId)))
    return 'The chat has pending outbox messages or sends without confirmation';

  if (chatId) {
    const company = await getCompany();
    options.assertAuthorized?.();
    if (!company.demo && (company.delegation.binding?.conversationId === chatId ||
        company.requests.some(request => request.execution?.conversationId === chatId &&
          (request.status !== 'done' || !['reported', 'failed'].includes(request.execution.phase)))))
      return 'Company owner or live integration still owns this conversation';
  }

  if (chatId && !isApiConversationId(chatId)) {
    const agent = agentInfoForOwnedConversation(chatId);
    if (options.allowPrimeOwner) {
      if (agent?.role !== 'prime' || !hasPrimeWorkerFamily(chatId))
        return 'Owner broker identity is missing or ambiguous';
      if (!isOwnedWorkerArchiveReserved(chatId) || options.familyReservationOwner !== chatId)
        return 'The owner family has no current archive reservation';
      if (agent.pending > 0 || agent.awaitingAck > 0) return 'Owner inbox or acknowledgements are still pending';
    } else if (agent?.role === 'prime' && !options.allowResumedPrimeSource) {
      return 'Owner archive requires the complete family operation';
    }
    if (summary.origin?.kind === 'worker') {
      if (!agent || agent.role !== 'worker' || !['sleeping', 'finished'].includes(agent.state) ||
          !agent.result?.trim() || agent.silenceParked === true || agent.pending > 0 || agent.awaitingAck > 0)
        return 'This worker has no verified completed, idle assignment';
      if (options.requireDurableParentAck && (!agent.completedReportId || !agent.completedReportAckedAt ||
          !completedIdleWorkerAssignments().some(row => row.conversationId === chatId)))
        return 'The worker completion report has not been durably acknowledged by its parent';
      const owner = workerPrimeOwner(chatId);
      if (!owner.owned || !owner.primeConversationId || !owner.runId || owner.runId !== agent.runId)
        return 'Worker ownership is missing or ambiguous';
      if (isOwnedWorkerArchiveReserved(chatId) && options.familyReservationOwner !== owner.primeConversationId)
        return 'The worker owner family is already crossing an archive operation';
      if (!summary.origin.agentId || summary.origin.agentId !== agent.id)
        return 'Worker session provenance does not identify its exact broker slot';
      if (options.requireExactParent) {
        if (!summary.origin.fromSessionId) return 'Worker session provenance does not identify its exact parent session';
        const parent = await getSession(summary.origin.fromSessionId);
        options.assertAuthorized?.();
        const exactParent = await findSessionByConversation(owner.primeConversationId, { requireUnique: true });
        options.assertAuthorized?.();
        if (!parent || parent.conversationId !== owner.primeConversationId || exactParent?.id !== parent.id)
          return 'Worker parent session is absent, duplicated or no longer owns this conversation';
      }
    } else if (agent?.role === 'worker') {
      return 'The broker owns this chat as a worker, but the session has no worker provenance';
    }
  } else if (summary.origin?.kind === 'worker') {
    return 'Worker ownership cannot be verified for this API chat';
  }

  options.reservation?.assertCurrent();
  options.assertAuthorized?.();
  if (options.expected && (summary.conversationId !== options.expected.conversationId ||
      summary.updatedAt !== options.expected.updatedAt || (summary.archivedAt ?? null) !== (options.expected.archivedAt ?? null)))
    return 'The session changed while the archive operation was being prepared';
  return null;
}

async function archiveOneSessionLocally(id: string, archived: boolean, options: ArchiveGuardOptions = {}): Promise<SessionSummary> {
  options.assertAuthorized?.();
  const result = await setSessionArchived(id, archived, async summary => {
    options.assertAuthorized?.();
    const blocker = archived ? await archiveBlocker(summary, options) : null;
    options.assertAuthorized?.();
    return blocker;
  });
  options.assertAuthorized?.();
  return result;
}

function batchItemsForProvider(batch: FamilyArchiveBatch): string[] {
  return [...new Set(batch.items.filter(item => item.archivedAtBefore === null).map(item => item.conversationId))];
}

/**
 * Roll back every item this WAL may have hidden. The exact pre-batch archivedAt is the CAS
 * boundary, so a later user archive is never undone by recovery of an older partial batch.
 */
async function rollbackFamilyBatch(batch: FamilyArchiveBatch): Promise<void> {
  batch.recoveryMode = 'rollback';
  batch.state = 'rolling-back';
  await persistFamilyLedger().catch(error => {
    logWarn(`owner archive: rollback intent remains in the applying WAL: ${error instanceof Error ? error.message : String(error)}`);
  });
  const failures: string[] = [];
  const ordered = [...batch.items.filter(item => item.role === 'worker'), ...batch.items.filter(item => item.role === 'owner')];
  for (const item of ordered) {
    if (item.archivedAtBefore !== null || item.restored === true) continue;
    try {
      const current = await getSession(item.sessionId);
      if (!current) { failures.push(`${item.sessionId}: session is missing`); continue; }
      if (current.conversationId !== item.conversationId) {
        failures.push(`${item.sessionId}: conversation ownership changed`); continue;
      }
      if (current.archivedAt === undefined) { item.restored = true; await persistFamilyLedger(); continue; }
      // A crash before archiving the receipt leaves no proof that the archive
      // currently seen belongs to this batch. Never undo a later user archive.
      if (item.archivedAtAfter === undefined || current.archivedAt !== item.archivedAtAfter) {
        failures.push(`${item.sessionId}: archive ownership cannot be proven`); continue;
      }
      const restored = await compareAndSetSessionArchived(item.sessionId, item.archivedAtAfter, false);
      if (!restored) { failures.push(`${item.sessionId}: archive changed during rollback`); continue; }
      item.restored = true;
      await persistFamilyLedger();
    } catch (error) {
      failures.push(`${item.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length) {
    batch.state = 'recovery-required';
    batch.error = failures.join('; ').slice(0, 2000);
    await persistFamilyLedger().catch(() => undefined);
    throw new Error(`Owner family archive needs recovery: ${batch.error}`);
  }
  batch.state = 'rolled-back';
  batch.recoveryMode = undefined;
  batch.providerPending = false;
  batch.error = undefined;
  await persistFamilyLedger();
}

/** Restore workers first and the owner last; the durable receipt survives restart and retries. */
async function restoreFamilyBatch(batch: FamilyArchiveBatch, queueProvider: boolean,
  reservation?: OwnedWorkerArchiveReservation, assertAuthorized: () => void = () => undefined): Promise<SessionSummary> {
  assertAuthorized();
  if (batch.state === 'undone') {
    const owner = await getSession(batch.ownerSessionId);
    if (!owner) throw new Error('The archived owner session is missing');
    return owner;
  }
  if (batch.state !== 'committed' && batch.state !== 'restoring' && batch.state !== 'recovery-required')
    throw new Error('This owner family has no committed archive receipt to restore');
  batch.state = 'restoring';
  batch.error = undefined;
  await persistFamilyLedger();
  assertAuthorized();
  const failures: string[] = [];
  const ordered = [...batch.items.filter(item => item.role === 'worker'), ...batch.items.filter(item => item.role === 'owner')];
  for (const item of ordered) {
    reservation?.assertCurrent();
    assertAuthorized();
    if (item.archivedAtBefore !== null || item.restored === true) continue;
    try {
      const current = await getSession(item.sessionId);
      assertAuthorized();
      if (!current) { failures.push(`${item.sessionId}: session is missing`); continue; }
      if (current.conversationId !== item.conversationId) {
        failures.push(`${item.sessionId}: conversation ownership changed`); continue;
      }
      if (current.archivedAt === undefined) { item.restored = true; await persistFamilyLedger(); continue; }
      if (item.archivedAtAfter === undefined || current.archivedAt !== item.archivedAtAfter) {
        failures.push(`${item.sessionId}: the current archive is not the one created by this family operation`); continue;
      }
      const restored = await compareAndSetSessionArchived(item.sessionId, item.archivedAtAfter, false, assertAuthorized);
      assertAuthorized();
      if (!restored) { failures.push(`${item.sessionId}: archive changed during restore`); continue; }
      item.restored = true;
      await persistFamilyLedger();
      assertAuthorized();
    } catch (error) {
      failures.push(`${item.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length) {
    batch.state = 'recovery-required';
    batch.recoveryMode = 'restore';
    batch.error = failures.join('; ').slice(0, 2000);
    await persistFamilyLedger().catch(() => undefined);
    throw new Error(`Owner family restore needs recovery: ${batch.error}`);
  }
  batch.state = 'undone';
  batch.recoveryMode = undefined;
  batch.providerRestorePending = true;
  batch.providerRestoreSourceKey ??= `family:${batch.id}:restore`;
  await persistFamilyLedger();
  assertAuthorized();
  for (const item of batch.items) if (item.archivedAtBefore === null)
    releaseAutomaticallyClosedConversation(item.conversationId);
  if (queueProvider) {
    await reconcileArchivedFamilyProviderJobs();
    assertAuthorized();
  }
  const owner = await getSession(batch.ownerSessionId);
  assertAuthorized();
  if (!owner) throw new Error('The owner session disappeared after family restore');
  return owner;
}

/** Load the family WAL after the durable store and session store are initialized. */
export async function loadLocalArchiveFamilyState(): Promise<boolean> {
  familyLedgerReady = false;
  familyLedgerError = null;
  try {
    const saved = await readDurable<unknown>(LEDGER_NAME, { strict: true });
    if (saved === null) familyLedger = { version: 1, nextSequence: 1, batches: [] };
    else if (validFamilyLedger(saved)) familyLedger = migrateFamilyLedger(saved);
    else throw new Error('Archive-family receipt has an unsupported or malformed shape');
    familyLedgerReady = true;
  } catch (error) {
    familyLedgerError = error instanceof Error ? error.message : String(error);
    logWarn(`owner archive: family receipt unavailable; owner archive and retention are fail-closed (${familyLedgerError})`);
    return false;
  }
  for (const batch of [...familyLedger.batches]) {
    try {
      if (['applying', 'rolling-back'].includes(batch.state) ||
          (batch.state === 'recovery-required' && batch.recoveryMode !== 'restore')) await rollbackFamilyBatch(batch);
      else if (batch.state === 'restoring' || (batch.state === 'recovery-required' && batch.recoveryMode === 'restore'))
        await restoreFamilyBatch(batch, false);
    } catch (error) {
      familyLedgerError = error instanceof Error ? error.message : String(error);
      logWarn(`owner archive: startup recovery remains pending for ${batch.id}: ${familyLedgerError}`);
    }
  }
  try { await persistFamilyLedger(); }
  catch (error) {
    familyLedgerReady = false;
    familyLedgerError = error instanceof Error ? error.message : String(error);
    logWarn(`owner archive: migrated/recovered family receipt could not be persisted; archive and retention remain fail-closed (${familyLedgerError})`);
    return false;
  }
  return true;
}

/** Retry provider jobs only after the existing worker-archive ledger has been loaded. */
export async function reconcileArchivedFamilyProviderJobs(): Promise<void> {
  if (!familyLedgerReady) return;
  for (const batch of familyLedger.batches) {
    try {
      if (batch.state === 'committed' && batch.providerPending) {
        const ids = batchItemsForProvider(batch);
        const sourceKey = batch.providerArchiveSourceKey ?? `family:${batch.id}:archive`;
        queueWorkerArchives(ids, batch.providerIntentAt ?? batch.createdAt, 0, true, sourceKey);
        await workerArchiveWritten();
        if (ids.every(id => providerArchiveConfirmed(id, sourceKey))) {
          batch.providerPending = false;
          await persistFamilyLedger();
        }
      } else if (batch.state === 'undone' && batch.providerRestorePending) {
        const ids = batchItemsForProvider(batch);
        const archiveKey = batch.providerArchiveSourceKey ?? `family:${batch.id}:archive`;
        const restoreKey = batch.providerRestoreSourceKey ?? `family:${batch.id}:restore`;
        const restoreIds = ids.filter(id => !workerArchiveIntentAfter(id, archiveKey));
        requestWorkerArchiveRestore(restoreIds, Date.now(), restoreKey, archiveKey);
        await workerArchiveWritten();
        if (ids.every(id => workerArchiveIntentAfter(id, archiveKey) || providerUnarchiveConfirmed(id, restoreKey))) {
          batch.providerRestorePending = false;
          await persistFamilyLedger();
        }
      }
    } catch (error) {
      logWarn(`owner archive: provider ${batch.state === 'undone' ? 'restore' : 'archive'} remains queued for retry (${batch.id}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Retention must not delete a session while its family archive remains reversible/recoverable. */
export function isSessionProtectedByArchiveFamilyUndo(sessionId: string, now = Date.now()): boolean {
  if (!familyLedgerReady) return familyLedgerError !== null;
  return familyLedger.batches.some(batch =>
    ['applying', 'rolling-back', 'committed', 'restoring', 'recovery-required'].includes(batch.state) &&
    (batch.state !== 'committed' || batch.undoUntil === null || now <= batch.undoUntil) &&
    batch.items.some(item => item.sessionId === sessionId));
}

async function archiveOwnedFamily(ownerSessionId: string, assertAuthorized: () => void = () => undefined): Promise<SessionSummary> {
  assertAuthorized();
  if (!familyLedgerReady) throw new Error(`Owner family archive is blocked because its durable receipt is unavailable${familyLedgerError ? `: ${familyLedgerError}` : ''}`);
  const owner = await getSession(ownerSessionId);
  assertAuthorized();
  const ownerConversationId = owner?.conversationId;
  if (!owner || !ownerConversationId || isApiConversationId(ownerConversationId) ||
      agentInfoForOwnedConversation(ownerConversationId)?.role !== 'prime')
    throw new Error('This session is not an exact, locally recorded prime owner');
  return withOwnerOperation(ownerConversationId, async () => {
    const previous = latestFamilyBatch(ownerSessionId);
    // Startup may have hit a transient disk failure while replaying the WAL.
    // Retry that same receipt before accepting any new family operation; never
    // expire or discard an applying transaction that might have hidden sessions.
    if (previous && (['applying', 'rolling-back'].includes(previous.state) ||
        (previous.state === 'recovery-required' && previous.recoveryMode !== 'restore'))) {
      await rollbackFamilyBatch(previous);
    } else if (previous && (previous.state === 'restoring' ||
        (previous.state === 'recovery-required' && previous.recoveryMode === 'restore'))) {
      await restoreFamilyBatch(previous, false);
    }
    if (previous && ['applying', 'rolling-back', 'restoring', 'recovery-required'].includes(previous.state))
      throw new Error(`A previous owner archive transaction needs recovery (${previous.id})`);
    if (previous?.state === 'committed') {
      let intact = true;
      for (const item of previous.items) {
        const current = await getSession(item.sessionId);
        assertAuthorized();
        if (!current || current.conversationId !== item.conversationId ||
            (item.archivedAtBefore === null && current.archivedAt !== item.archivedAtAfter) ||
            (item.archivedAtBefore !== null && current.archivedAt !== item.archivedAtBefore)) {
          intact = false;
          break;
        }
      }
      if (intact) {
        await reconcileArchivedFamilyProviderJobs();
        assertAuthorized();
        const currentOwner = await getSession(ownerSessionId);
        assertAuthorized();
        if (currentOwner) return currentOwner;
      }
    }
    const reservation = reserveOwnedWorkerArchive(ownerConversationId);
    let batch: FamilyArchiveBatch | null = null;
    let familyCommitted = false;
    try {
      assertAuthorized();
      const exactOwner = await findSessionByConversation(ownerConversationId, { requireUnique: true });
      assertAuthorized();
      if (exactOwner?.id !== ownerSessionId) throw new Error('Owner session ownership is missing or ambiguous');
      const ownerSnapshot = await getSession(ownerSessionId);
      assertAuthorized();
      if (!ownerSnapshot || ownerSnapshot.conversationId !== ownerConversationId)
        throw new Error('Owner session changed before family archive');
      const ownerBlocker = await archiveBlocker(ownerSnapshot, {
        allowPrimeOwner: true, familyReservationOwner: ownerConversationId, reservation, assertAuthorized
      });
      assertAuthorized();
      if (ownerBlocker) throw new Error(`Owner chat blocks family archive: ${ownerBlocker}`);

      const completed = new Set(completedIdleWorkerAssignments().map(row => row.conversationId));
      const workerSessions: Array<{ worker: OwnedWorkerArchiveSnapshot; session: SessionSummary }> = [];
      for (const worker of reservation.workers) {
        if (!worker.conversationId) throw new Error(`Worker ${worker.id} blocks archive: it has no bound conversation`);
        if (!['sleeping', 'finished'].includes(worker.state))
          throw new Error(`Worker ${worker.id} blocks archive: it is ${worker.state} and still alive`);
        const ownerProof = workerPrimeOwner(worker.conversationId);
        if (!ownerProof.owned || ownerProof.primeConversationId !== ownerConversationId || ownerProof.runId !== worker.runId)
          throw new Error(`Worker ${worker.id} blocks archive: its broker ownership is missing or ambiguous`);
        if (!completed.has(worker.conversationId))
          throw new Error(`Worker ${worker.id} blocks archive: completion report ACK is not durable or its inbox is not empty`);
        const session = await findSessionByConversation(worker.conversationId, { requireUnique: true });
        assertAuthorized();
        if (!session || session.conversationId !== worker.conversationId || session.origin?.kind !== 'worker' ||
            session.origin.agentId !== worker.id || session.origin.fromSessionId !== ownerSessionId)
          throw new Error(`Worker ${worker.id} blocks archive: its unique session is absent or does not point to this owner`);
        const blocker = await archiveBlocker(session, {
          familyReservationOwner: ownerConversationId, reservation, assertAuthorized,
          requireExactParent: true, requireDurableParentAck: true
        });
        assertAuthorized();
        if (blocker) throw new Error(`Worker ${worker.id} blocks archive: ${blocker}`);
        workerSessions.push({ worker, session });
      }
      reservation.assertCurrent();
      const ownerAgain = await getSession(ownerSessionId);
      assertAuthorized();
      if (!ownerAgain || ownerAgain.conversationId !== ownerConversationId || ownerAgain.updatedAt !== ownerSnapshot.updatedAt ||
          (ownerAgain.archivedAt ?? null) !== (ownerSnapshot.archivedAt ?? null))
        throw new Error('Owner session changed during family preflight; refresh and retry');

      const items: FamilyArchiveItem[] = workerSessions.map(({ worker, session }) => ({
        sessionId: session.id, conversationId: worker.conversationId!, role: 'worker', agentId: worker.id,
        runId: worker.runId, updatedAtBefore: session.updatedAt, archivedAtBefore: session.archivedAt ?? null,
        ...(session.archivedAt !== undefined ? { archivedAtAfter: session.archivedAt } : {})
      }));
      items.push({ sessionId: ownerSnapshot.id, conversationId: ownerConversationId, role: 'owner',
        updatedAtBefore: ownerSnapshot.updatedAt, archivedAtBefore: ownerSnapshot.archivedAt ?? null,
        ...(ownerSnapshot.archivedAt !== undefined ? { archivedAtAfter: ownerSnapshot.archivedAt } : {}) });
      const createdAt = Date.now();
      const undoDays = archiveUndoDays();
      if (!Number.isInteger(undoDays) || undoDays < 0 || undoDays > 3650)
        throw new Error('Archive retention settings are invalid; owner family archive is blocked');
      batch = { id: randomUUID(), ownerSessionId, ownerConversationId, createdAt,
        sequence: familyLedger.nextSequence++, undoUntil: undoDays === 0 ? null : createdAt + Math.max(DEFAULT_UNDO_DAYS, undoDays) * 86_400_000,
        state: 'applying',
        items, providerPending: false, providerRestorePending: false };
      familyLedger.batches.push(batch);
      await persistFamilyLedger(); // Durable intent precedes the first per-session archive write.
      assertAuthorized();

      for (const item of items) {
        reservation.assertCurrent();
        if (item.archivedAtBefore !== null) continue;
        const expected = await getSession(item.sessionId);
        assertAuthorized();
        if (!expected || expected.updatedAt !== item.updatedAtBefore || expected.conversationId !== item.conversationId || expected.archivedAt)
          throw new Error(`${item.role === 'worker' ? `Worker ${item.agentId}` : 'Owner'} session changed before its archive commit`);
        await archiveOneSessionLocally(item.sessionId, true, {
          allowPrimeOwner: item.role === 'owner', familyReservationOwner: ownerConversationId,
          reservation, expected, assertAuthorized
        });
        assertAuthorized();
        const archived = await getSession(item.sessionId);
        if (!archived?.archivedAt) throw new Error(`${item.role === 'worker' ? `Worker ${item.agentId}` : 'Owner'} archive did not persist`);
        item.archivedAtAfter = archived.archivedAt;
        await persistFamilyLedger();
      }
      reservation.assertCurrent();
      assertAuthorized();
      batch.state = 'committed';
      batch.providerPending = true;
      batch.providerArchiveSourceKey = `family:${batch.id}:archive`;
      await persistFamilyLedger();
      familyCommitted = true;

      // Local archive is committed. Provider archive is a separate durable request and only its
      // later ACK permits the existing Close Tabs owner to remove the browser document.
      try {
        assertAuthorized();
        batch.providerIntentAt = Date.now();
        await persistFamilyLedger();
        assertAuthorized();
        queueWorkerArchives(batchItemsForProvider(batch), batch.providerIntentAt, 0, true, batch.providerArchiveSourceKey);
        await workerArchiveWritten();
        assertAuthorized();
        const sourceKey = batch.providerArchiveSourceKey;
        if (batchItemsForProvider(batch).every(id => providerArchiveConfirmed(id, sourceKey))) {
          batch.providerPending = false;
          await persistFamilyLedger();
        }
      } catch (error) {
        logWarn(`owner archive: local family is archived; provider confirmation is still pending (${batch.id}): ${error instanceof Error ? error.message : String(error)}`);
      }
      const result = await getSession(ownerSessionId);
      if (!result) throw new Error('Owner session disappeared after family archive');
      return result;
    } catch (error) {
      if (batch && !familyCommitted && batch.state !== 'undone' && batch.state !== 'rolled-back') {
        try { await rollbackFamilyBatch(batch); }
        catch (rollbackError) {
          throw new Error(`${error instanceof Error ? error.message : String(error)}; ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
        }
      }
      throw error;
    } finally {
      reservation.release();
    }
  });
}

async function restoreOwnedFamily(ownerSessionId: string, assertAuthorized: () => void): Promise<SessionSummary | null> {
  assertAuthorized();
  if (!familyLedgerReady) throw new Error(`Owner family restore is blocked because its durable receipt is unavailable${familyLedgerError ? `: ${familyLedgerError}` : ''}`);
  const batch = latestFamilyBatch(ownerSessionId);
  if (!batch || batch.state === 'rolled-back') return null;
  if (['applying', 'rolling-back'].includes(batch.state) ||
      (batch.state === 'recovery-required' && batch.recoveryMode !== 'restore'))
    throw new Error(`Owner family receipt ${batch.id} still needs archive rollback recovery`);
  if (batch.state === 'undone') {
    if (batch.providerRestorePending) await reconcileArchivedFamilyProviderJobs();
    assertAuthorized();
    for (const item of batch.items) if (item.archivedAtBefore === null)
      releaseAutomaticallyClosedConversation(item.conversationId);
    return null; // Undo is complete; a later explicit unarchive is an owner-only action.
  }
  if (batch.undoUntil !== null && Date.now() > batch.undoUntil)
    throw new Error('The owner-family Undo window has expired; archived history is now governed by the configured retention policy');
  return withOwnerOperation(batch.ownerConversationId, async () => {
    assertAuthorized();
    const reservation = reserveOwnedWorkerArchive(batch.ownerConversationId);
    try {
      assertAuthorized();
      return await restoreFamilyBatch(batch, true, reservation, assertAuthorized);
    }
    finally { reservation.release(); }
  });
}

export async function archiveSessionLocally(id: string, archived: boolean,
  assertAuthorized: () => void = () => undefined,
  expected?: Pick<SessionSummary, 'conversationId' | 'updatedAt' | 'archivedAt'>): Promise<SessionSummary> {
  assertAuthorized();
  const summary = await getSession(id);
  assertAuthorized();
  const chatId = summary?.conversationId;
  const agent = chatId && !isApiConversationId(chatId) ? agentInfoForOwnedConversation(chatId) : null;
  const familyReceipt = latestFamilyBatch(id);
  if (archived && familyReceipt && agent?.role !== 'prime' && !hasPrimeWorkerFamily(chatId ?? ''))
    throw new Error('A prior owner-family receipt exists, but the broker no longer proves this chat is its prime; refusing an owner-only archive');
  // A recovery archive is a single-session compare-and-set, never an implicit
  // archive of the prime's entire worker family.
  if (expected && archived && chatId && hasPrimeWorkerFamily(chatId))
    throw new Error('Resume cannot archive a live prime family without an authorized transfer');
  if (archived && chatId && hasPrimeWorkerFamily(chatId)) return archiveOwnedFamily(id, assertAuthorized);
  if (!archived && (agent?.role === 'prime' || familyReceipt)) {
    const restored = await restoreOwnedFamily(id, assertAuthorized);
    if (restored) return restored;
  }
  if (chatId && isOwnedWorkerArchiveReserved(chatId))
    throw new Error('This worker belongs to a prime family currently crossing archive/restore; retry after it settles');
  return archiveOneSessionLocally(id, archived, { assertAuthorized, expected });
}

/** The outbox rescue already proved B's first answer and A's unchanged lineage.
 * Preserve the prime's pending reports/ACKs in the broker for later handover;
 * do not run owner-family retirement just to hide the completed source chat.
 * All other archive safety guards (activity, sends, Company and CAS) still apply. */
export async function archiveAnsweredResumeSourceLocally(id: string,
  expected: Pick<SessionSummary, 'conversationId' | 'updatedAt' | 'archivedAt'>): Promise<SessionSummary> {
  const source = await getSession(id);
  if (!source?.conversationId || source.conversationId !== expected.conversationId ||
      (source.archivedAt ?? null) !== (expected.archivedAt ?? null))
    throw new Error('The resumed source changed before archive');
  const agent = !isApiConversationId(source.conversationId)
    ? agentInfoForOwnedConversation(source.conversationId) : null;
  if (agent?.role === 'worker' || (hasPrimeWorkerFamily(source.conversationId) && agent?.role !== 'prime'))
    throw new Error('The resumed source has ambiguous broker ownership');
  return archiveOneSessionLocally(id, true, { expected, allowResumedPrimeSource: agent?.role === 'prime' });
}
