/** A single recovery after a Compact & Resume ticket failed twice before Send.
 *
 * Unlike the marked-ticket transport, this uses the existing desktop New chat
 * outbox. A reservation is durable before admission, and its id is derived from
 * the failed continuation: recovery/restart cannot send the same brief twice.
 * A remains unarchived until B has a recorded final answer to that first input.
 */
import { createHash } from 'node:crypto';
import { readDurable, writeDurableNow } from './durable.js';
import { compareAndSetSessionArchived, getSession, readFirstOutboxAnswer, renameSession } from './session/store.js';
import { savedBriefForNewChat, recreationSourceQuiet } from './session/continuation.js';
import { listInputs, type InputEntry } from './session/input.js';
import { archiveAnsweredResumeSourceLocally } from './session/local-archive.js';
import { providerArchiveConfirmed, providerUnarchiveConfirmed, queueWorkerArchives,
  requestWorkerArchiveRestore, workerArchiveIntentAfter, workerArchiveWritten } from './worker-archive.js';
import { resumeBootstrapText } from './session/handoff.js';
import { logInfo, logWarn } from './logger.js';
import { onSessionChange } from './session/recorder.js';
import type { CompanySnapshot } from '../shared/company.js';

const KEY = 'resume-newchat-fallback';
const ORIGIN_KEY = 'resume-newchat-browser-origins';
const RESERVATION_TTL_MS = 10 * 60_000;
type Fallback = {
  sourceSessionId: string; sourceConversationId: string; handoffId: string;
  failedToken: string; inputId: string; projectId: string | null;
  title: string; acceptedAt: number; sourceBrowserId?: string;
  stage: 'reserved' | 'orphan-expired' | 'admitted' | 'answered' | 'locally-archived' | 'archived' | 'restore-pending' | 'undo-ready' | 'restored';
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
  job.stage === 'restored' && typeof job.seatUndoCompletedAt === 'number' &&
  Number.isSafeInteger(job.seatUndoCompletedAt) && job.seatUndoCompletedAt >= 0;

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
let originBindings: Array<{ token: string; browserId: string }> | null = null;
const companyArchiveNotices = new Set<string>();
let monitor: NodeJS.Timeout | null = null;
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
async function savedBrowserOrigins(): Promise<Array<{ token: string; browserId: string }>> {
  if (!originBindings) {
    const saved = await readDurable<{ version: 1; entries: Array<{ token: string; browserId: string }> }>(ORIGIN_KEY);
    originBindings = saved?.version === 1 && Array.isArray(saved.entries)
      ? saved.entries.filter(row => !!row && typeof row.token === 'string' &&
          typeof row.browserId === 'string' && /^[a-z0-9]{16,64}$/.test(row.browserId)).slice(-512) : [];
  }
  return originBindings;
}
/** Capture the initiating page's browser identity before acknowledging the
 * saved handoff. The ordinary command WAL retires its last ticket on failure;
 * that must not erase account/profile custody across an app restart. */
export function persistResumeSourceBrowser(token: string, browserId: string | null): Promise<void> {
  if (!browserId || !/^[a-z0-9]{16,64}$/.test(browserId)) return Promise.resolve();
  return serialize(async () => {
    const saved = await savedBrowserOrigins();
    const next = [...saved.filter(row => row.token !== token), { token, browserId }].slice(-512);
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
export function resumeNewChatRescueInfo(sourceSessionId: string): Promise<{
  destinationSessionId: string; destinationConversationId: string | null; title: string; stage: Fallback['stage']
} | null> {
  return serialize(async () => {
    const job = (await load()).find(row => row.sourceSessionId === sourceSessionId && !rescueDone(row));
    if (!job) return null;
    const next = await getSession(job.inputId).catch(() => null);
    return { destinationSessionId: job.inputId, destinationConversationId: next?.conversationId ?? null,
      title: next?.title ?? job.title, stage: job.stage };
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
export async function resumeNewChatSourceHasRescue(sourceSessionId: string): Promise<boolean> {
  return serialize(async () => {
    const jobs = await load();
    await releaseOrphanedReservations(jobs);
    await settleNativeSeatUndo(jobs);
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
      ['reserved', 'orphan-expired', 'admitted', 'answered', 'locally-archived', 'archived', 'restore-pending', 'undo-ready', 'restored'].includes(job.stage))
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
  const { sendDesktopInput } = await import('./session/start-input.js');
  const brief = await savedBriefForNewChat(job.sourceSessionId, job.handoffId);
  const source = await getSession(job.sourceSessionId);
  if (!brief || !source || source.conversationId !== job.sourceConversationId ||
      source.lastHandoffId !== job.handoffId || source.archivedAt ||
      (source.projectId ?? null) !== job.projectId ||
      !(await recreationSourceQuiet(job.sourceSessionId, job.sourceConversationId, job.handoffId))) return false;
  const text = resumeBootstrapText(brief);
  if (text.length > 64_000) {
    logWarn(`resume new-chat fallback: saved briefing exceeds outbox limit for ${job.sourceSessionId}`);
    return false;
  }
  const previous = (await listInputs()).find(row => row.id === job.inputId);
  const entry = previous && neverOfferedFailedOpening(previous, job.inputId)
    ? await (await import('./session/start-input.js')).retryNeverOfferedResumeOpening(job.inputId)
    : await sendDesktopInput({ id: job.inputId, sessionId: null,
      ...(job.projectId ? { projectId: job.projectId } : {}),
      text, mode: 'auto', dueAt: job.acceptedAt, model: null, reasoningEffort: null,
      authoredSource: 'text' });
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
    const verified = (await savedBrowserOrigins()).find(row => row.token === failedToken)?.browserId;
    if (verified !== sourceBrowserId) return false;
    const jobs = await load();
    await releaseOrphanedReservations(jobs);
    const existing = jobs.find(job => job.failedToken === failedToken);
    if (existing) {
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
    const job: Fallback = { sourceSessionId, sourceConversationId, handoffId, failedToken,
      inputId: inputId(failedToken), projectId: source.projectId ?? null,
      sourceBrowserId,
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
      if (job.seatUndoAuthorizedAt || job.stage === 'reserved' || job.stage === 'restored' || job.stage === 'undo-ready' ||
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
        job.firstAnswer = { conversationId: firstConversationId,
          inputMessageId: row.messageId, answerMessageId: answer.messageId };
        if (job.stage === 'admitted') job.stage = 'answered';
        await persist();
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
      if (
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
        logWarn(`resume new-chat fallback: archive deferred for ${job.sourceSessionId}: ${String(error)}`);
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
  ledger = null; loading = null; writes = Promise.resolve(); originBindings = null;
  companyArchiveNotices.clear();
}
