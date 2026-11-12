/** A single recovery after a Compact & Resume ticket failed twice before Send.
 *
 * Unlike the marked-ticket transport, this uses the existing desktop New chat
 * outbox. A reservation is durable before admission, and its id is derived from
 * the failed continuation: recovery/restart cannot send the same brief twice.
 * A remains unarchived until B has a recorded final answer to that first input.
 */
import { createHash } from 'node:crypto';
import { readDurable, writeDurableNow } from './durable.js';
import { compareAndSetSessionArchived, getSession, readFirstOutboxAnswer, readEvents, renameSession } from './session/store.js';
import { savedBriefForNewChat, recreationSourceQuiet } from './session/continuation.js';
import { listInputs, type InputEntry } from './session/input.js';
import { archiveAnsweredResumeSourceLocally } from './session/local-archive.js';
import { providerArchiveConfirmed, providerUnarchiveConfirmed, queueWorkerArchives,
  requestWorkerArchiveRestore, workerArchiveIntentAfter, workerArchiveWritten } from './worker-archive.js';
import { resumeBootstrapText } from './session/handoff.js';
import { logInfo, logWarn } from './logger.js';
import { onSessionChange } from './session/recorder.js';

const KEY = 'resume-newchat-fallback';
const ORIGIN_KEY = 'resume-newchat-browser-origins';
const RESERVATION_TTL_MS = 10 * 60_000;
type Fallback = {
  sourceSessionId: string; sourceConversationId: string; handoffId: string;
  failedToken: string; inputId: string; projectId: string | null;
  title: string; acceptedAt: number; sourceBrowserId?: string;
  stage: 'reserved' | 'orphan-expired' | 'admitted' | 'answered' | 'locally-archived' | 'archived' | 'restore-pending' | 'restored';
  localArchivedAt?: number;
};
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
  const pending = ledger?.some(job => ['admitted', 'answered', 'locally-archived', 'archived', 'restore-pending'].includes(job.stage));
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
/** Capture the initiating page's browser identity before acknowledging the
 * saved handoff. The ordinary command WAL retires its last ticket on failure;
 * that must not erase account/profile custody across an app restart. */
export function persistResumeSourceBrowser(token: string, browserId: string | null): Promise<void> {
  if (!browserId || !/^[a-z0-9]{16,64}$/.test(browserId)) return Promise.resolve();
  return serialize(async () => {
    if (!originBindings) {
      const saved = await readDurable<{ version: 1; entries: Array<{ token: string; browserId: string }> }>(ORIGIN_KEY);
      originBindings = saved?.version === 1 && Array.isArray(saved.entries)
        ? saved.entries.filter(row => !!row && typeof row.token === 'string' &&
            typeof row.browserId === 'string' && /^[a-z0-9]{16,64}$/.test(row.browserId)).slice(-512) : [];
    }
    originBindings = [...originBindings.filter(row => row.token !== token), { token, browserId }].slice(-512);
    await writeDurableNow(ORIGIN_KEY, { version: 1, entries: originBindings });
  });
}

export async function readResumeSourceBrowser(token: string): Promise<string | null> {
  // Coordinate with an in-flight capture and do not infer a browser from
  // settings, another page, a URL, or the newest extension build.
  await writes;
  if (!originBindings) {
    const saved = await readDurable<{ version: 1; entries: Array<{ token: string; browserId: string }> }>(ORIGIN_KEY);
    originBindings = saved?.version === 1 && Array.isArray(saved.entries)
      ? saved.entries.filter(row => !!row && typeof row.token === 'string' &&
          typeof row.browserId === 'string' && /^[a-z0-9]{16,64}$/.test(row.browserId)).slice(-512) : [];
  }
  return originBindings.find(row => row.token === token)?.browserId ?? null;
}
/** A durable reservation already owns this failed ticket's one New chat. */
export async function resumeNewChatFallbackReserved(token: string): Promise<boolean> {
  return serialize(async () => {
    const jobs = await load();
    await releaseOrphanedReservations(jobs);
    return jobs.some(job => job.failedToken === token &&
      job.stage !== 'orphan-expired' && job.stage !== 'restored');
  });
}
/** Prevent a newer failed native ticket from replacing the saved handoff while
 * its one outbox-backed B is waiting for an answer or source archive. */
export async function resumeNewChatSourceHasRescue(sourceSessionId: string): Promise<boolean> {
  return serialize(async () => {
    const jobs = await load();
    await releaseOrphanedReservations(jobs);
    // An expired unadmitted reservation still owns its original failed ticket.
    // The live retry may reclaim its input ID; a new compaction must not
    // supersede that ticket in the gap between expiry and retry.
    return jobs.some(job => job.sourceSessionId === sourceSessionId && job.stage !== 'restored');
  });
}
async function load(): Promise<Fallback[]> {
  if (ledger) return ledger;
  if (!loading) loading = (async () => {
    const saved = await readDurable<{ version: 1; jobs: Fallback[] }>(KEY);
    ledger = saved?.version === 1 && Array.isArray(saved.jobs) ? saved.jobs.filter(job =>
      !!job && typeof job.failedToken === 'string' && typeof job.inputId === 'string' &&
      typeof job.sourceBrowserId === 'string' && /^[a-z0-9]{16,64}$/.test(job.sourceBrowserId) &&
      ['reserved', 'orphan-expired', 'admitted', 'answered', 'locally-archived', 'archived', 'restore-pending', 'restored'].includes(job.stage)).slice(-128) : [];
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
      return existing.stage !== 'restored' &&
        (existing.stage !== 'reserved' || await admit(existing));
    }
    // One answered rescue owns the source even if a subsequent failed ticket has
    // overwritten lastHandoffId. A new ticket must not create B2 while B1 waits
    // for the owner's inbox/archive to settle.
    if (jobs.some(job => job.sourceSessionId === sourceSessionId && job.stage !== 'restored')) return false;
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
    for (const job of jobs) {
      if (job.stage === 'reserved' || job.stage === 'restored' ||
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
          job.stage = 'restored';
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
      const row = (await listInputs()).find(entry => entry.id === job.inputId);
      if (!row || row.state !== 'sent' || !row.messageId || row.conversationId !== next.conversationId) continue;
      const answer = await readFirstOutboxAnswer(job.inputId, next.conversationId,
        row.messageId, job.inputId);
      if (!answer) continue;
      // A late unrelated final is not proof that B answered the original
      // briefing. Require the exact first outbox question in B's canonical
      // journal and no intervening user question before that final.
      const questions = (await readEvents(job.inputId, { kinds: ['user_message'] }))
        .filter((event): event is Extract<typeof event, { kind: 'user_message' }> => event.kind === 'user_message' &&
          (event.conversationId ?? next.conversationId) === next.conversationId);
      const own = questions.find(event => event.kind === 'user_message' &&
        event.messageId === row.messageId && event.inputId === job.inputId);
      // readFirstOutboxAnswer already scoped the proof to the turn that followed this first input;
      // questions the conversation received afterwards do not undo it.
      if (!own) continue;
      const laterQuestion = questions.filter(event => event !== own && (event.origin ?? event.seq) > (own.origin ?? own.seq))
        .sort((a, b) => (a.origin ?? a.seq) - (b.origin ?? b.seq))[0];
      if (laterQuestion) {
        // The conversation went on: the proof stays only if the exact final that answered the first input
        // was recorded before that later question.
        const final = (await readEvents(job.inputId, { kinds: ['assistant_message'] }))
          .find(event => event.kind === 'assistant_message' && event.messageId === answer.messageId);
        if (!final || final.seq > laterQuestion.seq) continue;
      }
      if (job.stage === 'admitted') { job.stage = 'answered'; await persist(); }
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
