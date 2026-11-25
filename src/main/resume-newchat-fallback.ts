/** A single recovery after a Compact & Resume ticket failed twice before Send.
 *
 * Unlike the marked-ticket transport, this uses the existing desktop New chat
 * outbox. A reservation is durable before admission, and its id is derived from
 * the failed continuation: recovery/restart cannot send the same brief twice.
 * A remains unarchived until B has a recorded final answer to that first input.
 */
import { createHash } from 'node:crypto';
import { readDurable, writeDurableNow } from './durable.js';
import { compareAndSetSessionArchived, getSession, readFirstOutboxAnswer, renameSession,
  withSessionMutationFence } from './session/store.js';
import { savedBriefForNewChat, recreationSourceQuiet, sourceAdvancedAfterHandoff } from './session/continuation.js';
import { fenceUnprovenRescueInput, listInputs, retireNeverOfferedRescueInput, type InputEntry } from './session/input.js';
import { archiveAnsweredResumeSourceLocally } from './session/local-archive.js';
import { providerArchiveConfirmed, providerUnarchiveConfirmed, queueWorkerArchives,
  requestWorkerArchiveRestore, workerArchiveIntentAfter, workerArchiveWritten } from './worker-archive.js';
import { resumeBootstrapText } from './session/handoff.js';
import { MAX_CHATGPT_MESSAGE_CHARS } from '../shared/user-prompt.js';
import { logInfo, logWarn } from './logger.js';
import { onSessionChange } from './session/recorder.js';
import type { CompanySnapshot } from '../shared/company.js';
import { getConfig } from './config.js';
import { browserCarriesChatsInSlot, owningSlot, prepareRescueSlot } from './slot-routing.js';
import type { ChatSlot } from '../shared/slots.js';

const KEY = 'resume-newchat-fallback';
const ORIGIN_KEY = 'resume-newchat-browser-origins';
const RESERVATION_TTL_MS = 10 * 60_000;
const STALE_RESCUE_REVIEW_MS = 2 * 60 * 60_000;
const STALE_RESCUE_TOKEN_MULTIPLIER = 2;
const STALE_RESCUE_PROOF_RECHECK_MS = 60_000;
type Fallback = {
  sourceSessionId: string; sourceConversationId: string; handoffId: string;
  failedToken: string; inputId: string; projectId: string | null;
  title: string; acceptedAt: number; sourceBrowserId?: string; sourceSlot?: ChatSlot;
  stage: 'reserved' | 'orphan-expired' | 'admitted' | 'answered' | 'locally-archived' | 'archived' | 'restore-pending' | 'undo-ready' | 'restored' | 'stale-unproven' | 'superseded-unoffered' | 'superseded-by-continuation' | 'migrated-archived' | 'discarded-by-ceo';
  /** Archive-family WAL is authoritative for the family; this receipt
   * removes only the fallback's old Compact fence. */
  migratedArchivedAt?: number;
  migratedUnproven?: boolean;
  /** CEO explicitly accepted unknown Send; never means B was not sent. */
  staleUnprovenClosedAt?: number;
  staleUnprovenBy?: 'ceo';
  /** CEO explicitly abandoned an already-answered rescue after its destination
   * was archived and the original source conversation was durably retired. */
  discardedAt?: number;
  discardedBy?: 'ceo';
  /** Durable proof from B's first outbox turn. Later questions and outbox pruning cannot undo it. */
  firstAnswer?: { conversationId: string; inputMessageId: string; answerMessageId: string };
  localArchivedAt?: number;
  /** Native CEO undo intent, durable before the Company binding is reversed. */
  seatUndoAuthorizedAt?: number;
  /** Exact principals witnessed on B before the durable CEO Company CAS. */
  seatUndoPrincipals?: string[];
  /** Only written after durable Company B->A CAS (or no Company seat ever existed). */
  seatUndoCompletedAt?: number;
};
const rescueDone = (job: Fallback): boolean =>
  job.stage === 'superseded-unoffered' ||
  job.stage === 'superseded-by-continuation' ||
  (job.stage === 'restored' && typeof job.seatUndoCompletedAt === 'number' &&
    Number.isSafeInteger(job.seatUndoCompletedAt) && job.seatUndoCompletedAt >= 0) ||
  (job.stage === 'migrated-archived' && Number.isSafeInteger(job.migratedArchivedAt)) ||
  (job.stage === 'stale-unproven' && job.staleUnprovenBy === 'ceo' &&
    typeof job.staleUnprovenClosedAt === 'number' &&
    Number.isSafeInteger(job.staleUnprovenClosedAt) && job.staleUnprovenClosedAt >= 0) ||
  (job.stage === 'discarded-by-ceo' && job.discardedBy === 'ceo' &&
    typeof job.discardedAt === 'number' && Number.isSafeInteger(job.discardedAt) && job.discardedAt >= 0);

function companyPrincipalsAt(company: CompanySnapshot, sessionId: string, conversationId: string): string[] {
  return [
    ...Object.entries(company.confirmedChatBindings).filter(([seat, binding]) =>
      company.company.seats.includes(seat) && binding.sessionId === sessionId &&
      binding.conversationId === conversationId).map(([seat]) => seat),
    ...Object.entries(company.chatBindings).filter(([role, id]) =>
      company.company.roles.some(value => value === role) && id === sessionId).map(([role]) => role)
  ].sort();
}
let ledger: Fallback[] | null = null;
let loading: Promise<void> | null = null;
let writes = Promise.resolve();
let originBindings: Array<{ token: string; browserId: string; slot?: ChatSlot }> | null = null;
const companyArchiveNotices = new Set<string>();
/** Rate-limit repeated identical auto-archive blockers; new reasons and first
 * failures are always recorded, without flooding the log every 15 seconds. */
const archiveDeferrals = new Map<string, { reason: string; at: number }>();
const ARCHIVE_DEFERRAL_NOTICE_MS = 10 * 60_000;
let monitor: NodeJS.Timeout | null = null;
let lastStaleProofReviewAt = 0;
let unwatchSource: (() => void) | null = null;
/** A native turn_end can be recorded before its canonical assistant final.
 * Recheck the same durable evidence on a bounded background cadence rather
 * than archiving on the first ACK or depending on callback arrival order. */
function monitorUnanswered(): void {
  const pending = ledger?.some(job => ['admitted', 'answered', 'locally-archived', 'archived', 'restore-pending', 'undo-ready'].includes(job.stage));
  if (!pending) {
    if (monitor) clearInterval(monitor);
    monitor = null;
  } else if (!monitor) {
    monitor = setInterval(() => {
      void reconcileResumeNewChatFallback().catch(error =>
        logWarn(`resume new-chat fallback: response reconciliation deferred: ${String(error)}`));
    }, 15_000);
    monitor.unref?.();
  }
  if (pending && !unwatchSource) {
    unwatchSource = onSessionChange(change => {
      if (!change.sessionIds?.length || !ledger?.some(job =>
        (job.stage === 'locally-archived' || job.stage === 'archived') &&
        change.sessionIds?.includes(job.sourceSessionId))) return;
      void reconcileResumeNewChatFallback().catch(error =>
        logWarn(`resume new-chat fallback: source activity reconciliation deferred: ${String(error)}`));
    });
  } else if (!pending && unwatchSource) {
    unwatchSource();
    unwatchSource = null;
  }
}

function inputId(token: string): string {
  const hex = createHash('sha256').update(`chatmarks-resume-newchat:${token}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
async function savedBrowserOrigins(): Promise<Array<{ token: string; browserId: string; slot?: ChatSlot }>> {
  if (!originBindings) {
    const saved = await readDurable<{ version: 1; entries: Array<{ token: string; browserId: string; slot?: ChatSlot }> }>(ORIGIN_KEY);
    originBindings = saved?.version === 1 && Array.isArray(saved.entries)
      ? saved.entries.filter(row => !!row && typeof row.token === 'string' &&
          typeof row.browserId === 'string' && /^[a-z0-9]{16,64}$/.test(row.browserId) &&
          (row.slot === undefined || [1, 2, 3].includes(row.slot))).slice(-512) : [];
  }
  return originBindings;
}
/** Capture the initiating page's browser identity before acknowledging the
 * saved handoff. The ordinary command WAL retires its last ticket on failure;
 * that must not erase account/profile custody across an app restart. */
export function persistResumeSourceBrowser(token: string, browserId: string | null, slot: ChatSlot | null = 1): Promise<void> {
  if (!browserId || !/^[a-z0-9]{16,64}$/.test(browserId) || !slot) return Promise.resolve();
  return serialize(async () => {
    const saved = await savedBrowserOrigins();
    const existing = saved.find(row => row.token === token);
    // A different slot/browser cannot supersede an already-fsynced ownership
    // claim for the same handoff token; the old durable ticket remains intact.
    if (existing && (existing.browserId !== browserId || (existing.slot ?? 1) !== slot))
      throw new Error('A origem persistida do Compact & Resume pertence a outro slot ou navegador.');
    const next = [...saved.filter(row => row.token !== token), { token, browserId, slot }].slice(-512);
    // The process cache must not claim browser ownership that never crossed
    // the durable write. On fsync failure retain the previous verified ledger.
    await writeDurableNow(ORIGIN_KEY, { version: 1, entries: next });
    originBindings = next;
  });
}

export async function readResumeSourceBrowser(token: string): Promise<string | null> {
  // Coordinate with an in-flight capture and do not infer a browser from
  // settings, another page, a URL, or the newest extension build.
  await writes;
  return (await savedBrowserOrigins()).find(row => row.token === token)?.browserId ?? null;
}
/** The saved token→browserId→slot is the only source-profile custody proof. */
export async function readResumeSourceSlot(token: string): Promise<ChatSlot | null> {
  await writes;
  const row = (await savedBrowserOrigins()).find(item => item.token === token);
  return row ? row.slot ?? 1 : null;
}
/** A durable reservation already owns this failed ticket's one New chat. */
export async function resumeNewChatFallbackReserved(token: string): Promise<boolean> {
  return serialize(async () => {
    const jobs = await load();
    await releaseOrphanedReservations(jobs);
    return jobs.some(job => job.failedToken === token &&
      job.stage !== 'orphan-expired' && !rescueDone(job));
  });
}
export type ResumeSeatTransferOffer = {
  token: string; inputId: string; principal: string; principals: string[];
  sourceSessionId: string; sourceConversationId: string;
  destinationSessionId: string; destinationConversationId: string;
  title: string; answerMessageId: string;
  stage: Fallback['stage'];
  action: 'transfer' | 'undo' | 'restore' | 'pending';
};

/** Read-only ledger evidence for the CEO's migrated-source archive cards.
 * A title/other B chat never substitutes for a firstAnswer persisted here. */
export type MigratedRescueEvidence = {
  token: string; inputId: string; sourceSessionId: string;
  sourceConversationId: string; handoffId: string; projectId: string | null;
  destinationConversationId: string | null; firstAnswerMessageId: string | null;
  stage: Fallback['stage']; acceptedAt: number;
};

export function migratedRescueEvidence(): Promise<MigratedRescueEvidence[]> {
  return serialize(async () => {
    const jobs = await load();
    const result: MigratedRescueEvidence[] = [];
    for (const job of jobs.slice(-128)) {
      const b = await getSession(job.inputId);
      if (!b || b.archivedAt || (b.projectId ?? null) !== job.projectId) continue;
      const answerProved = !!job.firstAnswer &&
        job.firstAnswer.conversationId === b.conversationId &&
        !!job.firstAnswer.inputMessageId && !!job.firstAnswer.answerMessageId;
      result.push({ token: job.failedToken, inputId: job.inputId,
        sourceSessionId: job.sourceSessionId, sourceConversationId: job.sourceConversationId,
        handoffId: job.handoffId, projectId: job.projectId,
        destinationConversationId: b.conversationId ?? null,
        firstAnswerMessageId: answerProved ? job.firstAnswer!.answerMessageId : null,
        stage: job.stage, acceptedAt: job.acceptedAt });
    }
    return result;
  });
}

/**
 * Archive is separately committed by archive-family WAL. This after-archive
 * idempotent receipt releases the prior fallback fence without deleting its
 * briefing or changing the firstAnswer proof. A crash in between leaves a
 * recoverable archived A and its original rescue ledger, never a new Send.
 */
export function finalizeMigratedRescueArchive(token: string, sourceId: string,
  archivedAt: number, proof: symbol): Promise<boolean> {
  return serialize(async () => {
    const { MIGRATED_ARCHIVE_NATIVE_PROOF } = await import('./resume-seat-transfer-proof.js');
    if (proof !== MIGRATED_ARCHIVE_NATIVE_PROOF) return false;
    const job = (await load()).find(row => row.failedToken === token &&
      row.sourceSessionId === sourceId);
    if (!job) return false;
    if (job.stage === 'migrated-archived' && job.migratedArchivedAt === archivedAt) return true;
    const a = await getSession(sourceId);
    if (!a || a.conversationId !== job.sourceConversationId ||
        a.archivedAt !== archivedAt || (a.projectId ?? null) !== job.projectId) return false;
    const previous = job.stage;
    job.stage = 'migrated-archived';
    job.migratedArchivedAt = archivedAt;
    job.migratedUnproven = !job.firstAnswer;
    try { await persist(); }
    catch (error) {
      job.stage = previous;
      delete job.migratedArchivedAt;
      delete job.migratedUnproven;
      throw error;
    }
    logInfo(`CEO arquivou resgate ${token.slice(0, 12)}: A ${sourceId}; primeira resposta ${job.migratedUnproven ? 'não provada' : 'provada'}; histórico mantido`);
    return true;
  });
}

/** Observation only. It is not proof that B did or did not send the briefing,
 * nor permission to move a Company seat or archive either conversation. */
export type StaleUnprovenRescueOffer = {
  token: string; inputId: string;
  sourceSessionId: string; sourceConversationId: string;
  destinationSessionId: string; destinationConversationId: string | null;
  sourceTitle: string; destinationTitle: string;
  stage: 'admitted' | 'answered'; acceptedAt: number;
  sourceUpdatedAt: number; destinationUpdatedAt: number;
  outboxState: InputEntry['state'];
  principals: string[];
  reason: 'age' | 'context';
};

async function staleUnprovenOffer(job: Fallback): Promise<StaleUnprovenRescueOffer | null> {
  if (job.firstAnswer || (job.stage !== 'admitted' && job.stage !== 'answered')) return null;
  const source = await getSession(job.sourceSessionId);
  const destination = await getSession(job.inputId);
  if (!source || source.conversationId !== job.sourceConversationId ||
      source.lastHandoffId !== job.handoffId || source.archivedAt ||
      (source.projectId ?? null) !== job.projectId || !destination ||
      destination.id !== job.inputId || destination.archivedAt ||
      (destination.projectId ?? null) !== job.projectId) return null;
  const threshold = getConfig().compaction.autoTokens;
  const old = Number.isFinite(job.acceptedAt) && Date.now() - job.acceptedAt >= STALE_RESCUE_REVIEW_MS;
  const large = threshold > 0 && source.contextTokens >= threshold * STALE_RESCUE_TOKEN_MULTIPLIER;
  if (!old && !large) return null;
  const input = (await listInputs()).find(row => row.id === job.inputId && row.sessionId === job.inputId &&
    row.opening === true);
  if (!input || !['queued', 'browser', 'sent', 'failed', 'cancelled'].includes(input.state)) return null;
  // There is no established answer to B and no authority to rebind a chair.
  // If someone already moved a role to B, this shortcut cannot safely undo it.
  const { getCompany } = await import('./company-store.js');
  const company = await getCompany();
  if (destination.conversationId &&
      companyPrincipalsAt(company, destination.id, destination.conversationId).length) return null;
  return {
    token: job.failedToken, inputId: job.inputId,
    sourceSessionId: source.id, sourceConversationId: job.sourceConversationId,
    destinationSessionId: destination.id, destinationConversationId: destination.conversationId,
    sourceTitle: source.title.slice(0, 120), destinationTitle: destination.title.slice(0, 120),
    stage: job.stage, acceptedAt: job.acceptedAt,
    sourceUpdatedAt: source.updatedAt, destinationUpdatedAt: destination.updatedAt,
    outboxState: input.state,
    principals: companyPrincipalsAt(company, source.id, job.sourceConversationId),
    reason: old ? 'age' : 'context'
  };
}

/** A read-only offer AFTER the same canonical first-answer reconciliation that
 * supplies transfer cards. No alternate journal-first/final heuristic. */
export async function listStaleUnprovenRescueOffers(): Promise<StaleUnprovenRescueOffer[]> {
  // The existing 15s monitor is the primary proof reader. When a CEO opens
  // this panel, perform a bounded catch-up for old records, but do not rescan
  // huge local journals on every Company UI refresh.
  if (Date.now() - lastStaleProofReviewAt >= STALE_RESCUE_PROOF_RECHECK_MS) {
    lastStaleProofReviewAt = Date.now();
    await reconcileResumeNewChatFallback();
  }
  return serialize(async () => {
    const jobs = (await load()).filter(row => !rescueDone(row)).slice(-32);
    const offers: StaleUnprovenRescueOffer[] = [];
    for (const job of jobs) {
      const offer = await staleUnprovenOffer(job);
      if (offer) offers.push(offer);
    }
    return offers;
  });
}

/** No ordinary API/COO/agent can pass this main-only proof. First fence B's
 * outbox durably, then and only then retire A's old blocking rescue in WAL.
 * A failed WAL write keeps A blocked and leaves B's canceled outbox intact. */
export function closeStaleUnprovenRescue(token: string, id: string,
  expected: StaleUnprovenRescueOffer, proof: symbol): Promise<boolean> {
  return serialize(async () => {
    const { STALE_RESCUE_NATIVE_PROOF } = await import('./resume-seat-transfer-proof.js');
    if (proof !== STALE_RESCUE_NATIVE_PROOF) return false;
    const job = (await load()).find(row => row.failedToken === token && row.inputId === id);
    if (!job || rescueDone(job)) return false;
    const offer = await staleUnprovenOffer(job);
    if (!offer || JSON.stringify(offer) !== JSON.stringify(expected)) return false;
    // A final may have arrived while the native dialog was open. The SAME
    // canonical store proof as ordinary reconciliation wins over stale closure.
    const currentInput = (await listInputs()).find(row => row.id === id);
    if (currentInput?.state === 'sent' && currentInput.messageId &&
        offer.destinationConversationId === currentInput.conversationId) {
      const answer = await readFirstOutboxAnswer(id, currentInput.conversationId!,
        currentInput.messageId, id);
      if (answer) {
        const still = await getSession(id);
        if (still?.conversationId === currentInput.conversationId && !still.archivedAt &&
            (still.projectId ?? null) === job.projectId) {
          const previousStage = job.stage;
          job.firstAnswer = { conversationId: currentInput.conversationId!,
            inputMessageId: currentInput.messageId, answerMessageId: answer.messageId };
          if (job.stage === 'admitted') job.stage = 'answered';
          try { await persist(); }
          catch (error) {
            delete job.firstAnswer;
            job.stage = previousStage;
            throw error;
          }
        }
        return false;
      }
    }
    if (!await fenceUnprovenRescueInput(id, proof)) return false;
    // Outbox changed to terminal but no provider outcome was inferred. Recheck
    // the exact A/B pair and the Company bindings after the separate fsync.
    const source = await getSession(job.sourceSessionId);
    const destination = await getSession(job.inputId);
    const { getCompany } = await import('./company-store.js');
    const company = await getCompany();
    if (job.firstAnswer || (job.stage !== 'admitted' && job.stage !== 'answered') ||
        !source || source.conversationId !== offer.sourceConversationId ||
        source.lastHandoffId !== job.handoffId || source.archivedAt ||
        source.updatedAt !== offer.sourceUpdatedAt ||
        (source.projectId ?? null) !== job.projectId ||
        !destination || destination.conversationId !== offer.destinationConversationId ||
        destination.updatedAt !== offer.destinationUpdatedAt ||
        (destination.projectId ?? null) !== job.projectId ||
        JSON.stringify(companyPrincipalsAt(company, source.id, job.sourceConversationId)) !==
          JSON.stringify(offer.principals) ||
        (destination.conversationId &&
          companyPrincipalsAt(company, destination.id, destination.conversationId).length)) return false;
    // No archival or Company move occurs here. Unlike the normal archive
    // path, a human-approved closure may release the old fence even while A
    // is working; the NEXT automatic Compact still requires its own normal
    // completed-turn boundary and is not started by this action.
    const previous = job.stage;
    job.stage = 'stale-unproven';
    job.staleUnprovenClosedAt = Date.now();
    job.staleUnprovenBy = 'ceo';
    try { await persist(); }
    catch (error) {
      job.stage = previous;
      delete job.staleUnprovenClosedAt;
      delete job.staleUnprovenBy;
      throw error;
    }
    logInfo(`CEO encerrou resgate sem prova de envio: ticket ${token.slice(0, 12)}, A ${source.id}, B ${destination.id}; vínculo preservado, novo envio não autorizado`);
    return true;
  });
}

/** Read-only card caption while rescued B still has no confirmed Company seat.
 * Admission is not a grant and is not first-answer proof. */
export function untransferredResumeSeatContext(destinationSessionId: string): Promise<{
  sourceSessionId: string; sourceTitle: string; seats: string[];
} | null> {
  return serialize(async () => {
    const job = (await load()).find(row =>
      row.inputId === destinationSessionId &&
      ['admitted', 'answered', 'locally-archived', 'archived'].includes(row.stage));
    if (!job) return null;
    const source = await getSession(job.sourceSessionId);
    const destination = await getSession(job.inputId);
    if (!source || !destination || source.conversationId !== job.sourceConversationId ||
        !destination.conversationId || (destination.projectId ?? null) !== job.projectId ||
        (source.projectId ?? null) !== job.projectId) return null;
    const { getCompany } = await import('./company-store.js');
    const company = await getCompany();
    const seats = Object.entries(company.confirmedChatBindings).filter(([seat, binding]) =>
      company.company.seats.includes(seat) && binding.sessionId === job.sourceSessionId &&
      binding.conversationId === job.sourceConversationId).map(([seat]) => seat).sort();
    if (!seats.length || Object.values(company.confirmedChatBindings).some(binding =>
      binding.sessionId === job.inputId)) return null;
    return { sourceSessionId: job.sourceSessionId, sourceTitle: source.title.slice(0, 120), seats };
  });
}

/** Read-only UI status: not a token or authority to send/transfer anything. */
export type ResumeNewChatRescueInfo = {
  destinationSessionId: string; destinationConversationId: string | null; title: string;
  stage: Fallback['stage']; canDiscard: boolean;
  sourceConversationId: string; destinationArchived: boolean;
};

async function answeredRescueDiscardSnapshot(job: Fallback): Promise<ResumeNewChatRescueInfo | null> {
  if (job.stage !== 'answered' || !job.firstAnswer) return null;
  const [source, destination] = await Promise.all([getSession(job.sourceSessionId), getSession(job.inputId)]);
  if (!source || !destination || source.conversationId === job.sourceConversationId ||
      !source.chatIds.includes(job.sourceConversationId) ||
      !Number.isSafeInteger(source.retiredChatAt?.[job.sourceConversationId]) ||
      (source.retiredChatAt?.[job.sourceConversationId] ?? 0) < job.acceptedAt ||
      (source.projectId ?? null) !== job.projectId ||
      destination.conversationId !== job.firstAnswer.conversationId || !destination.archivedAt ||
      (destination.projectId ?? null) !== job.projectId) return null;
  return {
    destinationSessionId: job.inputId, destinationConversationId: destination.conversationId,
    title: destination.title.slice(0, 120), stage: job.stage, canDiscard: true,
    sourceConversationId: job.sourceConversationId, destinationArchived: true
  };
}

/** CEO abandonment is narrower than stale-unproven closure: B must have a
 * durable first-answer proof, B must already be archived, and A's original
 * conversation must be durably retired. It never cancels/deletes B or moves a seat. */
export function discardAnsweredResumeNewChatRescue(sourceSessionId: string,
  expected: ResumeNewChatRescueInfo, proof: symbol): Promise<boolean> {
  return serialize(async () => {
    const { ANSWERED_RESCUE_DISCARD_NATIVE_PROOF } = await import('./resume-seat-transfer-proof.js');
    if (proof !== ANSWERED_RESCUE_DISCARD_NATIVE_PROOF) return false;
    const job = (await load()).find(row => row.sourceSessionId === sourceSessionId && !rescueDone(row));
    if (!job) return false;
    const current = await answeredRescueDiscardSnapshot(job);
    if (!current || JSON.stringify(current) !== JSON.stringify(expected)) return false;
    const previous = { stage: job.stage, discardedAt: job.discardedAt, discardedBy: job.discardedBy };
    job.stage = 'discarded-by-ceo';
    job.discardedAt = Date.now();
    job.discardedBy = 'ceo';
    try { await persist(); }
    catch (error) {
      job.stage = previous.stage;
      if (previous.discardedAt === undefined) delete job.discardedAt; else job.discardedAt = previous.discardedAt;
      if (previous.discardedBy === undefined) delete job.discardedBy; else job.discardedBy = previous.discardedBy;
      throw error;
    }
    logInfo(`CEO descartou acompanhamento do rescue respondido ${job.failedToken.slice(0, 12)}; A ${sourceSessionId}, B ${job.inputId}; histórico e vínculos preservados`);
    return true;
  });
}

export function resumeNewChatRescueInfo(sourceSessionId: string): Promise<ResumeNewChatRescueInfo | null> {
  return serialize(async () => {
    const jobs = await load();
    await retireRescuesSupersededByContinuation(jobs, sourceSessionId);
    const job = jobs.find(row => row.sourceSessionId === sourceSessionId && !rescueDone(row));
    if (!job) return null;
    const next = await getSession(job.inputId).catch(() => null);
    const discard = await answeredRescueDiscardSnapshot(job);
    return { destinationSessionId: job.inputId, destinationConversationId: next?.conversationId ?? null,
      title: next?.title ?? job.title, stage: job.stage, canDiscard: !!discard,
      sourceConversationId: job.sourceConversationId, destinationArchived: !!next?.archivedAt };
  });
}

/**
 * The reconciliation loop already verified and durably persisted B's first
 * outbox question + first answer in job.firstAnswer. This reader must never
 * recreate a second, possibly conflicting proof from a later journal page.
 */
async function provedAnswer(job: Fallback): Promise<{
  destinationConversationId: string; answerMessageId: string
} | null> {
  const proof = job.firstAnswer;
  if (!proof || !proof.conversationId || !proof.inputMessageId || !proof.answerMessageId) return null;
  const next = await getSession(job.inputId);
  if (!next?.conversationId || next.conversationId !== proof.conversationId ||
      next.archivedAt || (next.projectId ?? null) !== job.projectId) return null;
  return { destinationConversationId: proof.conversationId, answerMessageId: proof.answerMessageId };
}

/** Recheck on both sides of native consent. Ledger presence is never first-answer proof. */
export function verifiedResumeSeatTransfer(token: string, inputId: string): Promise<ResumeSeatTransferOffer | null> {
  return serialize(async () => {
    const jobs = await load();
    await settleNativeSeatUndo(jobs);
    const job = jobs.find(row => row.failedToken === token && row.inputId === inputId);
    if (!job || rescueDone(job) || !['answered', 'locally-archived', 'archived', 'restore-pending', 'undo-ready'].includes(job.stage)) return null;
    const { getCompany } = await import('./company-store.js');
    const company = await getCompany();
    const source = await getSession(job.sourceSessionId);
    if (!source || source.conversationId !== job.sourceConversationId ||
        source.lastHandoffId !== job.handoffId || (source.projectId ?? null) !== job.projectId) return null;
    const proof = await provedAnswer(job);
    if (!proof) return null;
    const from = companyPrincipalsAt(company, job.sourceSessionId, job.sourceConversationId);
    const to = companyPrincipalsAt(company, job.inputId, proof.destinationConversationId);
    // Transfer every existing principal on A atomically, so a co-located
    // role cannot strand the old chat after a single seat moves to B.
    if ((from.length === 0) === (to.length === 0)) return null;
    const principals = from.length ? from : to;
    const principal = principals.join(', ');
    const action: ResumeSeatTransferOffer['action'] = job.stage === 'restore-pending' ? 'pending' :
      from.length ? 'transfer' :
      source.archivedAt ? 'restore' : 'undo';
    if (action === 'transfer' && (source.archivedAt || job.stage !== 'answered')) return null;
    if (job.seatUndoAuthorizedAt && action === 'transfer') return null;
    return { token, inputId, principal, principals, sourceSessionId: source.id,
      sourceConversationId: job.sourceConversationId,
      destinationSessionId: job.inputId, destinationConversationId: proof.destinationConversationId,
      title: job.title, answerMessageId: proof.answerMessageId, stage: job.stage, action };
  });
}

export async function listResumeSeatTransferOffers(): Promise<ResumeSeatTransferOffer[]> {
  const jobs = await serialize(async () => (await load())
    .filter(row => ['answered', 'locally-archived', 'archived', 'restore-pending', 'undo-ready'].includes(row.stage))
    .map(row => ({ token: row.failedToken, inputId: row.inputId })).slice(-32));
  const results: ResumeSeatTransferOffer[] = [];
  for (const job of jobs) {
    const found = await verifiedResumeSeatTransfer(job.token, job.inputId);
    if (found) results.push(found);
  }
  return results;
}

/** Start the pre-existing CAS/provider-ACK restoration before a reversible seat undo. */
export function requestResumeSeatTransferRestore(token: string, inputId: string): Promise<boolean> {
  return serialize(async () => {
    const job = (await load()).find(row => row.failedToken === token && row.inputId === inputId);
    if (!job || !['locally-archived', 'archived'].includes(job.stage)) return false;
    job.stage = 'restore-pending';
    await persist();
    return true;
  }).then(async started => {
    if (started) await reconcileResumeNewChatFallback().catch(error =>
      logWarn('resume new-chat fallback: requested restore pending replay: ' + String(error)));
    return started;
  });
}

/** Release A only after the EXACT durable CEO Company B->A CAS, never from provider ACK. */
export function finishResumeSeatTransferUndo(token: string, inputId: string): Promise<boolean> {
  return serialize(async () => {
    const job = (await load()).find(row => row.failedToken === token && row.inputId === inputId);
    if (!job) return false;
    await settleNativeSeatUndo([job]);
    return rescueDone(job);
  });
}

/** Resume an interrupted CEO undo without regranting any role or sending a chat.
 * If Company already moved B->A, this is exactly the durable completion receipt. */
async function settleNativeSeatUndo(jobs: Fallback[]): Promise<void> {
  const pending = jobs.filter(row => row.seatUndoAuthorizedAt !== undefined &&
    (row.stage === 'answered' || row.stage === 'undo-ready'));
  if (!pending.length) return;
  const { getCompany } = await import('./company-store.js');
  const company = await getCompany();
  for (const job of pending) {
    const source = await getSession(job.sourceSessionId);
    const destination = await getSession(job.inputId);
    // Company writes its CEO audit in the SAME durable CAS as the B->A
    // binding. A matching pair alone could have come from an unrelated edit.
    const expectedAudit = ('CEO reversed rescue ' + job.failedToken.slice(0, 12) +
      ' for ' + (job.seatUndoPrincipals ?? []).join(', ') + ': ' +
      job.inputId + ' -> ' + job.sourceSessionId + '; firstAnswer ' +
      (job.firstAnswer?.answerMessageId ?? '')).slice(0, 400);
    if (!source || source.archivedAt || source.conversationId !== job.sourceConversationId ||
        (source.projectId ?? null) !== job.projectId ||
        !destination?.conversationId || destination.conversationId !== job.firstAnswer?.conversationId ||
        (destination.projectId ?? null) !== job.projectId ||
        !job.seatUndoPrincipals?.length ||
        !company.activities.some(activity => activity.actor === 'ceo' &&
          activity.kind === 'company' && activity.message === expectedAudit) ||
        JSON.stringify(companyPrincipalsAt(company, job.sourceSessionId, job.sourceConversationId)) !==
          JSON.stringify(job.seatUndoPrincipals) ||
        companyPrincipalsAt(company, job.inputId, destination.conversationId).length ||
        (job.stage === 'undo-ready' &&
          !providerUnarchiveConfirmed(job.sourceConversationId, `resume:${job.failedToken}:restore`))) continue;
    const previousStage = job.stage;
    const previousIntent = job.seatUndoAuthorizedAt;
    const previousPrincipals = job.seatUndoPrincipals;
    job.stage = 'restored';
    delete job.seatUndoAuthorizedAt;
    delete job.seatUndoPrincipals;
    job.seatUndoCompletedAt = Date.now();
    try { await persist(); }
    catch (error) {
      job.stage = previousStage;
      job.seatUndoAuthorizedAt = previousIntent;
      job.seatUndoPrincipals = previousPrincipals;
      delete job.seatUndoCompletedAt;
      throw error;
    }
  }
}

/** A trusted native undo first writes this intent; a crash after the Company CAS
 * can then finish the ledger without leaving A blocked forever. */
export function prepareResumeSeatTransferUndo(token: string, inputId: string,
  proof: symbol): Promise<boolean> {
  return serialize(async () => {
    const { RESUME_SEAT_NATIVE_PROOF } = await import('./resume-seat-transfer-proof.js');
    if (proof !== RESUME_SEAT_NATIVE_PROOF) return false;
    const job = (await load()).find(row => row.failedToken === token && row.inputId === inputId);
    if (!job || !['answered', 'undo-ready'].includes(job.stage) || rescueDone(job)) return false;
    const source = await getSession(job.sourceSessionId);
    if (!source || source.archivedAt) return false;
    const destination = await getSession(job.inputId);
    if (!destination?.conversationId || destination.conversationId !== job.firstAnswer?.conversationId) return false;
    const { getCompany } = await import('./company-store.js');
    const company = await getCompany();
    const held = companyPrincipalsAt(company, job.inputId, destination.conversationId);
    if (!held.length || companyPrincipalsAt(company, job.sourceSessionId, job.sourceConversationId).length) return false;
    if (job.stage === 'undo-ready' &&
        !providerUnarchiveConfirmed(job.sourceConversationId, `resume:${job.failedToken}:restore`)) return false;
    job.seatUndoAuthorizedAt ??= Date.now();
    job.seatUndoPrincipals ??= held;
    await persist();
    return true;
  });
}

/** Prevent a newer failed native ticket from replacing the saved handoff while
 * its one outbox-backed B is waiting for an answer or source archive. */
async function retireRescuesSupersededByContinuation(jobs: Fallback[], sourceSessionId: string): Promise<void> {
  // Only an admitted opening without a confirmed answer is a stale source
  // admission fence. Answered/archive/undo stages carry separate first-answer
  // and Company obligations which a newer continuation must not erase.
  const pending = jobs.filter(job => job.sourceSessionId === sourceSessionId && job.stage === 'admitted');
  if (!pending.length || !await getSession(sourceSessionId).catch(() => null)) return;
  // A different *current* conversation is not by itself proof: a stale or
  // uncommitted owner observation must never release an uncertain provider Send.
  // Serialize this decision and the ledger fsync with rebindSession's session
  // queue so that an intervening A<-C move cannot revive an admitted A.
  await withSessionMutationFence(sourceSessionId, async source => {
    if (!source.conversationId || !source.chatIds.includes(source.conversationId)) return;
    const superseded = pending.filter(job => {
      const edge = source.committedResumeHandoffBySource?.[job.sourceConversationId];
      return source.conversationId !== job.sourceConversationId &&
        source.chatIds.includes(job.sourceConversationId) &&
        // A later B→C or unrelated A→B move cannot serve as proof for A's
        // original continuation. The exact edge was fsynced with that rebind.
        !!edge && source.chatIds.includes(edge.to) && edge.to !== job.sourceConversationId &&
        source.retiredChatAt?.[job.sourceConversationId] === edge.retiredAt &&
        Number.isSafeInteger(edge.retiredAt) && edge.retiredAt >= job.acceptedAt;
    });
    if (!superseded.length) return;
    const previous = superseded.map(job => job.stage);
    for (const job of superseded) job.stage = 'superseded-by-continuation';
    try { await persist(); }
    catch (error) {
      superseded.forEach((job, index) => { job.stage = previous[index]!; });
      throw error;
    }
    for (const job of superseded) logInfo(
      `resume new-chat fallback: rescue ${job.failedToken.slice(0, 8)} superseded-by-continuation; old source is no longer current, no resend`);
  });
}

export async function resumeNewChatSourceHasRescue(sourceSessionId: string): Promise<boolean> {
  return serialize(async () => {
    const jobs = await load();
    await retireRescuesSupersededByContinuation(jobs, sourceSessionId);
    await releaseOrphanedReservations(jobs);
    await settleNativeSeatUndo(jobs);
    for (const job of jobs) {
      if (job.sourceSessionId !== sourceSessionId || rescueDone(job) ||
          !['reserved', 'orphan-expired', 'admitted'].includes(job.stage)) continue;
      // A newer completed source turn makes this old brief obsolete. This is
      // enough to retire an opening only if its Send was never offered. Anything
      // offered, sent, answered or ambiguous retains the existing CEO fence.
      if (!await sourceAdvancedAfterHandoff(sourceSessionId, job.handoffId)) continue;
      const source = await getSession(sourceSessionId);
      const destination = await getSession(job.inputId);
      if (!source || source.conversationId !== job.sourceConversationId ||
          source.lastHandoffId !== job.handoffId || source.archivedAt ||
          (source.projectId ?? null) !== job.projectId ||
          (destination && (destination.conversationId || destination.archivedAt ||
            (destination.projectId ?? null) !== job.projectId))) continue;
      const input = (await listInputs()).find(row => row.id === job.inputId);
      if (input) {
        if (!destination || !await retireNeverOfferedRescueInput(job.inputId)) continue;
      } else if (destination || (job.stage !== 'reserved' && job.stage !== 'orphan-expired')) {
        // Missing rows may be pruned AFTER admission. Absence is not evidence
        // of no provider Send; only a pre-admission reservation can use it.
        continue;
      }
      // The old B now has no Send authority; retire its ledger fence even if A
      // advanced again while the outbox fsync was pending. Leaving it open would
      // strand future auto-compaction behind a delivery we already cancelled.
      const previous = job.stage;
      job.stage = 'superseded-unoffered';
      try { await persist(); }
      catch (error) {
        // No in-memory permission to re-file until the supersession is durable.
        job.stage = previous;
        throw error;
      }
      logInfo(`resume new-chat fallback: retired never-offered obsolete rescue ${job.failedToken.slice(0, 8)} for ${sourceSessionId}; newer source work completed`);
    }
    // An expired unadmitted reservation still owns its original failed ticket.
    // The live retry may reclaim its input ID; a new compaction must not
    // supersede that ticket in the gap between expiry and retry.
    return jobs.some(job => job.sourceSessionId === sourceSessionId && !rescueDone(job));
  });
}
async function load(): Promise<Fallback[]> {
  if (ledger) return ledger;
  if (!loading) loading = (async () => {
    const saved = await readDurable<{ version: 1; jobs: Fallback[] }>(KEY);
    ledger = saved?.version === 1 && Array.isArray(saved.jobs) ? saved.jobs.filter(job =>
      !!job && typeof job.failedToken === 'string' && typeof job.inputId === 'string' &&
      typeof job.sourceBrowserId === 'string' && /^[a-z0-9]{16,64}$/.test(job.sourceBrowserId) &&
      (!job.firstAnswer || (typeof job.firstAnswer.conversationId === 'string' &&
        typeof job.firstAnswer.inputMessageId === 'string' &&
        typeof job.firstAnswer.answerMessageId === 'string')) &&
      ['reserved', 'orphan-expired', 'admitted', 'answered', 'locally-archived', 'archived', 'restore-pending', 'undo-ready', 'restored', 'stale-unproven', 'superseded-unoffered', 'superseded-by-continuation', 'migrated-archived', 'discarded-by-ceo'].includes(job.stage))
      .slice(-128).map(job => job.stage === 'restored' && !rescueDone(job)
        ? { ...job, stage: 'undo-ready' as const } : job) : [];
  })();
  await loading;
  monitorUnanswered();
  return ledger!;
}
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const result = writes.then(work, work);
  writes = result.then(() => undefined, () => undefined);
  return result;
}
async function persist(): Promise<void> {
  await writeDurableNow(KEY, { version: 1, jobs: ledger!.slice(-128) });
  monitorUnanswered();
}

/** A failed local opening can be retried only when no browser ever received an
 * offer/claim and there is no possible native send receipt. This is NOT the
 * same as a terminal failed/cancelled row: those may have reached ChatGPT. */
function neverOfferedFailedOpening(row: InputEntry, id: string): boolean {
  return row.id === id && row.sessionId === id && row.opening === true &&
    row.state === 'failed' && row.transportIntent === 'browser' &&
    !row.conversationId && !row.owner && row.offeredAt === undefined &&
    row.sendAuthorizedAt === undefined && row.deliveredAt === undefined &&
    !row.messageId && !row.cancelledByUser && !row.companionInputId &&
    !row.delivery && !row.attachmentDelivery && !row.images?.length &&
    !row.attachments?.length && !row.toolImages?.length;
}

/** Reclaim only an expired reservation with no possible provider delivery.
 * Either there is no outbox/local B, or the B exists solely as an unoffered
 * failed local opening with its exact stable ID. Ambiguous browser sends,
 * explicit cancellations and existing provider conversations stay fenced. */
async function releaseOrphanedReservations(jobs: Fallback[]): Promise<void> {
  const expired = jobs.filter(job => job.stage === 'reserved' &&
    Date.now() - job.acceptedAt >= RESERVATION_TTL_MS);
  if (!expired.length) return;
  const inputs = new Map((await listInputs()).map(row => [row.id, row]));
  for (const job of expired) {
    const input = inputs.get(job.inputId);
    const destination = await getSession(job.inputId);
    if (input) {
      if (!neverOfferedFailedOpening(input, job.inputId) || !destination ||
          destination.conversationId || destination.archivedAt ||
          (destination.projectId ?? null) !== job.projectId) continue;
    } else if (destination) continue;
    // Retain the historic identity in the ledger until the release is durable.
    // A replay after a failed write must still see the same reservation.
    job.stage = 'orphan-expired';
    await persist();
  }
}

async function admit(job: Fallback): Promise<boolean> {
  // start-input imports bridge to wake the browser. A static bridge -> fallback
  // -> start-input -> bridge cycle would initialize IPC schemas prematurely.
  const { sendPreparedDesktopOpening, retryNeverOfferedResumeOpening } = await import('./session/start-input.js');
  const brief = await savedBriefForNewChat(job.sourceSessionId, job.handoffId);
  const source = await getSession(job.sourceSessionId);
  if (!brief || !source || source.conversationId !== job.sourceConversationId ||
      source.lastHandoffId !== job.handoffId || source.archivedAt ||
      (source.projectId ?? null) !== job.projectId ||
      !(await recreationSourceQuiet(job.sourceSessionId, job.sourceConversationId, job.handoffId))) return false;
  const text = resumeBootstrapText(brief);
  if (text.length > MAX_CHATGPT_MESSAGE_CHARS) {
    logWarn(`resume new-chat fallback: saved briefing exceeds ChatGPT message limit for ${job.sourceSessionId}`);
    return false;
  }
  const previous = (await listInputs()).find(row => row.id === job.inputId);
  if (previous && neverOfferedFailedOpening(previous, job.inputId) && previous.text !== text) {
    logWarn(`resume new-chat fallback: refusing to change the saved brief for never-offered opening ${job.inputId}`);
    return false;
  }
  let entry: InputEntry | null;
  try {
    entry = previous && neverOfferedFailedOpening(previous, job.inputId)
      ? await retryNeverOfferedResumeOpening(job.inputId, true)
      : await sendPreparedDesktopOpening({ id: job.inputId, sessionId: null,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        text, mode: 'auto', dueAt: job.acceptedAt, model: null, reasoningEffort: null,
        authoredSource: 'text' });
  } catch (error) {
    logWarn(`resume new-chat fallback: could not prepare complete opening for ${job.sourceSessionId}: ${(error as Error).message}`);
    return false;
  }
  if (!entry || entry.id !== job.inputId || entry.state === 'failed' || entry.state === 'cancelled') return false;
  const created = await getSession(job.inputId);
  if (!created || (created.projectId ?? null) !== job.projectId)
    throw new Error('new chat was not created in the source project');
  await renameSession(job.inputId, job.title, 'manual');
  job.stage = 'admitted';
  await persist();
  logInfo(`resume new-chat fallback: input ${job.inputId} admitted for source ${job.sourceSessionId}; awaiting a real response before archive`);
  return true;
}

/** Once per failed handoff, including retries and restart. This is not an
 * alternative to the browser owner's consent fence: A must remain quiescent. */
export function startResumeNewChatFallback(sourceSessionId: string, sourceConversationId: string,
  handoffId: string, failedToken: string, sourceBrowserId: string | null = null): Promise<boolean> {
  return serialize(async () => {
    // The settings-selected browser is not authority for A's ChatGPT account.
    // If the originating page was never identified, do not deliver its brief.
    if (!sourceBrowserId || !/^[a-z0-9]{16,64}$/.test(sourceBrowserId)) return false;
    // Even an internal caller cannot introduce a guessed browser into the
    // durable outbox. The token→browserId must already have crossed fsync.
    const ownerSlot = await owningSlot(sourceSessionId);
    const verified = (await savedBrowserOrigins()).find(row => row.token === failedToken);
    if (!ownerSlot || !verified || verified.browserId !== sourceBrowserId ||
        (verified.slot ?? 1) !== ownerSlot ||
        !browserCarriesChatsInSlot(ownerSlot, sourceBrowserId)) return false;
    const jobs = await load();
    await retireRescuesSupersededByContinuation(jobs, sourceSessionId);
    await releaseOrphanedReservations(jobs);
    const existing = jobs.find(job => job.failedToken === failedToken);
    if (existing) {
      if ((existing.sourceSlot ?? 1) !== ownerSlot || existing.sourceBrowserId !== sourceBrowserId) return false;
      if (existing.stage === 'orphan-expired') {
        // Retry this exact failed handoff, reusing the same input id. No third
        // marked ticket and no new provider-bound input identity are minted.
        existing.stage = 'reserved';
        existing.acceptedAt = Date.now();
        await persist();
        return admit(existing);
      }
      return !rescueDone(existing) &&
        (existing.stage !== 'reserved' || await admit(existing));
    }
    // One answered rescue owns the source even if a subsequent failed ticket has
    // overwritten lastHandoffId. A new ticket must not create B2 while B1 waits
    // for the owner's inbox/archive to settle.
    if (jobs.some(job => job.sourceSessionId === sourceSessionId && !rescueDone(job))) return false;
    const source = await getSession(sourceSessionId);
    if (!source || source.conversationId !== sourceConversationId || source.archivedAt ||
        source.lastHandoffId !== handoffId ||
        !(await recreationSourceQuiet(sourceSessionId, sourceConversationId, handoffId))) return false;
    const nextId = inputId(failedToken);
    if (!await prepareRescueSlot(sourceSessionId, nextId, ownerSlot)) return false;
    const job: Fallback = { sourceSessionId, sourceConversationId, handoffId, failedToken,
      inputId: nextId, projectId: source.projectId ?? null,
      sourceBrowserId, sourceSlot: ownerSlot,
      title: source.title.slice(0, 120), acceptedAt: Date.now(), stage: 'reserved' };
    jobs.push(job);
    await persist();
    return admit(job);
  });
}

/** The outbox is otherwise offered to every eligible browser. Preserve the
 * initiating source browser's identity at BOTH offer and claim so a different
 * account cannot assume B after the marked-ticket channel failed. */
export async function resumeNewChatBrowserAllowed(inputId: string, browserId: string | null): Promise<boolean> {
  const job = (await load()).find(candidate => candidate.inputId === inputId);
  if (!job) return true;
  if (job.stage !== 'admitted' && job.stage !== 'answered') return false;
  if (!job.sourceBrowserId || job.sourceBrowserId !== browserId) return false;
  const slot = await owningSlot(job.sourceSessionId);
  const persisted = (await savedBrowserOrigins()).find(row => row.token === job.failedToken);
  if (!slot || (job.sourceSlot ?? 1) !== slot ||
      (persisted?.slot ?? 1) !== slot || persisted?.browserId !== browserId ||
      !browserCarriesChatsInSlot(slot, browserId)) return false;
  const source = await getSession(job.sourceSessionId);
  return !!source && source.conversationId === job.sourceConversationId &&
    source.lastHandoffId === job.handoffId && !source.archivedAt &&
    (source.projectId ?? null) === job.projectId &&
    await recreationSourceQuiet(job.sourceSessionId, job.sourceConversationId, job.handoffId);
}

/** A narrow exception to the user's globally selected browser preference:
 * a recovery input may instead go to the exact extension that owns A. Normal
 * inputs must never receive this exception merely because they are pending. */
export async function resumeNewChatPinnedToBrowser(inputId: string, browserId: string | null): Promise<boolean> {
  if (!browserId) return false;
  const job = (await load()).find(candidate => candidate.inputId === inputId);
  return !!job && job.sourceBrowserId === browserId &&
    await resumeNewChatBrowserAllowed(inputId, browserId);
}

/** A browser ACK alone is insufficient. Require an exact recorded final from B
 * and the first outbox input already sent to its bound native conversation. */
export function reconcileResumeNewChatFallback(sessionId?: string, conversationId?: string | null): Promise<void> {
  return serialize(async () => {
    const jobs = await load();
    await settleNativeSeatUndo(jobs);
    for (const job of jobs) {
      if (job.seatUndoAuthorizedAt || job.stage === 'reserved' || rescueDone(job) || job.stage === 'undo-ready' ||
          (sessionId && sessionId !== job.inputId && sessionId !== job.sourceSessionId)) continue;
      const archiveKey = `resume:${job.failedToken}`;
      const restoreKey = `${archiveKey}:restore`;
      if (job.stage === 'restore-pending') {
        // A provider unarchive ACK alone does not restore the local session.
        // Undo only our archivedAt generation, preserving a newer user archive.
        const source = await getSession(job.sourceSessionId);
        if (source?.archivedAt === job.localArchivedAt && job.localArchivedAt !== undefined) {
          const restored = await compareAndSetSessionArchived(
            job.sourceSessionId, job.localArchivedAt, false);
          if (!restored) continue;
        } else if (source?.archivedAt !== undefined) {
          continue;
        }
        // Keep the opposite provider intent alive across restarts and late ACKs.
        requestWorkerArchiveRestore([job.sourceConversationId], Date.now(), restoreKey, archiveKey);
        await workerArchiveWritten();
        if (providerUnarchiveConfirmed(job.sourceConversationId, restoreKey)) {
          // The remote ACK proves only that ChatGPT unarchived A. If a Company
          // seat moved to B, B->A still needs the CEO's durable Company CAS.
          const { getCompany } = await import('./company-store.js');
          const company = await getCompany();
          const { companyBoundPrincipal } = await import('./company-live.js');
          const hasCompanySeat = !!companyBoundPrincipal(company, job.inputId) ||
            !!companyBoundPrincipal(company, job.sourceSessionId) ||
            !!job.seatUndoAuthorizedAt;
          job.stage = hasCompanySeat ? 'undo-ready' : 'restored';
          if (!hasCompanySeat) job.seatUndoCompletedAt = Date.now();
          await persist();
        }
        continue;
      }
      if (job.stage === 'locally-archived' || job.stage === 'archived') {
        const current = await getSession(job.sourceSessionId);
        // The local archive is ours only at its exact recorded timestamp.
        // Evaluate source events with that immutable archive expectation.
        const quiet = !!current && current.conversationId === job.sourceConversationId &&
          current.lastHandoffId === job.handoffId &&
          (current.projectId ?? null) === job.projectId &&
          await recreationSourceQuiet(job.sourceSessionId, job.sourceConversationId, job.handoffId,
            false, job.handoffId, null, job.localArchivedAt ?? null);
        const { getCompany } = await import('./company-store.js');
        const { companyBoundPrincipal } = await import('./company-live.js');
        if ((!quiet || companyBoundPrincipal(await getCompany(), job.sourceSessionId)) &&
            !workerArchiveIntentAfter(job.sourceConversationId, archiveKey)) {
          // Once an archive has been enqueued, a newer user turn or Company binding
          // must supersede the provider PATCH, even if it was already leased.
          job.stage = 'restore-pending';
          await persist();
          const restored = await compareAndSetSessionArchived(job.sourceSessionId, job.localArchivedAt ?? null, false);
          if (!restored) continue;
          requestWorkerArchiveRestore([job.sourceConversationId], Date.now(), restoreKey, archiveKey);
          await workerArchiveWritten();
          continue;
        }
        if (job.stage === 'archived') continue;
      }
      const next = await getSession(job.inputId);
      if (!next?.conversationId || next.archivedAt ||
          (conversationId && next.conversationId !== conversationId) || next.projectId !== job.projectId) continue;
      // Freeze B before the journal read: a live summary may be mutated in place while we await.
      const firstConversationId = next.conversationId;
      if (job.firstAnswer) {
        // Never adopt a later B binding as the first chat, even when it has the same title.
        if (job.firstAnswer.conversationId !== firstConversationId) continue;
      } else {
        const row = (await listInputs()).find(entry => entry.id === job.inputId);
        if (!row || row.state !== 'sent' || !row.messageId || row.conversationId !== firstConversationId) continue;
        // The session store checks the first authored question, exact input id, one completed
        // generation and its sole final. It also rejects a newer question before that end.
        // Re-reading the whole journal here was redundant and could permanently strand a
        // successful rescue after B had accumulated more history.
        const answer = await readFirstOutboxAnswer(job.inputId, firstConversationId,
          row.messageId, job.inputId);
        if (!answer) continue;
        const current = await getSession(job.inputId);
        if (current?.conversationId !== firstConversationId || current.archivedAt ||
            current.projectId !== job.projectId) continue;
        const previousStage = job.stage;
        job.firstAnswer = { conversationId: firstConversationId,
          inputMessageId: row.messageId, answerMessageId: answer.messageId };
        if (job.stage === 'admitted') job.stage = 'answered';
        try { await persist(); }
        catch (error) {
          delete job.firstAnswer;
          job.stage = previousStage;
          throw error;
        }
      }
      const source = await getSession(job.sourceSessionId);
      if (!source || source.conversationId !== job.sourceConversationId ||
          source.lastHandoffId !== job.handoffId || (source.projectId ?? null) !== job.projectId) continue;
      // B is a distinct outbox-created session, not a continuation rebind of
      // A's existing Company seat. A CEO-confirmed seat/role must not silently
      // lose its grant when the old local session is archived. Keep A visible
      // until a separately authorized seat transfer is implemented.
      const { getCompany } = await import('./company-store.js');
      const { companyBoundPrincipal } = await import('./company-live.js');
      const boundPrincipal = companyBoundPrincipal(await getCompany(), job.sourceSessionId);
      if (boundPrincipal) {
        if (!companyArchiveNotices.has(job.inputId)) {
          companyArchiveNotices.add(job.inputId);
          logWarn(`resume new-chat fallback: source ${job.sourceSessionId} retains Company binding ${boundPrincipal}; archiving requires an authorized seat transfer`);
          if (companyArchiveNotices.size > 128) companyArchiveNotices.delete(companyArchiveNotices.values().next().value!);
        }
        continue;
      }
      // The local archive alone does not hide A in ChatGPT. Reuse the native
      // provider archive queue with a stable source key; its ACK is distinct
      // from the local session's archivedAt and survives process restarts.
      const ensureProviderArchive = async (): Promise<void> => {
        const now = await getSession(job.sourceSessionId);
        if (job.stage !== 'locally-archived' || !job.localArchivedAt ||
            now?.archivedAt !== job.localArchivedAt ||
            now.conversationId !== job.sourceConversationId ||
            now.lastHandoffId !== job.handoffId ||
            !(await recreationSourceQuiet(job.sourceSessionId, job.sourceConversationId, job.handoffId,
              false, job.handoffId, null, job.localArchivedAt)) ||
            companyBoundPrincipal(await getCompany(), job.sourceSessionId)) return;
        const key = `resume:${job.failedToken}`;
        if (!providerArchiveConfirmed(job.sourceConversationId, key)) {
          queueWorkerArchives([job.sourceConversationId], Date.now(), 0, true, key);
          await workerArchiveWritten();
        }
        if (providerArchiveConfirmed(job.sourceConversationId, key)) {
          job.stage = 'archived';
          await persist();
        }
      };
      // An archived source without our durable receipt might have been hidden
      // by the user or another workflow. Never take ownership of its remote
      // archive intent just because it happens to be locally archived.
      if (source.archivedAt) {
        if (job.stage === 'locally-archived' && source.archivedAt === job.localArchivedAt)
          await ensureProviderArchive();
        continue;
      }
      if (job.stage === 'locally-archived') continue;
      if (await (await import('./migrated-archive.js')).migratedArchiveSourceInFlight(job.sourceSessionId) ||
          !(await recreationSourceQuiet(job.sourceSessionId, job.sourceConversationId, job.handoffId))) continue;
      try {
        const archived = await archiveAnsweredResumeSourceLocally(job.sourceSessionId, {
          conversationId: job.sourceConversationId, updatedAt: source.updatedAt,
          archivedAt: source.archivedAt
        });
        if (!archived.archivedAt) continue;
        // A user may have resumed A while the local archival disk write was in
        // flight. Do not queue a provider PATCH; undo only the archive timestamp
        // this recovery itself just wrote, never someone else's newer action.
        if (!(await recreationSourceQuiet(job.sourceSessionId, job.sourceConversationId, job.handoffId,
              false, job.handoffId, null, archived.archivedAt)) ||
            companyBoundPrincipal(await getCompany(), job.sourceSessionId)) {
          await compareAndSetSessionArchived(job.sourceSessionId, archived.archivedAt, false);
          continue;
        }
        job.stage = 'locally-archived';
        job.localArchivedAt = archived.archivedAt;
        await persist();
        await ensureProviderArchive();
        logInfo(`resume new-chat fallback: source ${job.sourceSessionId} locally archived after new chat ${job.inputId} answered; provider ACK ${providerArchiveConfirmed(job.sourceConversationId, `resume:${job.failedToken}`) ? 'confirmed' : 'pending'}`);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const previous = archiveDeferrals.get(job.sourceSessionId);
        if (!previous || previous.reason !== reason || Date.now() - previous.at >= ARCHIVE_DEFERRAL_NOTICE_MS) {
          logWarn(`resume new-chat fallback: archive deferred for ${job.sourceSessionId}: ${reason}`);
          archiveDeferrals.set(job.sourceSessionId, { reason, at: Date.now() });
          if (archiveDeferrals.size > 128) archiveDeferrals.delete(archiveDeferrals.keys().next().value!);
        }
      }
    }
  });
}

/** On restart only reconcile prior admissions; never manufacture a new send
 * from an in-memory timer or an unproven response. */
export function recoverResumeNewChatFallback(): Promise<void> {
  return serialize(async () => {
    const jobs = await load();
    await releaseOrphanedReservations(jobs);
    for (const job of jobs.filter(entry => entry.stage === 'reserved')) {
      // A crash can land between the durable reservation and the outbox ACK.
      // The same id and acceptedAt replay the exact existing row, never a new
      // request. A new user turn in A still blocks an unadmitted recovery.
      try { await admit(job); }
      catch (error) { logWarn(`resume new-chat fallback: reserved admission recovery failed: ${String(error)}`); }
    }
  }).then(() => reconcileResumeNewChatFallback());
}

export function resetResumeNewChatFallbackForTests(): void {
  if (monitor) clearInterval(monitor);
  unwatchSource?.(); unwatchSource = null;
  monitor = null;
  lastStaleProofReviewAt = 0;
  ledger = null; loading = null; writes = Promise.resolve(); originBindings = null;
  companyArchiveNotices.clear();
  archiveDeferrals.clear();
}
