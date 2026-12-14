/**
 * The one-time transaction that moves a local session from one ChatGPT chat to another.
 *
 * Compact & Resume is not "summarise, then start again somewhere else". The local session is
 * the durable identity — its recorded history, its title, its workspace, its handoffs, and
 * the swarm it may be coordinating all belong to it — and chats A and B are only two ChatGPT
 * frontends attached to it in turn. So there is exactly one state-transfer mechanism here,
 * the rebind, and the handoff brief is *model context only*: it exists so the model in chat
 * B knows what was happening, not so the app can reconstruct anything from it.
 *
 * ## The transaction
 *
 *   open    — the user pressed the button. The prime binding is pinned so the run does not
 *             die when chat A goes away, and nothing else has changed yet.
 *   summary — ChatGPT's final answer for that exact compaction turn arrived and was stored
 *             as the handoff. Only now is there anything worth opening a chat for.
 *   claim   — one replacement chat, and only one, takes this continuation. A second claimant
 *             is refused rather than served, which is what stops two chats from both
 *             believing they are the continuation.
 *   commit  — chat B proved it exists and accepted the handoff, so the session moves.
 *   abort   — anything went wrong. The session stays attached to chat A, which is the
 *             failure mode every step is arranged around.
 *
 * ## Why commit cannot half-happen
 *
 * The commit is three phases, in this order and for this reason:
 *
 *   preflight — everything that could *decline* is asked before anything is written, and the
 *               answers are pinned. The swarm handover is the one that matters: it is frozen
 *               here, and a session that is a run's prime with no usable handover is refused
 *               outright rather than moved without its swarm.
 *   durable   — the session rebind, the only step that can fail. It stages the change, writes
 *               it atomically, and publishes it into memory only once the write has landed, so
 *               a failure leaves chat A attached in memory *and* on disk. On failure the
 *               preflight is undone: the freeze is released and the transaction is claimable
 *               again.
 *   publish   — the live recorder mapping, the workspace key, the swarm's prime binding. Pure
 *               in-memory map work, none of it able to throw or to change its mind, running
 *               only once the durable record already says chat B.
 *
 * So there is no window in which the session is in B while the workspace or the swarm is
 * still in A. The one thing the publish phase can still find missing is the run itself, if it
 * ended while the write was in flight — and a run that no longer exists has no prime left in
 * chat A to be inconsistent with.
 *
 * The commit owner is reserved synchronously, before its durable state is published, so two
 * replacement chats racing to commit cannot both pass the check. Checkpoint serialization
 * also orders cancellation against that write. Nothing else may move the state
 * backwards out of `committing` — see {@link claimContinuationNow}, which is monotonic for
 * exactly that reason.
 */

import { randomBytes } from 'node:crypto';
import { isProModel } from '../../shared/chat-models.js';
import { continuationMarkerOf, isReasoningEffort, type Handoff, type ReasoningEffort, type SessionEvent, type SessionSummary } from '../../shared/session.js';
import {
  isAccountMigrationCorrelation,
  sameAccountMigrationCorrelation,
  type AccountMigrationCorrelation
} from '../../shared/account-migration.js';
import { MAX_COMPACT_FOCUS_CHARS } from '../../shared/handoff.js';
import { logInfo, logWarn } from '../logger.js';
import { recordHistoryTelemetry } from '../history-telemetry.js';
import {
  PRIME_ID,
  agentForOwnedConversation,
  primeOwnershipFence,
  beginPrimeTransfer,
  cancelPrimeTransfer,
  commitPrimeTransfer,
  freezePrimeTransfer,
  thawPrimeTransfer
} from '../agents.js';
import { clearChatWorkspace, moveChatWorkspace, workspaceForChat } from '../workspace.js';
import { clearGoalObjective, clearGoalSwitch, goalObjectiveFor, goalSwitchFor, moveGoalObjective, moveGoalSwitch, retireGoalDraftsFor } from '../goal.js';
import { goalObjectiveSavePending, moveInterruptedGoalForResumeNow, retireMovedGoalFence } from '../goal.js';
import { writeDurableNow, writeDurableNowIf, writeDurableSoon, writeDurableSnapshotSoon } from '../durable.js';
import { accountMigrationPrincipalBlocked } from './account-migration.js';
import { handoffContinuationId, handoffMatchesContinuation, prepareHandoff, resumeBootstrapMatches } from './handoff.js';
import { ensureHandoffRecorded, liveConversations, recordHandoff, recordNote, rebindConversation } from './recorder.js';
import { endResumeClaim, noteResumeClaim, noteResumeDispatch, resetResumeGate } from './resume-gate.js';
import {
  ensureCommittedResumeHandoff,
  findSessionByConversation,
  getSession,
  readEvents,
  readHandoff,
  refuseAutomaticCompactionNow,
  rebindSession,
  withSessionMutationFence
} from './store.js';

/**
 * How long a continuation may stay open.
 *
 * Long enough for a slow generation plus a browser that has to be launched, short enough
 * that an abandoned one releases the prime binding and lets an unattended run end rather
 * than staying transferable indefinitely.
 */
export const CONTINUATION_TTL_MS = 10 * 60_000;

/**
 * The normal writing deadline for a manual handoff brief.
 *
 * The browser gets three recovery pickups five minutes apart while ChatGPT is writing the
 * brief. Keep this phase open long enough for all three attempts plus a reconnect window;
 * once a brief is captured, app-paced phases return to CONTINUATION_TTL_MS.
 */
export const CONTINUATION_WRITING_TTL_MS = 30 * 60_000;

/**
 * The longer writing deadline for a manual ticket whose frozen source selection is Pro.
 *
 * Pro reasoning is not part of the visible transcript, so a brief it spends twenty minutes
 * thinking about produces no text growth and never renews `touchedAt` — the ordinary clock
 * then sweeps a perfectly healthy generation as "took too long". Only the `awaiting-summary`
 * phase uses this: once the brief is captured, opening chat B is app-paced work that keeps
 * the ordinary clock. An unobserved (null) selection keeps the ordinary clock too, because
 * unknown identity never widens a deadline.
 */
export const CONTINUATION_PRO_WRITING_TTL_MS = 60 * 60_000;

/**
 * How long an automatic handover may run once it has actually been asked for.
 *
 * An auto-compaction ticket has no clock while it is only intended: the chat may be mid-turn
 * for hours before it is safe to ask for the brief. But from the moment the brief request is
 * on its way, the source chat is refused every tool until the handover lands in the new chat,
 * so a handover the model never finishes must not fence that chat for good. Six hours is far
 * beyond any real handover (the one on 2026-09-01 took eleven minutes) and short enough that
 * the chat gets its tools back the same day; its next working turn opens a fresh ticket.
 */
export const AUTOMATIC_HANDOVER_TTL_MS = 6 * 60 * 60_000;

export type ContinuationState =
  /** Waiting for ChatGPT's final answer to the compaction turn. */
  | 'awaiting-summary'
  /** The brief is stored; waiting for a replacement chat to claim it. */
  | 'awaiting-chat'
  /** A replacement chat has claimed it and is being opened. */
  | 'claimed'
  /** The durable commit intent has landed; the rebind is in flight. */
  | 'committing'
  /** The destination Send is ambiguous and bounded pickup recovery is exhausted. */
  | 'needs-decision'
  | 'committed'
  | 'aborted';

/**
 * The four durable positions of one prompt, in order.
 *
 * The pair in the middle is the whole point. `attempted-unresolved` is written *before* anything
 * touches the composer's Send, so it is a proof that nothing was dispatched — a document that
 * dies here left no request behind, and the claim can be handed on. `dispatched-unresolved` is
 * written *before the click* and therefore means the opposite: this may or may not have reached
 * ChatGPT, and nothing local can tell which, because the click happens first and the acceptance
 * evidence arrives seconds later. That one is never replayed.
 */
export type ContinuationSendState =
  | 'not-attempted'
  | 'attempted-unresolved'
  | 'dispatched-unresolved'
  | 'sent';

export interface ContinuationSendCheckpoint {
  state: ContinuationSendState;
  /** ChatGPT's stable server-authored user-message id, once the marked prompt is visible. */
  messageId: string | null;
  /**
   * Source only, from the dispatch: the chat's newest user message just before the click, and
   * when the click was armed. A later document that still shows that same message as the newest
   * proves the click never reached ChatGPT (see releaseUndeliveredSourceDispatchNow).
   */
  before?: string | null;
  dispatchedAt?: number;
  /** The reloaded page proved this exact dispatch absent; a later positive ACK still wins until abort. */
  undeliveredAt?: number;
}

/** How long after the armed click a document may prove that ChatGPT never received it. */
export const SOURCE_UNDELIVERED_AFTER_MS = 15_000;

export interface ContinuationDestinationCheckpoint extends ContinuationSendCheckpoint {
  /** Chat B, learned from the page that contains the marked bootstrap message. */
  conversationId: string | null;
}

export interface SlotMigrationProof {
  slot: import('../../shared/slots.js').ChatSlot;
  accountHash: string;
  bindingEpoch: number;
}
export interface SlotMigrationBinding {
  id: string;
  source: SlotMigrationProof;
  target: SlotMigrationProof;
  localProjectId: string | null;
  projectReady: boolean;
}
let currentSlotMigrationProof: ((slot: import('../../shared/slots.js').ChatSlot) => SlotMigrationProof | null | Promise<SlotMigrationProof | null>) | null = null;
export function configureSlotMigrationProofReader(
  reader: (slot: import('../../shared/slots.js').ChatSlot) => SlotMigrationProof | null | Promise<SlotMigrationProof | null>
): void { currentSlotMigrationProof = reader; }
function validSlotMigration(value: unknown): value is SlotMigrationBinding {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<SlotMigrationBinding>;
  const proof = (item: unknown): item is SlotMigrationProof => !!item && typeof item === 'object' &&
    [1, 2, 3].includes((item as SlotMigrationProof).slot) &&
    /^[a-f0-9]{16,64}$/i.test((item as SlotMigrationProof).accountHash) &&
    Number.isSafeInteger((item as SlotMigrationProof).bindingEpoch) && (item as SlotMigrationProof).bindingEpoch >= 0;
  return typeof row.id === 'string' && /^[a-f0-9-]{36}$/i.test(row.id) && proof(row.source) && proof(row.target) &&
    row.source.slot !== row.target.slot &&
    (row.localProjectId === null || typeof row.localProjectId === 'string' && /^[a-f0-9-]{36}$/i.test(row.localProjectId)) &&
    typeof row.projectReady === 'boolean';
}
function sameSlotMigrationProof(actual: SlotMigrationProof | null | undefined, expected: SlotMigrationProof): boolean {
  return !!actual && actual.slot === expected.slot && actual.accountHash === expected.accountHash &&
    actual.bindingEpoch === expected.bindingEpoch;
}
export async function slotMigrationProofsCurrent(binding: SlotMigrationBinding): Promise<boolean> {
  if (!validSlotMigration(binding) || !currentSlotMigrationProof) return false;
  const [source, target] = await Promise.all([
    currentSlotMigrationProof(binding.source.slot), currentSlotMigrationProof(binding.target.slot)
  ]);
  return sameSlotMigrationProof(source, binding.source) && sameSlotMigrationProof(target, binding.target);
}

/**
 * True while the fence still proves no prompt was submitted, so the prompt may be handed to
 * another document. Both states it covers are written before a composer is submitted; every
 * question of the form "may this text be typed again?" is this question.
 */
export const sendUnattempted = (checkpoint: ContinuationSendCheckpoint): boolean =>
  checkpoint.state === 'not-attempted' || checkpoint.state === 'attempted-unresolved';

/**
 * The ChatGPT Project a successor chat must be created in, reduced to its routing identity.
 *
 * Matches background.js::projectFromUrl, the browser-side routing rule --
 * the extension is plain JS and cannot import this. Both accept only `g-p-` followed by 32 hex
 * digits, because that is the form ChatGPT addresses a Project page by. A Project chat's own
 * path carries the display name appended to that id, and a renamed Project changes it, so the
 * name is never part of what is stored or built.
 *
 * Anything else is null, and null everywhere means "open at the site root" -- exactly what this
 * app did before Projects were carried at all. An unrecognised shape therefore degrades to the
 * previous behaviour rather than to a guessed address.
 */
export function normalizeProjectId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const candidate = value.trim().toLowerCase();
  return /^g-p-[0-9a-f]{32}$/.test(candidate) ? candidate : null;
}

export function normalizeCompactionFocus(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_COMPACT_FOCUS_CHARS) : null;
}

type RequestedModel = { model: string; reasoningEffort: ReasoningEffort | null };

function requestedModel(value: unknown): RequestedModel | null {
  if (!value || typeof value !== 'object') return null;
  const { model, reasoningEffort } = value as Record<string, unknown>;
  if (typeof model !== 'string' || !/^[a-zA-Z0-9 ._-]{1,80}$/.test(model) ||
      (reasoningEffort != null && !isReasoningEffort(reasoningEffort))) return null;
  return { model, reasoningEffort: isReasoningEffort(reasoningEffort) ? reasoningEffort : null };
}

interface Continuation {
  /** Frozen source selection intent; only the destination picker proves B's actual selection. */
  requestedModel: RequestedModel | null;
  sourceTurnId: string | null;
  token: string;
  sessionId: string;
  /** Chat A: where the session is attached until the commit lands. */
  from: string;
  /** Exact migration intent, absent for ordinary/manual Compact & Resume operations. */
  migrationCorrelation: AccountMigrationCorrelation | null;
  /** Sticky quarantine for legacy migration WALs with erased or invalid correlation. */
  principalHold: boolean;
  openedAt: number;
  /**
   * Last sign that this handoff is still being worked, which is what the manual deadline runs on.
   *
   * The ten-minute clock is a limit on *waiting*, and it used to be measured from `openedAt` — so
   * a brief that ChatGPT was still writing was indistinguishable from one nobody had touched. On a
   * 730k-token chat under Pro reasoning the brief took longer than that, and issue #21 is what
   * happened next: the running generation was declared dead and auto-compaction then treated the
   * compaction itself as an eligible turn, stopped it, and started another one.
   *
   * Renewed only by real forward progress. A token that has genuinely gone quiet for a full TTL
   * still expires, so this lengthens nothing for a stalled handoff. Pro reasoning is not visible
   * text, so it produces no growth to renew on: while a Pro brief is being written the deadline
   * itself is longer instead — see CONTINUATION_PRO_WRITING_TTL_MS.
   */
  touchedAt: number;
  sourceProgress: number;
  /** Auto-compaction ticket: survives page/retry clocks until commit or explicit Off/cancel. */
  automatic: boolean;
  /** Number of rejected incomplete briefs in this Compact & Resume chain. */
  briefRetries: number;
  /** Durable count and deadline for replacement pages that never reached Send. */
  openingFailures: number;
  /** Durable count of quiet automatic destination pickups whose Send remains ambiguous. */
  ambiguousRecoveryPickups: number;
  openingRetryAt: number | null;
  /** Project pre-Send retries use three attempts; old unrelated browser pickups retain two. */
  openingRetryLimit: number;
  /** Idempotency fence: a retried Project ACK must not spend a second attempt. */
  openingFailureCommandId: string | null;
  openingFallbackModel: boolean;
  /** One automatic rescue of a failed browser pickup; never recursively recreate B. */
  recreatedFrom: string | null;
  /** Original handoff whose text was reused; durable through crash/redeem races. */
  reusedHandoffId: string | null;
  /** When the brief request first went on its way; the automatic clock starts here. */
  askedAt: number | null;
  state: ContinuationState;
  /** The brief, once captured. Handed to whoever opens chat B, and to nothing else. */
  summary: string;
  handoffId: string | null;
  /**
   * The capture in flight, or the settled one. The single-flight lock for {@link attachSummary}.
   */
  capture: Promise<Handoff | null> | null;
  /**
   * The stored handoff, kept so a repeated capture can be answered with the same success.
   *
   * The connector loses tool results. If the capture's answer never arrives and the page
   * reports the same finished generation again, "null" would read as a failure and start
   * another flow; handing back the handoff that already exists is both true and idempotent.
   */
  handoff: Handoff | null;
  /** Whoever claimed it, so a second claimant is recognised as one. */
  claimedBy: string | null;
  /** Chat B while the durable commit is in flight; persisted for restart recovery. */
  to: string | null;
  /**
   * The Project chat A belongs to, so chat B is created in it too. Null for a chat at the root.
   *
   * Held here rather than only in the browser because the app opens the replacement itself
   * whenever the extension does not -- an OS fallback, or a recovery after this process
   * restarted -- and by then the tab that knew the Project may be gone.
   */
  project: string | null;
  /** Session slot frozen while A still owns it; B cannot supply another slot. */
  sourceSlot: import('../../shared/slots.js').ChatSlot | null;
  /** Slot B must be opened in; equals sourceSlot for ordinary Compact & Resume. */
  targetSlot: import('../../shared/slots.js').ChatSlot | null;
  /** Explicit, CEO-confirmed cross-slot migration. Its checkpoint is carried in this WAL. */
  slotMigration: SlotMigrationBinding | null;
  /** Optional one-off focus instruction supplied for this compaction (`/compact <focus>`). */
  focus: string | null;
  sourceSend: ContinuationSendCheckpoint;
  destinationSend: ContinuationDestinationCheckpoint;
  error: string | null;
}

/** At most one continuation per session, and at most one open per prime chat. */
const byToken = new Map<string, Continuation>();
// A restored claimant existed in the previous process. Only the durable pre-Send
// checkpoint proves its page did not dispatch, so a new command can take over.
const recoveredPreSendClaims = new Set<string>();
const openingBySession = new Map<string, Promise<ContinuationView>>();
const commitLocks = new Map<string, { to: string; promise: Promise<ContinuationCommitResult> }>();
const uncertainDecisionLocks = new Set<string>();
// A successful projection is independent of which Goal rows were moved. Retain
// that fact for this live transaction even if its completion WAL write fails.
const acceptedProjections = new WeakSet<Continuation>();
const checkpointLocks = new Map<string, Promise<unknown>>();
export const CONTINUATIONS_STATE = 'continuations';
const RESUME_SHADOW_COLLISION = 'the replacement chat already belongs to another local session';

/**
 * Structural port of marks2's SessionAdmissionFence (db738e65). The coordinating
 * integration must bind the real singleton after combining the branches. This
 * owner does NOT create a second SQLite fence or import files from another
 * worktree. Until binding, Stage1 migration is still fail-closed while ordinary
 * explicitly untagged manual continuations keep their existing behavior.
 */
export interface ContinuationAdmissionLease {
  sessionId: string;
  sourceConversationId: string | null;
  attemptId: string;
  kind: 'work' | 'transition';
  purpose: string;
  epoch: number;
  leaseId: string;
  ownerPid: number;
  ownerStartToken: string;
  acquiredAt: number;
}
export interface ContinuationAdmissionFence {
  acquire(request: { sessionId: string; sourceConversationId: string | null; attemptId: string;
    kind: 'work' | 'transition'; purpose: string }): Promise<ContinuationAdmissionLease>;
  assertCurrent(lease: ContinuationAdmissionLease): Promise<void>;
  release(lease: ContinuationAdmissionLease, outcome: 'committed' | 'aborted' | 'ambiguous'): Promise<void>;
}
let continuationAdmissionFence: ContinuationAdmissionFence | null = null;

/** Integration hook for the real marks2 SessionAdmissionFence, not an identity grant. */
export function configureContinuationAdmissionFence(fence: ContinuationAdmissionFence): void {
  continuationAdmissionFence = fence;
}

/** A single short-lived HTTP checkpoint under marks2's real work admission. */
export async function withContinuationCheckpointAdmission<T>(
  token: string, purpose: string, effect: () => Promise<T>
): Promise<T> {
  const entry = byToken.get(token);
  if (!entry || principalUnknown(entry)) throw new Error('principal_unknown');
  const fence = continuationAdmissionFence;
  if (!fence) return effect(); // Stage1 ordinary/manual until coordinator binds marks2's singleton.
  const lease = await fence.acquire({ sessionId: entry.sessionId, sourceConversationId: entry.from,
    attemptId: `${token}:${purpose}`, kind: 'work', purpose });
  let outcome: 'committed' | 'aborted' | 'ambiguous' = 'aborted';
  try {
    await fence.assertCurrent(lease);
    if (principalUnknown(entry)) throw new Error('principal_unknown');
    outcome = 'ambiguous';
    const result = await effect();
    await fence.assertCurrent(lease);
    if (principalUnknown(entry)) throw new Error('principal_unknown');
    outcome = 'committed';
    return result;
  } finally {
    await fence.release(lease, outcome);
  }
}

interface ContinuationRecord {
  /** Absent in legacy WALs; never reconstruct from a later session selection. */
  requestedModel?: RequestedModel | null;
  sourceTurnId?: string | null;
  token: string;
  sessionId: string;
  from: string;
  /** Absent in legacy snapshots; an uncorrelated entry is never adopted by account migration. */
  migrationCorrelation?: AccountMigrationCorrelation | null;
  principalHold?: boolean;
  to: string | null;
  openedAt: number;
  /** Absent in snapshots written before the manual deadline counted from activity. */
  touchedAt?: number;
  sourceProgress?: number;
  /** Absent in records written before durable auto-compaction tickets existed. */
  automatic?: boolean;
  briefRetries?: number;
  openingFailures?: number;
  ambiguousRecoveryPickups?: number;
  openingRetryAt?: number | null;
  openingRetryLimit?: number;
  openingFailureCommandId?: string | null;
  openingFallbackModel?: boolean;
  recreatedFrom?: string | null;
  reusedHandoffId?: string | null;
  /** Absent in records written before automatic handovers had a deadline. */
  askedAt?: number | null;
  /** Absent in records written before Project affinity was carried; null means the site root. */
  project?: string | null;
  /** Older WALs predate slot isolation; absence cannot authorize a secondary slot. */
  sourceSlot?: import('../../shared/slots.js').ChatSlot | null;
  /** Absent in pre-slot-migration WALs; treated as sourceSlot. */
  targetSlot?: import('../../shared/slots.js').ChatSlot | null;
  slotMigration?: SlotMigrationBinding | null;
  /** Absent in records written before per-compaction focus existed. */
  focus?: string | null;
  state: ContinuationState;
  summary: string;
  handoffId: string | null;
  claimedBy: string | null;
  /** Legacy only: the pre-checkpoint arm flag, read when migrating an older record. */
  armed?: boolean;
  /** Absent only in a record written before the checkpoints existed. */
  sourceSend?: ContinuationSendCheckpoint;
  destinationSend?: ContinuationDestinationCheckpoint;
  error: string | null;
}

export interface ContinuationSnapshot {
  version: 1;
  savedAt: number;
  entries: ContinuationRecord[];
}

function durableRecord(entry: Continuation): ContinuationRecord {
  return {
    requestedModel: requestedModel(entry.requestedModel),
    sourceTurnId: entry.sourceTurnId,
    token: entry.token,
    sessionId: entry.sessionId,
    from: entry.from,
    migrationCorrelation: entry.migrationCorrelation,
    principalHold: entry.principalHold,
    to: entry.to,
    openedAt: entry.openedAt,
    touchedAt: entry.touchedAt,
    sourceProgress: entry.sourceProgress,
    automatic: entry.automatic,
    briefRetries: entry.briefRetries,
    openingFailures: entry.openingFailures,
    ambiguousRecoveryPickups: entry.ambiguousRecoveryPickups,
    openingRetryAt: entry.openingRetryAt,
    openingRetryLimit: entry.openingRetryLimit,
    openingFailureCommandId: entry.openingFailureCommandId,
    openingFallbackModel: entry.openingFallbackModel,
    recreatedFrom: entry.recreatedFrom,
    reusedHandoffId: entry.reusedHandoffId,
    askedAt: entry.askedAt,
    project: entry.project,
    sourceSlot: entry.sourceSlot,
    targetSlot: entry.targetSlot,
    slotMigration: entry.slotMigration ? structuredClone(entry.slotMigration) : null,
    focus: entry.focus,
    state: entry.state,
    summary: entry.summary.slice(0, 512 * 1024),
    handoffId: entry.handoffId,
    claimedBy: entry.claimedBy,
    sourceSend: { ...entry.sourceSend },
    destinationSend: { ...entry.destinationSend },
    error: entry.error
  };
}

function snapshotWith(token?: string, replacement?: ContinuationRecord): ContinuationSnapshot {
  let replaced = false;
  const entries = [...byToken.values()].map((entry) => {
    if (entry.token === token && replacement) {
      replaced = true;
      return replacement;
    }
    return durableRecord(entry);
  });
  if (replacement && token && !replaced) entries.push(replacement);
  return {
    version: 1,
    savedAt: Date.now(),
    entries
  };
}

export function snapshotContinuations(): ContinuationSnapshot {
  return snapshotWith();
}

/** Correlated legacy WAL entries are pending; no authenticated principal authority exists. */
function principalUnknown(entry: Continuation): boolean {
  return entry.principalHold || !!entry.migrationCorrelation ||
    accountMigrationPrincipalBlocked(entry.sessionId, entry.from);
}

export function migrationPrincipalUnknown(token: string): boolean {
  const entry = byToken.get(token);
  return !!entry && principalUnknown(entry);
}

function changed(): void {
  writeDurableSnapshotSoon(CONTINUATIONS_STATE, snapshotContinuations);
}

// Checkpoint locks serialize each token; the WAL contains every token. Build
// and persist each whole-file generation only after its predecessor publishes.
let walTail: Promise<unknown> = Promise.resolve();
function serializeWal<T>(work: () => Promise<T>): Promise<T> {
  const next = walTail.then(work, work);
  walTail = next.catch(() => undefined);
  return next;
}

async function changedNow(): Promise<void> {
  await serializeWal(() => writeDurableNow(CONTINUATIONS_STATE, snapshotContinuations()));
}

function publishRecord(entry: Continuation, record: ContinuationRecord): void {
  // Terminal either way, so nothing is still opening a chat for this transaction. The gate
  // self-expires regardless; releasing it here just stops an unrelated brand-new chat from
  // waiting out a window that is already over.
  if (record.state === 'committed' || record.state === 'aborted') endResumeClaim(entry.token);
  entry.to = record.to;
  entry.migrationCorrelation = isAccountMigrationCorrelation(record.migrationCorrelation) &&
    record.migrationCorrelation.owner === entry.sessionId && record.migrationCorrelation.origin === entry.from
    ? { ...record.migrationCorrelation }
    : null;
  // A damaged correlation must not turn the same WAL into an untagged manual operation.
  entry.principalHold ||= record.principalHold === true ||
    (record.migrationCorrelation !== null && record.migrationCorrelation !== undefined && !entry.migrationCorrelation);
  entry.project = normalizeProjectId(record.project);
  entry.sourceSlot = record.sourceSlot === 1 || record.sourceSlot === 2 || record.sourceSlot === 3
    ? record.sourceSlot : null;
  entry.targetSlot = record.targetSlot === 1 || record.targetSlot === 2 || record.targetSlot === 3
    ? record.targetSlot : entry.sourceSlot;
  entry.slotMigration = validSlotMigration(record.slotMigration) ? structuredClone(record.slotMigration) : null;
  entry.focus = normalizeCompactionFocus(record.focus);
  entry.requestedModel = requestedModel(record.requestedModel);
  // Never let a durable read move the deadline backwards: a snapshot written before this field
  // existed reports nothing, and reading that as "last touched when it opened" would expire a
  // handoff that has been progressing since.
  entry.touchedAt = Math.max(entry.touchedAt, record.touchedAt ?? record.openedAt);
  entry.sourceProgress = record.sourceProgress ?? 0;
  entry.automatic = record.automatic === true;
  entry.briefRetries = record.briefRetries ?? 0;
  entry.openingFailures = record.openingFailures ?? 0;
  entry.ambiguousRecoveryPickups = record.ambiguousRecoveryPickups ?? 0;
  entry.openingRetryAt = record.openingRetryAt ?? null;
  entry.openingRetryLimit = record.automatic === true ? 3 : record.openingRetryLimit === 3 ? 3 : 2;
  entry.openingFailureCommandId = record.openingFailureCommandId ?? null;
  entry.openingFallbackModel = record.openingFallbackModel === true;
  entry.recreatedFrom = typeof record.recreatedFrom === 'string' ? record.recreatedFrom : null;
  entry.reusedHandoffId = typeof record.reusedHandoffId === 'string' ? record.reusedHandoffId : null;
  entry.state = record.state;
  entry.summary = record.summary;
  entry.handoffId = record.handoffId;
  entry.claimedBy = record.claimedBy;
  // A record written before the checkpoints existed has neither; restoreContinuations
  // migrates those from the retired `armed` flag before any of them reach a transition.
  entry.sourceSend = record.sourceSend
    ? { ...record.sourceSend }
    : { state: 'not-attempted', messageId: null };
  entry.destinationSend = record.destinationSend
    ? { ...record.destinationSend }
    : { state: 'not-attempted', conversationId: null, messageId: null };
  entry.error = record.error;
  if (entry.askedAt === null && handoffAsked(entry)) {
    entry.askedAt = typeof record.askedAt === 'number' && Number.isFinite(record.askedAt) ? record.askedAt : Date.now();
  }
}

async function transitionNow(
  entry: Continuation,
  derive: (current: ContinuationRecord) => ContinuationRecord,
  commitAllowed?: () => boolean
): Promise<ContinuationRecord> {
  return serializeWal(async () => {
    const current = durableRecord(entry);
    const next = derive(current);
    // Renew the deadline on semantic progress so manual continuation cannot expire mid-work.
    if (JSON.stringify(next) !== JSON.stringify(current)) next.touchedAt = Date.now();
    try {
      if (commitAllowed) {
        const accepted = await writeDurableNowIf(CONTINUATIONS_STATE, snapshotWith(entry.token, next), commitAllowed, true);
        if (!accepted) throw new Error('continuation commit authority was revoked');
      } else {
        await writeDurableNow(CONTINUATIONS_STATE, snapshotWith(entry.token, next));
      }
    } catch (err) {
      // Supersede a retained failed generation with the still-authoritative snapshot.
      writeDurableSoon(CONTINUATIONS_STATE, snapshotContinuations());
      changed();
      throw err;
    }
    publishRecord(entry, next);
    return next;
  });
}

export type ContinuationCommitResult =
  | { status: 'committed'; conversationId: string }
  | { status: 'already-committed'; conversationId: string }
  | { status: 'retryable'; reason: string }
  | { status: 'rejected'; reason: string };

export interface ContinuationRecoveryHooks {
  /** Repair a prime transfer only after the durable session proves A→B landed. */
  repairPrimeTransfer?: (fromConversationId: string, toConversationId: string) => boolean;
  /** Whether a sub-agent fleet is led from this chat. */
  hasPrimeFleet?: (conversationId: string) => boolean;
  /** Exact runtime proof that a persisted open turn is still live. */
  isTurnLive?: (session: SessionSummary) => boolean;
}

let recoveryHooks: ContinuationRecoveryHooks = {};

export function setContinuationRecoveryHooks(hooks: ContinuationRecoveryHooks): void {
  recoveryHooks = { ...hooks };
}

/** Without the bridge's live-owner probe, an open recorded turn remains a conservative fence. */
function isTurnLive(session: SessionSummary): boolean {
  return recoveryHooks.isTurnLive?.(session) ?? !!session.activeTurnId;
}

export interface ContinuationView {
  requestedModel: RequestedModel | null;
  touchedAt: number;
  token: string;
  sessionId: string;
  from: string;
  to: string | null;
  state: ContinuationState;
  handoffId: string | null;
  error: string | null;
  openedAt: number;
  automatic: boolean;
  briefRetries: number;
  openingFailures: number;
  ambiguousRecoveryPickups: number;
  openingRetryAt: number | null;
  openingRetryLimit: number;
  openingFailureCommandId: string | null;
  openingFallbackModel: boolean;
  recreatedFrom: string | null;
  askedAt: number | null;
  project: string | null;
  targetSlot: import('../../shared/slots.js').ChatSlot | null;
  slotMigration: SlotMigrationBinding | null;
  focus: string | null;
  sourceSend: ContinuationSendCheckpoint;
  destinationSend: ContinuationDestinationCheckpoint;
}

const view = (entry: Continuation): ContinuationView => ({
  requestedModel: requestedModel(entry.requestedModel),
  touchedAt: entry.touchedAt,
  token: entry.token,
  sessionId: entry.sessionId,
  from: entry.from,
  to: entry.to,
  state: entry.state,
  handoffId: entry.handoffId,
  error: entry.error,
  openedAt: entry.openedAt,
  automatic: entry.automatic,
  briefRetries: entry.briefRetries,
  openingFailures: entry.openingFailures,
  ambiguousRecoveryPickups: entry.ambiguousRecoveryPickups,
  openingRetryAt: entry.openingRetryAt,
  openingRetryLimit: entry.openingRetryLimit,
  openingFailureCommandId: entry.openingFailureCommandId,
  openingFallbackModel: entry.openingFallbackModel,
  recreatedFrom: entry.recreatedFrom,
  askedAt: entry.askedAt,
  project: entry.project,
  targetSlot: entry.targetSlot,
  slotMigration: entry.slotMigration ? structuredClone(entry.slotMigration) : null,
  focus: entry.focus,
  sourceSend: { ...entry.sourceSend },
  destinationSend: { ...entry.destinationSend }
});

/** Whether the brief has been asked for: the request is on its way, went out, or was answered. */
const handoffAsked = (entry: Continuation): boolean =>
  entry.state !== 'awaiting-summary' ||
  entry.sourceSend.state === 'dispatched-unresolved' ||
  entry.sourceSend.state === 'sent';

/**
 * The waiting deadline for a manual ticket. The extended budget exists only while its brief
 * is being written: later phases are app-paced and keep the ordinary clock.
 */
const manualWaitingTtlMs = (state: ContinuationState, requested: RequestedModel | null): number =>
  state === 'awaiting-summary'
    ? requested !== null && isProModel(requested.model, requested.reasoningEffort ?? undefined)
      ? CONTINUATION_PRO_WRITING_TTL_MS
      : CONTINUATION_WRITING_TTL_MS
    : CONTINUATION_TTL_MS;

/**
 * Whether a nonterminal continuation has outlived its wait. A manual one gets
 * CONTINUATION_TTL_MS from its last sign of progress after the brief is captured;
 * CONTINUATION_WRITING_TTL_MS while an ordinary manual brief is being written;
 * CONTINUATION_PRO_WRITING_TTL_MS while a Pro brief is being written. An automatic one has no
 * clock until it is asked for and AUTOMATIC_HANDOVER_TTL_MS from then.
 */
const expired = (entry: Continuation, now = Date.now()): boolean =>
  entry.automatic
    ? entry.askedAt !== null && now - entry.askedAt >= AUTOMATIC_HANDOVER_TTL_MS
    : now - entry.touchedAt >= manualWaitingTtlMs(entry.state, entry.requestedModel);

const isOpen = (entry: Continuation): boolean =>
  entry.state !== 'needs-decision' && entry.state !== 'committed' && entry.state !== 'aborted' && !expired(entry);

function sweep(): void {
  for (const entry of [...byToken.values()]) {
    // A commit in flight is never swept. It holds a frozen prime handover and an in-flight
    // durable write, and expiring it here would let any passing lookup abort a transaction
    // that is about to land — the write would still complete, on a transaction that had been
    // declared dead and had released the very handover it was carrying. The deadline applies
    // to *waiting*, and once the durable phase starts there is nothing left to wait for.
    if (entry.state === 'committing' || commitLocks.has(entry.token) || checkpointLocks.has(entry.token)) continue;
    if (entry.state === 'needs-decision') {
      // This is an unresolved user decision, not a retry ticket or a terminal receipt.
      // Keep its card and audit checkpoint across arbitrarily long idle periods/restarts.
      recoveredPreSendClaims.delete(entry.token);
      continue;
    }
    if (entry.state === 'committed' || entry.state === 'aborted') {
      recoveredPreSendClaims.delete(entry.token);
      // Kept briefly so a repeated ack can be answered with "already done" rather than with
      // a fresh transaction, then forgotten.
      if (Date.now() - entry.touchedAt > CONTINUATION_TTL_MS * 2) byToken.delete(entry.token);
      continue;
    }
    if (expired(entry)) {
      recoveredPreSendClaims.delete(entry.token);
      abortContinuation(
        entry.token,
        entry.automatic ? 'the handover never landed and was given up on' : 'it took too long and was given up on'
      );
    }
  }
}

/** The open continuation for a session, if there is one. */
export function continuationForSession(sessionId: string): ContinuationView | null {
  sweep();
  for (const entry of byToken.values()) {
    if (entry.sessionId === sessionId && isOpen(entry)) return view(entry);
  }
  return null;
}

/** A terminal ambiguous destination remains visible to the owning chat after restart. */
export function continuationNeedingDecisionForSession(sessionId: string): ContinuationView | null {
  sweep();
  const entry = [...byToken.values()].reverse().find(row => row.sessionId === sessionId && row.state === 'needs-decision');
  return entry ? view(entry) : null;
}

/** Persist one quiet pickup of an ambiguous automatic destination before spending its retry budget. */
export async function noteUncertainDestinationRecoveryPickupNow(
  sessionId: string, token: string, from: string
): Promise<number | null> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || entry.sessionId !== sessionId || entry.from !== from || principalUnknown(entry) ||
        entry.state !== 'claimed' || !entry.automatic || !entry.handoffId || !entry.claimedBy ||
        entry.destinationSend.state !== 'dispatched-unresolved' ||
        entry.destinationSend.conversationId !== null || entry.destinationSend.messageId !== null ||
        commitLocks.has(token) || uncertainDecisionLocks.has(token)) return null;
    const source = await getSession(sessionId);
    if (!source || source.conversationId !== from || source.lastHandoffId !== entry.handoffId || commitLocks.has(token)) return null;
    const nextCount = Math.min(entry.openingRetryLimit, entry.ambiguousRecoveryPickups + 1);
    await transitionNow(entry, current => ({ ...current, ambiguousRecoveryPickups: nextCount }));
    return nextCount;
  });
}

/** Exhausted destination recovery becomes terminal without asserting whether Send succeeded. */
export async function requireUncertainDestinationDecisionNow(
  sessionId: string, token: string, from: string
): Promise<boolean> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || entry.sessionId !== sessionId || entry.from !== from || principalUnknown(entry) ||
        entry.state !== 'claimed' || !entry.handoffId || !entry.claimedBy ||
        entry.destinationSend.state !== 'dispatched-unresolved' ||
        entry.destinationSend.conversationId !== null || entry.destinationSend.messageId !== null ||
        commitLocks.has(token) || uncertainDecisionLocks.has(token)) return false;
    const source = await getSession(sessionId);
    if (!source || source.conversationId !== from || source.lastHandoffId !== entry.handoffId ||
        commitLocks.has(token)) return false;
    uncertainDecisionLocks.add(token);
    try {
      await transitionNow(entry, current => ({ ...current, state: 'needs-decision',
        error: 'destination Send remains unconfirmed after bounded recovery; awaiting user decision' }));
      endResumeClaim(token);
      cancelPrimeTransfer(from);
      await recordNote(sessionId,
        'Compact & Resume: o destino não confirmou o envio após as tentativas de recuperação. O chat de origem foi liberado; confira o destino ou escolha como continuar. O briefing não será reenviado automaticamente.',
        token).catch(() => undefined);
      logWarn(`continuation ${token.slice(0, 8)} requires a human decision after bounded destination recovery; source released without replay`);
      return true;
    } finally {
      uncertainDecisionLocks.delete(token);
    }
  });
}

export type UncertainDestinationChoice = 'resume-here' | 'discard';
export const UNCERTAIN_SEND_RESUME_HERE = 'envio não esclarecido — usuário escolheu continuar no chat de origem; briefing preservado; sem reenvio automático';
export const UNCERTAIN_SEND_DISCARDED = 'envio não esclarecido — usuário descartou o Compact & Resume; briefing preservado; sem reenvio automático';

/** Explicit user resolution releases the ambiguity and preserves the dispatched checkpoint. */
export async function resolveUncertainDestinationDecisionNow(
  sessionId: string, token: string, from: string, choice: UncertainDestinationChoice
): Promise<boolean> {
  if (choice !== 'resume-here' && choice !== 'discard') return false;
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || entry.sessionId !== sessionId || entry.from !== from || principalUnknown(entry) ||
        entry.state !== 'needs-decision' || !entry.handoffId ||
        entry.destinationSend.state !== 'dispatched-unresolved' ||
        entry.destinationSend.conversationId !== null || entry.destinationSend.messageId !== null ||
        commitLocks.has(token) || uncertainDecisionLocks.has(token)) return false;
    const source = await getSession(sessionId);
    if (!source || source.conversationId !== from || source.lastHandoffId !== entry.handoffId ||
        commitLocks.has(token)) return false;
    uncertainDecisionLocks.add(token);
    try {
      await transitionNow(entry, current => ({ ...current, state: 'aborted',
        error: choice === 'resume-here' ? UNCERTAIN_SEND_RESUME_HERE : UNCERTAIN_SEND_DISCARDED }));
      endResumeClaim(token);
      cancelPrimeTransfer(from);
      await recordNote(sessionId, choice === 'resume-here'
        ? 'Compact & Resume: o usuário escolheu continuar neste chat. O briefing permanece salvo; não foi reenviado.'
        : 'Compact & Resume: o usuário descartou esta tentativa. O briefing e o estado ambíguo do envio permanecem no histórico; nada foi reenviado.', token).catch(() => undefined);
      logInfo(`continuation ${token.slice(0, 8)} resolved by user choice=${choice}; ambiguous Send checkpoint preserved`);
      return true;
    } finally {
      uncertainDecisionLocks.delete(token);
    }
  });
}

/** A failed pre-Send handoff remains recoverable after restart, even when no command survives. */
export function failedResumeForSession(sessionId: string): ContinuationView | null {
  sweep();
  if ([...byToken.values()].some(entry => entry.sessionId === sessionId && isOpen(entry))) return null;
  const failed = [...byToken.values()].reverse().find(entry =>
    entry.sessionId === sessionId && entry.state === 'aborted' &&
    entry.openingFailures >= 2 && !!entry.handoffId &&
    entry.destinationSend.state === 'not-attempted' && !principalUnknown(entry));
  return failed ? view(failed) : null;
}

/** A user-facing manual resolution is intentionally NOT evidence that Send failed.
 * Preserve the dispatched checkpoint and original briefing for later audit; this
 * is not a pre-Send rescue and may never enter the automatic fallback outbox.
 */
export const UNCERTAIN_SEND_CEO_CLOSED = 'envio não esclarecido — encerrado manualmente pelo CEO; briefing preservado; não reenviar automaticamente';

/** A prior CEO closure is not permission for the automatic compactor to
 * generate another potentially duplicate briefing in the same source chat. */
export function uncertainClosureBlocksAutoResume(sessionId: string, from: string): boolean {
  return [...byToken.values()].some(entry => entry.sessionId === sessionId &&
    entry.from === from && (entry.state === 'needs-decision' ||
      (entry.state === 'aborted' && [UNCERTAIN_SEND_CEO_CLOSED, UNCERTAIN_SEND_RESUME_HERE,
        UNCERTAIN_SEND_DISCARDED].includes(entry.error ?? ''))) &&
    entry.destinationSend.state === 'dispatched-unresolved');
}

export function unresolvedDestinationForSession(sessionId: string, now = Date.now()): ContinuationView | null {
  const entry = continuationForSession(sessionId) ?? continuationNeedingDecisionForSession(sessionId);
  return entry && (entry.state === 'claimed' || entry.state === 'needs-decision') && entry.handoffId &&
    entry.destinationSend.state === 'dispatched-unresolved' &&
    entry.destinationSend.conversationId === null && entry.destinationSend.messageId === null &&
    (entry.state === 'needs-decision' || now - entry.touchedAt >= 15 * 60_000) ? entry : null;
}

/** The only administrative exit from an old ambiguous destination dispatch.
 * The serialized recheck fences an ACK/commit that races the CEO's dialog.
 * This operation never asserts a negative send receipt.
 */
export async function closeUncertainDestinationByCeoNow(
  sessionId: string, token: string, from: string
): Promise<boolean> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || entry.sessionId !== sessionId || entry.from !== from ||
        principalUnknown(entry) || entry.state !== 'claimed' ||
        entry.destinationSend.state !== 'dispatched-unresolved' ||
        entry.destinationSend.conversationId !== null || entry.destinationSend.messageId !== null ||
        !entry.handoffId || Date.now() - entry.touchedAt < 15 * 60_000 ||
        [...byToken.values()].some(other => other.token !== token && other.sessionId === sessionId && isOpen(other))) return false;
    const source = await getSession(sessionId);
    if (!source || source.conversationId !== from ||
        source.lastHandoffId !== entry.handoffId) return false;
    // A concurrent A->B commit is not serialized by the Send checkpoint lock.
    // Refuse a CEO closure if an authoritative destination is already landing.
    if (commitLocks.has(token) || entry.state !== 'claimed' ||
        entry.destinationSend.state !== 'dispatched-unresolved' ||
        entry.destinationSend.conversationId !== null || entry.destinationSend.messageId !== null)
      return false;
    await transitionNow(entry, current => ({ ...current, state: 'aborted',
      error: UNCERTAIN_SEND_CEO_CLOSED }));
    endResumeClaim(token);
    cancelPrimeTransfer(from);
    await recordNote(sessionId,
      'Compact & Resume: envio não esclarecido; ticket encerrado pelo CEO. O briefing foi preservado e não será reenviado automaticamente.',
      token).catch(() => undefined);
    logWarn(`continuation ${token.slice(0, 8)} CEO closed uncertain destination without replay`);
    return true;
  });
}

/** Startup retries an interrupted automatic recreation only once per original handoff. */
/**
 * A ticket that ended before anything was sent (destination "not-attempted") can be recreated as one outbox
 * new chat whatever made it give up: pages that never picked it up, a page that could not enter the Project,
 * a page that claimed it and never reported, or a plain timeout. A ticket whose page may already have
 * sent the brief ("dispatched-unresolved") is never rescued here: a second chat could duplicate it.
 */
const PRE_SEND_ABANDON = /browser never picked up the saved handoff|the browser could not start the chat|did not report back in time|took too long and was given up on|no page picked this command up/;
export function preSendAbandonRescuable(entry: { state: string; error: string | null; openingFailures: number;
  handoffId: string | null; destinationSend: { state: string } }): boolean {
  if (entry.state !== 'aborted' || !entry.handoffId || entry.destinationSend.state !== 'not-attempted') return false;
  const error = entry.error ?? '';
  if (!PRE_SEND_ABANDON.test(error)) return false;
  // Two missing pickups are the proof for "never picked up"; every other reason already ended the attempt.
  return !error.includes('browser never picked up the saved handoff') || entry.openingFailures >= 2;
}

export function failedResumesAwaitingRecreation(): ContinuationView[] {
  sweep();
  return [...byToken.values()].filter(entry =>
    !entry.recreatedFrom && preSendAbandonRescuable(entry) &&
    !principalUnknown(entry) &&
    ![...byToken.values()].some(other => other.sessionId === entry.sessionId &&
      (isOpen(other) || other.recreatedFrom === entry.token))).map(view);
}

/** Narrow internal projection used only to reconcile an account-migration intent with its WAL. */
export interface AccountMigrationContinuationRef {
  token: string;
  sessionId: string;
  from: string;
  to: string | null;
  state: Exclude<ContinuationState, 'needs-decision'>;
  sourceSend: ContinuationSendCheckpoint;
  migrationCorrelation: AccountMigrationCorrelation | null;
}

function accountMigrationRef(entry: Continuation): AccountMigrationContinuationRef | null {
  // Account migration's commit hook consumes only migration states; a terminal ambiguous
  // Compact & Resume ticket must never appear to own or transfer a migration seat.
  if (entry.state === 'needs-decision') return null;
  return {
    token: entry.token,
    sessionId: entry.sessionId,
    from: entry.from,
    to: entry.to,
    state: entry.state,
    sourceSend: { ...entry.sourceSend },
    migrationCorrelation: entry.migrationCorrelation ? { ...entry.migrationCorrelation } : null
  };
}

/** Any open continuation, including its correlation, so migration can refuse unrelated work. */
export function accountMigrationContinuationForSession(sessionId: string): AccountMigrationContinuationRef | null {
  sweep();
  for (const entry of byToken.values()) {
    if (entry.sessionId === sessionId && isOpen(entry)) return accountMigrationRef(entry);
  }
  return null;
}

/** Exact migration lookup, including a recently committed/aborted WAL entry for crash recovery. */
export function accountMigrationContinuationForCorrelation(
  correlation: AccountMigrationCorrelation
): AccountMigrationContinuationRef | null {
  if (!isAccountMigrationCorrelation(correlation)) return null;
  sweep();
  for (const entry of byToken.values()) {
    if (entry.sessionId === correlation.owner && entry.from === correlation.origin &&
        sameAccountMigrationCorrelation(entry.migrationCorrelation, correlation)) {
      return accountMigrationRef(entry);
    }
  }
  return null;
}

/** The still-open transfer intent for a source chat, including a ticket before its brief Send. */
export function continuationForSourceConversation(conversationId: string): ContinuationView | null {
  sweep();
  for (const entry of byToken.values()) {
    if (entry.from === conversationId && isOpen(entry)) return view(entry);
  }
  return null;
}

export function continuationByToken(token: string): ContinuationView | null {
  sweep();
  const entry = byToken.get(token);
  return entry ? view(entry) : null;
}

/**
 * The continuation that has already asked this chat for its handoff brief, if there is one.
 *
 * From the moment the marked prompt is submitted until the durable commit lands, whatever
 * chat A does is history the brief cannot describe — the brief is being written, or is
 * written — so the kernel refuses A's local tool calls while this returns non-null, and after
 * the commit the store's `superseded` attachment takes over that refusal for good. A filed
 * ticket whose prompt has not been submitted yet does not count: the page may still be
 * stopping the turn or draining local calls, and an automatic ticket that could not proceed
 * waits on the WAL for its next pickup with the chat working normally in between.
 */
export function compactingConversation(conversationId: string | null | undefined): ContinuationView | null {
  if (!conversationId) return null;
  sweep();
  for (const entry of byToken.values()) {
    if (entry.from !== conversationId || !isOpen(entry)) continue;
    if (handoffAsked(entry)) return view(entry);
  }
  return null;
}

/** Whether any chat is currently being compacted — the cheap gate in front of the above. */
export function anyContinuationOpen(): boolean {
  for (const entry of byToken.values()) {
    if (isOpen(entry)) return true;
  }
  return false;
}

/**
 * Source chats that Compact & Resume has finished replacing.
 *
 * Once the commit is durable the old chat is history: its session lives in the replacement,
 * its calls are refused as superseded, and the tab it is still open in only costs memory.
 * Listed for as long as the committed record is retained, so the browser closes it once and
 * a chat the user reopens later on purpose is left alone.
 */
export function supersededSourceConversations(): string[] {
  sweep();
  const out = new Set<string>();
  for (const entry of byToken.values()) {
    if (entry.state === 'committed' && entry.to && entry.to !== entry.from) out.add(entry.from);
  }
  return [...out].sort();
}

/** Compaction tickets still owed a real A -> B commit. */
export function pendingContinuations(): ContinuationView[] {
  sweep();
  return [...byToken.values()].filter(isOpen).map(view);
}

/**
 * Repairs the prime binding for chats already hit by the pre-redeem shadow-session race.
 *
 * Current builds prevent the race before opening the browser, but an installed build can
 * already have created B as a small `origin.kind=resume` session and then aborted the real
 * continuation with {@link RESUME_SHADOW_COLLISION}. That leaves the user in the intended
 * replacement chat while the reusable-worker run is still bound to A, so every `agents` call
 * from B gets AGENTS_BUSY.
 *
 * This is intentionally much narrower than a takeover API. The durable recorder must prove
 * that B was app-opened as a resume of source session S, S must still own A, and B's authored
 * history must contain the exact browser bootstrap generated from S's handoff. A retained
 * collision WAL additionally identifies that handoff; after the WAL ages out, only S's newest
 * still-uncommitted handoff is eligible. Only then may the missing post-commit projections move
 * A→B and the broker's recovery hook repair prime ownership. The shadow session remains B's
 * recorder history; this deliberately does not steal/delete that session or any observations
 * the user made after landing here.
 */
export async function repairPrimeFromResumeShadow(conversationId: string): Promise<boolean> {
  if (!conversationId) return false;
  // A resume shadow is prime/solo history. Even otherwise convincing old provenance must never
  // move Goal/workspace into a conversation the broker knows belongs to a worker.
  const targetOwner = agentForOwnedConversation(conversationId);
  const targetFence = primeOwnershipFence(conversationId);
  if (targetFence === null || (targetOwner && targetOwner !== PRIME_ID)) return false;
  let target;
  try {
    target = await findSessionByConversation(conversationId, { requireUnique: true });
  } catch {
    return false;
  }
  const sourceSessionId =
    target?.origin?.kind === 'resume' && typeof target.origin.fromSessionId === 'string'
      ? target.origin.fromSessionId
      : '';
  if (!target || !sourceSessionId || target.id === sourceSessionId) return false;

  const source = await getSession(sourceSessionId).catch(() => null);
  if (!source?.conversationId) return false;
  const fromConversationId = source.conversationId;
  const sourceOwner = agentForOwnedConversation(fromConversationId);
  const sourceFence = primeOwnershipFence(fromConversationId);
  if (sourceFence === null || (sourceOwner && sourceOwner !== PRIME_ID)) return false;
  const stillOwned = () => agentForOwnedConversation(conversationId) === targetOwner &&
    agentForOwnedConversation(fromConversationId) === sourceOwner &&
    primeOwnershipFence(conversationId) === targetFence &&
    primeOwnershipFence(fromConversationId) === sourceFence;
  // PRIME on both sides proves two separately retained/active owner records. In particular,
  // an old A run may have parked before the exact shadow/descendant C later started a fresh run
  // of its own. Do not merge A's history/projections into that independent C. When a prior
  // recovery already moved the *same* run A→C, only C remains owned and this idempotent
  // projection repair is still allowed — that is the live 2.0.1 damage pattern this exists for.
  if (targetOwner === PRIME_ID && sourceOwner === PRIME_ID) return false;
  // Once the same run's prime ownership has already reached B and A has no remaining Goal or
  // workspace projection, there is nothing left for this browser poll to repair. The broker
  // recovery hook deliberately reports an already-satisfied A→B as success, so calling it again
  // would otherwise turn every /activity poll into another "moved missing projections" warning
  // (and another exact-handoff event scan) forever on resumed chats that have no Goal.
  if (targetOwner === PRIME_ID && !workspaceForChat(fromConversationId) && !goalObjectiveFor(fromConversationId)) {
    return false;
  }
  const failed = [...byToken.values()].find(
    (entry) =>
      entry.sessionId === sourceSessionId &&
      entry.state === 'aborted' &&
      entry.error === RESUME_SHADOW_COLLISION &&
      entry.from === fromConversationId
  );
  const handoffId = failed?.handoffId ?? source.lastHandoffId;
  if (!handoffId) return false;
  if (!failed) {
    // Terminal continuation rows are intentionally swept after 2×TTL, but an installed build can
    // leave its broken replacement tab open far longer than that. Keep a positive-only legacy
    // proof for those already-stranded chats: the target must durably say this app opened it as a
    // resume from S, S must still own A, S's newest handoff must *not* be marked committed, and B
    // must have durably recorded the exact bootstrap text generated from that handoff. This is the
    // same authored-text equality used by Goal's legacy provenance migration, but stricter here
    // because the target session origin also names the exact source session.
    if (handoffId === source.lastCommittedResumeHandoffId) return false;
  }
  const handoff = await readHandoff(source.id, handoffId).catch(() => null);
  if (!handoff) return false;
  const targetUsers = await readEvents(target.id, { kinds: ['user_message'] }).catch(() => []);
  const exactBootstrap = targetUsers.some(
    (event) => event.kind === 'user_message' && !event.message.truncated && resumeBootstrapMatches(event.message.text, handoff.text)
  );
  if (!exactBootstrap) return false;
  const proof = failed ? `collision WAL + exact handoff ${handoffId}` : `exact handoff ${handoffId}`;

  // The proof above crosses filesystem awaits. Another activity poll or agents call can finish
  // the same repair while this one is reading it, so ownership captured before those awaits is
  // no longer authoritative. Re-read both sides immediately before the synchronous projection
  // mutations; no await follows until the decision has been made.
  if (!stillOwned()) return false;
  const currentTargetOwner = agentForOwnedConversation(conversationId);
  const currentSourceOwner = agentForOwnedConversation(fromConversationId);
  if (currentTargetOwner && currentTargetOwner !== PRIME_ID) return false;
  if (currentSourceOwner && currentSourceOwner !== PRIME_ID) return false;
  if (currentTargetOwner === PRIME_ID && currentSourceOwner === PRIME_ID) return false;
  if (
    currentTargetOwner === PRIME_ID &&
    !workspaceForChat(fromConversationId) &&
    !goalObjectiveFor(fromConversationId)
  ) {
    return false;
  }

  // An interrupted objective may travel only behind a durably accepted target Off fence.
  // Unlike ordinary projections this crosses a write boundary; recheck ownership on both sides.
  const interrupted = goalObjectiveSavePending(fromConversationId);
  let goalChanged = false;
  if (interrupted) {
    try {
      goalChanged = await moveInterruptedGoalForResumeNow(fromConversationId, conversationId, stillOwned);
    } catch (err) {
      // The proven shadow remains independent until the Goal ledger accepts its repair.
      // Status/activity callers can still inspect their own chat and a later call can retry.
      logWarn(`resume-shadow repair (${proof}) remains pending — ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
  if (!stillOwned()) return goalChanged;

  // The durable session rebind never landed in this legacy race, so normal
  // publishCommittedProjection() never ran either. Once the exact app-created resume shadow +
  // positive proof above identifies which A→B attempt this is, repair only projections that are
  // still missing on the descendant. A descendant can have accumulated newer Goal/workspace
  // state before an upgraded build gets its first chance to heal the old collision; that newer
  // target state wins. The stale A projection is still removed so opening A later cannot keep
  // using authority that belongs to the continued chat.
  let workspaceChanged = false;
  if (workspaceForChat(conversationId)) {
    workspaceChanged = clearChatWorkspace(fromConversationId);
  } else {
    workspaceChanged = moveChatWorkspace(fromConversationId, conversationId);
  }
  if (!interrupted && goalObjectiveFor(conversationId)) {
    if (goalObjectiveFor(fromConversationId)) {
      clearGoalObjective(fromConversationId);
      goalChanged = true;
    }
  } else if (!interrupted) {
    goalChanged = moveGoalObjective(fromConversationId, conversationId);
  }
  // The chat's own Goal/Loop switch travels with its objective. A loop that was running in A
  // is still running in B — the whole point of Compact & Resume is that the work continues —
  // and leaving the override behind would silently hand B back to the app-wide setting.
  if (!interrupted && goalSwitchFor(conversationId).own) {
    const kept = goalSwitchFor(conversationId), dropped = goalSwitchFor(fromConversationId);
    if (dropped.own) logInfo(`goal: ${conversationId} already had its own ${kept.enabled ? kept.mode : 'Normal'} switch, so ${fromConversationId}'s ${dropped.enabled ? dropped.mode : 'Normal'} was dropped (Compact & Resume)`);
    clearGoalSwitch(fromConversationId);
  } else if (!interrupted && moveGoalSwitch(fromConversationId, conversationId)) goalChanged = true;
  // The recovery hook uses success semantics: replaying an already-repaired target returns true
  // by design. Here this boolean means "changed on this call" and drives a user-visible warning,
  // so an already-owned target must not be counted as a fresh broker mutation. Missing Goal or
  // workspace projections above are still repaired normally.
  const repaired =
    currentTargetOwner === PRIME_ID
      ? false
      : (recoveryHooks.repairPrimeTransfer?.(fromConversationId, conversationId) ?? false);
  if (repaired || workspaceChanged || goalChanged) {
    logWarn(
      `resume-shadow repair (${proof}) moved missing projections into chat ${conversationId}`
    );
  }
  return repaired || workspaceChanged || goalChanged;
}

/**
 * Begins a continuation for the session attached to `fromConversationId`.
 *
 * Idempotent per session: pressing the button twice is one transaction, answered with the
 * one already running. That is deliberate — the previous design let each press become its
 * own handoff and its own fresh tab.
 */
function makeContinuation(
  sessionId: string,
  fromConversationId: string,
  automatic: boolean,
  project: string | null,
  migrationCorrelation: AccountMigrationCorrelation | null = null,
  recreatedFrom: string | null = null,
  reusedHandoffId: string | null = null,
  focus: string | null = null
): Continuation {
  return {
    requestedModel: null,
    sourceTurnId: null,
    token: randomBytes(16).toString('base64url'),
    sessionId,
    from: fromConversationId,
    migrationCorrelation,
    principalHold: false,
    project,
    sourceSlot: null,
    targetSlot: null,
    slotMigration: null,
    focus,
    openedAt: Date.now(),
    touchedAt: Date.now(),
    sourceProgress: 0,
    automatic,
    briefRetries: 0,
    openingFailures: 0,
    ambiguousRecoveryPickups: 0,
    openingRetryAt: null,
    // Automatic compact tickets share the opening phase's three-pickup budget.
    // Manual resumes keep their shorter, explicit retry/recreate contract.
    openingRetryLimit: automatic ? 3 : 2,
    openingFailureCommandId: null,
    openingFallbackModel: false,
    recreatedFrom,
    reusedHandoffId,
    askedAt: null,
    state: 'awaiting-summary',
    summary: '',
    handoffId: null,
    capture: null,
    handoff: null,
    claimedBy: null,
    to: null,
    sourceSend: { state: 'not-attempted', messageId: null },
    destinationSend: { state: 'not-attempted', conversationId: null, messageId: null },
    error: null
  };
}

/** Durable open used before the bridge hands the one-shot compaction prompt to a page. */
export async function openContinuationNow(
  sessionId: string,
  fromConversationId: string,
  automatic = false,
  project: string | null = null,
  migrationCorrelation: AccountMigrationCorrelation | null = null,
  recreatedFrom: string | null = null,
  reusedHandoffId: string | null = null,
  targetSlot: import('../../shared/slots.js').ChatSlot | null = null,
  slotMigration: SlotMigrationBinding | null = null,
  options: { focus?: string | null } = {}
): Promise<ContinuationView> {
  if (migrationCorrelation || accountMigrationPrincipalBlocked(sessionId, fromConversationId)) throw new Error('principal_unknown');
  sweep();
  // A terminal legacy migration WAL is still an audit/fence, not a grant to make
  // a fresh untagged continuation while the account ledger is unavailable.
  if ([...byToken.values()].some(entry => entry.sessionId === sessionId && entry.from === fromConversationId &&
      principalUnknown(entry))) throw new Error('principal_unknown');
  const existing = [...byToken.values()].find((entry) => entry.sessionId === sessionId && isOpen(entry));
  if (existing) {
    if (principalUnknown(existing)) throw new Error('principal_unknown');
    if (migrationCorrelation && !sameAccountMigrationCorrelation(existing.migrationCorrelation, migrationCorrelation)) {
      throw new Error('another continuation owns this session; migration correlation does not match');
    }
    return view(existing);
  }
  const opening = openingBySession.get(sessionId);
  if (opening) {
    const opened = await opening;
    const entry = byToken.get(opened.token);
    if (entry && principalUnknown(entry)) throw new Error('principal_unknown');
    if (migrationCorrelation && !sameAccountMigrationCorrelation(entry?.migrationCorrelation, migrationCorrelation)) {
      throw new Error('another continuation owns this session; migration correlation does not match');
    }
    return opened;
  }

  const work = (async (): Promise<ContinuationView> => {
    const again = [...byToken.values()].find((entry) => entry.sessionId === sessionId && isOpen(entry));
    if (again) {
      if (principalUnknown(again)) throw new Error('principal_unknown');
      if (migrationCorrelation && !sameAccountMigrationCorrelation(again.migrationCorrelation, migrationCorrelation)) {
        throw new Error('another continuation owns this session; migration correlation does not match');
      }
      return view(again);
    }
    if (slotMigration && (!validSlotMigration(slotMigration) || slotMigration.target.slot !== targetSlot ||
        slotMigration.source.slot !== ((await getSession(sessionId))?.slot ?? 1) ||
        !await slotMigrationProofsCurrent(slotMigration))) throw new Error('slot_migration_proof_invalid');
    const entry = makeContinuation(sessionId, fromConversationId, automatic, normalizeProjectId(project),
      migrationCorrelation, recreatedFrom, reusedHandoffId, normalizeCompactionFocus(options.focus));
    const source = await getSession(sessionId);
    // Freeze the durable owner before the WAL is published; the model and the
    // replacement browser never choose B's account slot.
    if (!source || source.conversationId !== fromConversationId ||
        (source.slot !== undefined && source.slot !== 1 && source.slot !== 2 && source.slot !== 3))
      throw new Error('source_slot_unverified');
    entry.sourceSlot = source.slot ?? 1;
    entry.targetSlot = targetSlot ?? entry.sourceSlot;
    if (![1, 2, 3].includes(entry.targetSlot)) throw new Error('target_slot_unverified');
    entry.slotMigration = slotMigration ? structuredClone(slotMigration) : null;
    if (recreatedFrom) {
      const previous = byToken.get(recreatedFrom);
      if (!previous?.handoffId || source?.activeTurnId ||
          !await recreationSourceQuiet(sessionId, fromConversationId, previous.handoffId)) {
        throw new Error('source activity changed during saved-briefing recreation');
      }
    }
    if (accountMigrationPrincipalBlocked(sessionId, fromConversationId)) throw new Error('principal_unknown');
    entry.sourceTurnId = source?.activeTurnId ?? null;
    if (source?.conversationId === fromConversationId && source.selectedModel?.conversationId === fromConversationId) {
      entry.requestedModel = requestedModel(source.selectedModel);
    }
    try {
      await serializeWal(async () => {
        await writeDurableNow(CONTINUATIONS_STATE, snapshotWith(entry.token, durableRecord(entry)), {
          onPersisted: () => byToken.set(entry.token, entry)
        });
        byToken.set(entry.token, entry);
      });
    } catch (err) {
      // Rejecting the staged open must supersede durable.ts's retained failed generation,
      // otherwise its retry could resurrect a token the bridge never returned to the page.
      changed();
      throw err;
    }
    beginPrimeTransfer(fromConversationId);
    logInfo(`continuation ${entry.token.slice(0, 8)} durably opened for session ${sessionId} in chat ${fromConversationId}`);
    return view(entry);
  })();
  openingBySession.set(sessionId, work);
  try {
    return await work;
  } finally {
    if (openingBySession.get(sessionId) === work) openingBySession.delete(sessionId);
  }
}

/**
 * Replace a rejected source request with a NEW marked turn in the SAME chat. Persist the
 * retirement and fresh token together: after a crash neither a duplicate Send nor an
 * abandoned source can be resurrected. Concurrent reports of the old final all get the
 * same successor. The source request was already answered; this is never a transport retry.
 */
export async function retryIncompleteHandoffNow(
  token: string,
  reason: string,
  maxRetries: number
): Promise<{ next: ContinuationView | null; exhausted: boolean } | null> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry) return null;
    if (principalUnknown(entry)) return null;
    if (entry.state === 'aborted') {
      const successor = [...byToken.values()].find(other => other.sessionId === entry.sessionId &&
        other.from === entry.from && isOpen(other) && other.briefRetries === entry.briefRetries + 1);
      return successor ? { next: view(successor), exhausted: false } : null;
    }
    if (entry.state !== 'awaiting-summary' || entry.handoffId || entry.capture) return null;
    if (entry.briefRetries >= maxRetries) return { next: null, exhausted: true };
    const next = makeContinuation(entry.sessionId, entry.from, entry.automatic, entry.project);
    next.briefRetries = entry.briefRetries + 1;
    next.requestedModel = entry.requestedModel;
    next.sourceTurnId = entry.sourceTurnId;
    const old = { ...durableRecord(entry), state: 'aborted' as const, error: reason, touchedAt: Date.now() };
    const snapshot = snapshotContinuations();
    snapshot.entries = snapshot.entries.map(record => record.token === token ? old : record);
    snapshot.entries.push(durableRecord(next));
    try {
      await writeDurableNow(CONTINUATIONS_STATE, snapshot);
    } catch (err) {
      writeDurableSoon(CONTINUATIONS_STATE, snapshotContinuations());
      throw err;
    }
    publishRecord(entry, old);
    byToken.set(next.token, next);
    // The prime transfer remains reserved for the same source; do not cancel it between turns.
    logInfo(`continuation ${token.slice(0, 8)} rejected incomplete brief; requesting attempt ${next.briefRetries + 1} with ${next.token.slice(0, 8)}`);
    return { next: view(next), exhausted: false };
  });
}

async function withCheckpointLock<T>(token: string, work: () => Promise<T>): Promise<T> {
  const prior = checkpointLocks.get(token);
  // Reserve each waiter immediately; several callers must not all resume from the
  // same predecessor and overwrite one another's staged durable transition.
  const current = prior ? prior.then(work, work) : work();
  checkpointLocks.set(token, current);
  try {
    return await current;
  } finally {
    if (checkpointLocks.get(token) === current) checkpointLocks.delete(token);
  }
}

/**
 * Claims the source prompt: the durable step taken before the composer is submitted at all.
 *
 * Granted from `not-attempted`, and equally from `attempted-unresolved`, because that state is
 * written before any click and is therefore proof that no prompt was ever dispatched. Handing
 * the claim to a second document cannot produce two Sends even if the first one was not dead,
 * only slow: the dispatch below is the transition that is exclusive, and only one document can
 * take it.
 *
 * It is refused from `dispatched-unresolved` and `sent`: past that point ChatGPT may already
 * hold the message, and the only honest ends are its own marker or an explicit cancel.
 */
export async function beginContinuationSourceSendNow(
  token: string, project?: string | null
): Promise<{ allowed: boolean; checkpoint: ContinuationSendCheckpoint } | null> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || !isOpen(entry) || entry.state !== 'awaiting-summary') return null;
    if (entry.sourceSend.state === 'attempted-unresolved') {
      return { allowed: true, checkpoint: { ...entry.sourceSend } };
    }
    if (entry.sourceSend.state !== 'not-attempted') {
      return { allowed: false, checkpoint: { ...entry.sourceSend } };
    }
    await transitionNow(entry, (current) => ({
      ...current,
      ...(project !== undefined ? { project: normalizeProjectId(project) } : {}),
      sourceSend: { state: 'attempted-unresolved', messageId: null }
    }));
    return { allowed: true, checkpoint: { ...entry.sourceSend } };
  });
}

/**
 * Arms the click, and is the exclusive step: exactly one caller moves the fence off
 * `attempted-unresolved`, and only that one may submit. After it returns true the prompt may
 * have reached ChatGPT — the click happens first and acceptance is observed seconds later — so
 * this app never offers the prompt again. The transaction ends at ChatGPT's marker or a cancel.
 */
export async function dispatchContinuationSourceSendNow(token: string, before?: string | null): Promise<boolean> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || !isOpen(entry) || entry.state !== 'awaiting-summary') return false;
    if (entry.sourceSend.state !== 'attempted-unresolved') return false;
    const dispatchedAt = Date.now();
    await transitionNow(entry, (current) => ({
      ...current,
      askedAt: current.askedAt ?? dispatchedAt,
      sourceSend: {
        state: 'dispatched-unresolved', messageId: null,
        before: typeof before === 'string' && before ? before.slice(0, 200) : null,
        dispatchedAt
      }
    }));
    return true;
  });
}

/**
 * Hands an armed source Send back when ChatGPT provably never received it.
 *
 * The dispatch fence is never replayed on doubt, and its only ends were ChatGPT's marker or a
 * cancel. A click that never reached ChatGPT has no marker, so the handoff waited forever with
 * nothing on screen (measured 2026-10-10: a manual Compact & resume stayed `awaiting-summary` across
 * an app restart and three pickups). The proof is ChatGPT's own history: a document loaded after
 * the click, once ChatGPT is idle, shows the marked prompt as the newest user message if it was
 * accepted. Still showing the very message that was newest before the click records a negative
 * observation without clearing the dispatch fence: a positive ACK can still win until the ticket
 * is durably aborted or a separately authorized retry begins.
 */
export async function releaseUndeliveredSourceDispatchNow(
  token: string, newestUserMessage: string | null, documentSince: number
): Promise<ContinuationSendCheckpoint | null> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || !isOpen(entry) || entry.state !== 'awaiting-summary') return null;
    const send = entry.sourceSend;
    if (send.state !== 'dispatched-unresolved' || typeof send.before !== 'string' || !send.before ||
        typeof send.dispatchedAt !== 'number' || newestUserMessage !== send.before ||
        !(documentSince > send.dispatchedAt) || Date.now() - send.dispatchedAt < SOURCE_UNDELIVERED_AFTER_MS) return null;
    if (typeof send.undeliveredAt !== 'number') {
      await transitionNow(entry, current => ({
        ...current,
        sourceSend: { ...send, undeliveredAt: Date.now() }
      }));
    }
    return { ...entry.sourceSend };
  });
}

/**
 * Terminally abandons a source handoff when the page can still prove no Send happened.
 *
 * This is the source-side counterpart to releasing a lost destination draft, except there is
 * nothing useful to retry automatically in chat A: a composer that rejected the instruction is
 * liable to survive reloads with the same stale draft and turn one bounded pickup schedule into
 * repeated UI churn. Both `not-attempted` and `attempted-unresolved` are pre-Send proofs; once
 * the dispatch fence has been crossed the outcome is ambiguous and only ChatGPT's marker or an
 * explicit user cancellation may end the transaction.
 */
export async function abortContinuationSourceBeforeSendNow(token: string, reason: string): Promise<boolean> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || !isOpen(entry) ||
        entry.state !== 'awaiting-summary' || !sendUnattempted(entry.sourceSend)) {
      return false;
    }
    if (entry.automatic) await refuseAutomaticCompactionNow(entry.sessionId, entry.from, entry.sourceTurnId);
    await transitionNow(entry, (current) => ({ ...current, state: 'aborted', error: reason }));
    cancelPrimeTransfer(entry.from);
    logWarn(`continuation ${entry.token.slice(0, 8)} durably abandoned before source Send — ${reason}`);
    noteAbandoned(entry, reason);
    return true;
  });
}

/** Binds the marked source prompt to ChatGPT's stable user-message identity. */
export async function bindContinuationSourceMessageNow(token: string, messageId: string, progress?: number): Promise<boolean> {
  if (!messageId || messageId.length > 200) return false;
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || !isOpen(entry) || entry.state !== 'awaiting-summary') return false;
    if (entry.sourceSend.state === 'sent') {
      if (entry.sourceSend.messageId !== messageId) return false;
      // Only growth of this exact marked response renews the manual waiting deadline.
      // Persist at most twice a minute; unchanged snapshots and a spinner alone buy no time.
      if (!entry.automatic && Number.isSafeInteger(progress) && progress! > entry.sourceProgress &&
          progress! <= 4_000_000 && Date.now() - entry.touchedAt >= 30_000) {
        await transitionNow(entry, current => ({ ...current, sourceProgress: progress! }));
      }
      return true;
    }
    if (entry.sourceSend.state !== 'dispatched-unresolved') return false;
    await transitionNow(entry, (current) => ({
      ...current,
      sourceProgress: Number.isSafeInteger(progress) && progress! >= 0 && progress! <= 4_000_000 ? progress! : 0,
      sourceSend: { state: 'sent', messageId }
    }));
    return true;
  });
}

/**
 * Claims the replacement bootstrap, before its composer is submitted at all.
 *
 * The same two steps as the source half, for the same reason, and it matters more here: the
 * replacement tab is opened by this app and is routinely reloaded or retargeted while it is
 * still typing. `attempted-unresolved` is reclaimable because nothing was dispatched under it.
 */
export async function beginContinuationDestinationSendNow(
  token: string
): Promise<{ allowed: boolean; checkpoint: ContinuationDestinationCheckpoint } | null> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || (entry.slotMigration && (!entry.slotMigration.projectReady ||
        !await slotMigrationProofsCurrent(entry.slotMigration))) || !isOpen(entry) || !entry.handoffId || entry.state === 'awaiting-summary' ||
        !await reusedSummaryStillFresh(entry)) return null;
    if (entry.destinationSend.state === 'attempted-unresolved') {
      return { allowed: true, checkpoint: { ...entry.destinationSend } };
    }
    if (entry.destinationSend.state !== 'not-attempted') {
      return { allowed: false, checkpoint: { ...entry.destinationSend } };
    }
    await transitionNow(entry, (current) => ({
      ...current,
      destinationSend: { state: 'attempted-unresolved', conversationId: null, messageId: null }
    }));
    return { allowed: true, checkpoint: { ...entry.destinationSend } };
  });
}

/**
 * Arms the replacement's click, exclusively. Past this the bootstrap may exist server-side in a
 * chat this app cannot yet name, so it is never retyped; only the marked message resolves it.
 */
export async function dispatchContinuationDestinationSendNow(token: string): Promise<boolean> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || (entry.slotMigration && (!entry.slotMigration.projectReady ||
        !await slotMigrationProofsCurrent(entry.slotMigration))) || !isOpen(entry) || !entry.handoffId || entry.state === 'awaiting-summary' ||
        !await reusedSummaryStillFresh(entry)) return false;
    if (entry.destinationSend.state !== 'attempted-unresolved') return false;
    await transitionNow(entry, (current) => ({
      ...current,
      destinationSend: { state: 'dispatched-unresolved', conversationId: null, messageId: null }
    }));
    noteResumeDispatch(entry.token, entry.sessionId);
    return true;
  });
}

/**
 * Takes an armed replacement dispatch back, on the one proof that nothing left the page: the
 * composer no longer held the brief in a chat that still had no id, so the click had nothing
 * to submit and ChatGPT nothing to accept. The user pressing Escape as the brief lands is that
 * case. A composer still holding the text is the ambiguous one and stays armed; only the marked
 * message or a cancel resolves it. Released, the brief may be offered to a fresh chat again.
 */
export function continuationClaimedBy(token: string, claimant: string): boolean {
  return byToken.get(token)?.claimedBy === claimant;
}

export async function releaseContinuationDestinationSendNow(token: string, unattemptedClaimant?: string): Promise<boolean> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || !isOpen(entry) || !entry.handoffId || entry.state === 'awaiting-summary') return false;
    // Command retirement has no page proof of loss. It can release only its own
    // still-unattempted claim, rechecked inside the same Send checkpoint lock.
    if (unattemptedClaimant !== undefined &&
        (entry.claimedBy !== unattemptedClaimant || entry.destinationSend.state !== 'not-attempted')) return false;
    if (entry.destinationSend.state === 'sent') return false;
    if (entry.destinationSend.state === 'not-attempted' && entry.claimedBy === null) return true;
    // The claim goes with the dispatch. It named the one command whose page was to send the
    // brief; that page has sent nothing and its command is retired, so the next command — a
    // fresh id — must be able to claim, or the released brief could never be offered again.
    await transitionNow(entry, (current) => ({
      ...current,
      state: current.state === 'claimed' ? 'awaiting-chat' : current.state,
      claimedBy: null,
      destinationSend: { state: 'not-attempted', conversationId: null, messageId: null }
    }));
    endResumeClaim(entry.token);
    return true;
  });
}

/** The failed browser attempt and its next due time are one durable transition. */
export async function failResumeOpeningNow(token: string, claimant: string, reason: string,
  failedModel: boolean, maxAttempts: number, backoffMs: readonly number[], projectEntry = false): Promise<{ failures: number; retryAt: number | null } | null> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    // The durable failure precedes the bridge's receipt. HTTP ACK retransmission
    // after a crash must return the same attempt, including after terminal abort.
    if (projectEntry && entry && !principalUnknown(entry) &&
        entry.openingFailureCommandId === claimant)
      return { failures: entry.openingFailures, retryAt: entry.openingRetryAt };
    if (!entry || principalUnknown(entry) || !isOpen(entry) || !['claimed', 'awaiting-chat'].includes(entry.state) ||
        (entry.claimedBy !== claimant && entry.claimedBy !== null) ||
        entry.destinationSend.state !== 'not-attempted') return null;
    // A missed automatic browser pickup is paced by `compactionWatch` (15 min,
    // then hourly), not by a second retry counter. Keep the fast budget bounded
    // at three; after it is spent the same ticket remains eligible for that watch.
    const failures = projectEntry ? entry.openingFailures + 1
      : Math.min(entry.openingFailures + 1, maxAttempts);
    recordHistoryTelemetry('resume-opening-failed', { at: Date.now(), conversationId: entry.from });
    // After the third Project failure, give the CEO one final quiet window
    // before the exact-source rescue may create the fallback chat.
    const retryAt = projectEntry
      ? reason === 'project-home-draft-blocked' ? null
        : Date.now() + backoffMs[Math.min(failures - 1, backoffMs.length - 1)]!
      : entry.automatic || failures >= maxAttempts ? null
        : Date.now() + backoffMs[Math.min(failures - 1, backoffMs.length - 1)]!;
    await transitionNow(entry, current => ({ ...current,
      state: 'awaiting-chat', claimedBy: null,
      destinationSend: { state: 'not-attempted', conversationId: null, messageId: null },
      openingFailures: failures, openingRetryAt: retryAt,
      openingRetryLimit: projectEntry ? 3 : current.openingRetryLimit,
      openingFailureCommandId: projectEntry ? claimant : null,
      openingFallbackModel: current.openingFallbackModel || failedModel,
      error: reason === 'project-home-draft-blocked' ? reason
        : failures >= maxAttempts ? `Resume could not open after ${failures} attempts: ${reason}` : null
    }));
    endResumeClaim(token);
    return { failures, retryAt };
  });
}

/** The user's explicit Retry starts a new bounded series on the same saved brief. */
export async function retryResumeOpeningNow(token: string, maxAttempts: number): Promise<boolean> {
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || !isOpen(entry) || entry.state !== 'awaiting-chat' || entry.claimedBy !== null ||
        entry.destinationSend.state !== 'not-attempted' || entry.openingFailures < maxAttempts) return false;
    await transitionNow(entry, current => ({ ...current, openingFailures: 0, openingRetryAt: null,
      openingFallbackModel: true, error: null }));
    return true;
  });
}

/** Binds the marked bootstrap to its exact ChatGPT conversation and user-message identity. */
export async function bindContinuationDestinationMessageNow(
  token: string,
  conversationId: string,
  messageId: string,
  allowTerminalDecisionProof = false
): Promise<boolean> {
  if (!conversationId || !messageId || conversationId.length > 256 || messageId.length > 200) return false;
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || !entry.handoffId || conversationId === entry.from) return false;
    // Exact destination identity remains a proof after the transaction commits. A content
    // script can reload after B was durably attached but before it correlated the first tool
    // request; making `isOpen()` the first gate turned that harmless reload into an identity
    // dead-end even though the WAL still holds the exact B + message id pair. Re-reading the
    // already-sent checkpoint is idempotent and cannot move or reopen anything.
    if (entry.destinationSend.state === 'sent') {
      return (
        entry.destinationSend.conversationId === conversationId &&
        entry.destinationSend.messageId === messageId
      );
    }
    // B's first attributed tool call can commit the transaction before the page reports the
    // message it typed. Recording that message for the committed destination moves nothing, and
    // it is the resume boundary the page feed needs (where A's rows stop).
    const committedHere = entry.state === 'committed' && entry.to === conversationId;
    // A bounded-recovery ticket may still receive exact native proof late. Recording this
    // exact message is read-only with respect to ownership; commit below still rechecks A.
    const decisionProof = allowTerminalDecisionProof && entry.state === 'needs-decision';
    if (!isOpen(entry) && !committedHere && !decisionProof) return false;
    if (entry.destinationSend.state !== 'dispatched-unresolved') return false;
    await transitionNow(entry, (current) => ({
      ...current,
      destinationSend: { state: 'sent', conversationId, messageId }
    }));
    return true;
  });
}

/**
 * Stores ChatGPT's final answer for the compaction turn as this session's handoff.
 *
 * The caller is responsible for having captured the answer belonging to that exact
 * generation; this refuses only what it can see is wrong — an empty brief, or one arriving
 * for a continuation that is no longer waiting for it. An empty or interrupted answer leaves
 * the transaction where it was, so the session stays in chat A and nothing is opened.
 *
 * Exactly one handoff is written per continuation. A capture arriving after that one exists
 * is answered with it — the same id, reported as the success it is — because the alternative
 * is a lost tool result looking like a failure and driving a second flow. That holds whether
 * the retry carries the identical text or a re-observed variant of it: there is one brief for
 * this compaction, and it is the one already stored.
 */
export async function attachSummary(token: string, text: string, requireWholeBrief = false): Promise<Handoff | null> {
  const brief = text.trim();
  if (!brief) return null;
  return capture(token, brief, async (entry) =>
    prepareHandoff({
      sessionId: entry.sessionId,
      text: brief,
      continuationToken: entry.token,
      sourceConversationId: entry.from,
      sourceTurnId: entry.sourceTurnId,
      requireWholeBrief
    })
  );
}

/** The internal durable fallback uses the same WAL/provenance gate, with no model-content floor. */
export async function attachDurableFallback(token: string, text: string): Promise<Handoff | null> {
  const brief = text.trim();
  if (!brief) return null;
  return capture(token, brief, async entry => prepareHandoff({
    sessionId: entry.sessionId,
    text: brief,
    continuationToken: entry.token,
    sourceConversationId: entry.from,
    sourceTurnId: entry.sourceTurnId,
    durableFallback: true,
    notes: ['App-generated fallback from the durable session history; model brief incomplete']
  }));
}

/** Leads a summary written in an earlier chat of the session, so the new chat checks what changed since. */
export function earlierSummaryNote(createdAt: number): string {
  return `This summary was written in an earlier chat of this conversation (${new Date(createdAt).toISOString().slice(0, 16).replace('T', ' ')} UTC). ` +
    'Work may have continued after it in later chats. Before redoing anything, check the current state of the files, the version ' +
    'history, deployments and running services, and continue from what is actually there.';
}

/** The plan notice prepareHandoff appends; a reused brief gets the current one instead. */
const PLAN_NOTICE_HEAD = '\n\nSaved task plan at handoff (reported progress, not verification evidence):\n';

/**
 * Opens a new Compact & Resume from the summary an abandoned one already captured (#1215).
 *
 * The summary was written by ChatGPT for this session's current chat, so no new compaction
 * prompt goes there: the source send is recorded as sent, which is what produced that summary.
 * The brief then goes through {@link attachSummary} as a fresh handoff bound to this
 * continuation, so its provenance, recording and restart recovery are the ordinary ones, and
 * the replacement chat is claimed and committed exactly as after any capture. Refused (null)
 * unless it is the session's latest handoff, written in its current chat, with nothing open.
 */
/**
 * The session's latest saved summary when a new chat can start from it: still the latest, readable, written
 * in this session's current chat or an earlier one of its chats, with a brief left after the plan notice.
 * The summary of an earlier chat is accepted too: the current chat may never have written one, because
 * ChatGPT stopped serving it (2026-11-01: "temporarily limited access to this conversation history" for
 * hours, at about 400k tokens). Its brief then says that work went on after it.
 */
async function usableSummary(sessionId: string, handoffId: string): Promise<{ saved: Handoff; brief: string } | null> {
  const session = await getSession(sessionId);
  // An earlier handoff cannot replace a chat with a turn that is still live. A persisted
  // activeTurnId alone is historical evidence after a restart, so the bridge supplies the
  // exact recorder/tool owner probe; callers without that probe fail closed.
  if (!session?.conversationId || isTurnLive(session) || session.lastHandoffId !== handoffId) return null;
  const lineage = session.chatIds.join('\u0000');
  const saved = await readHandoff(sessionId, handoffId).catch(() => null);
  if (!saved || saved.id !== handoffId) return null;
  // A saved brief describes one exact boundary. Later completed work in A
  // makes it unsafe even if this is still the newest handoff on disk.
  if (await completedSourceWorkAfterHandoff(sessionId, saved) !== false) return null;
  const latest = await getSession(sessionId).catch(() => null);
  if (!latest || latest.conversationId !== session.conversationId || latest.lastHandoffId !== handoffId ||
      latest.chatIds.join('\u0000') !== lineage || isTurnLive(latest)) return null;
  const source = saved.provenance?.sourceConversationId;
  const earlier = !!source && source !== latest.conversationId;
  if (earlier && !latest.chatIds.includes(source)) return null;
  const cut = saved.text.lastIndexOf(PLAN_NOTICE_HEAD);
  const written = (cut >= 0 ? saved.text.slice(0, cut) : saved.text).trim();
  if (!written) return null;
  return { saved, brief: earlier ? `${earlierSummaryNote(saved.createdAt)}\n\n${written}` : written };
}

/** Evidence after the handoff's durable journal marker, not wall-clock age. */
async function completedSourceWorkAfterHandoff(sessionId: string, saved: Handoff): Promise<boolean | null> {
  try {
    const events = await readEvents(sessionId, { kinds: ['handoff', 'turn_start', 'turn_end', 'user_message'] });
    const marker = events.find(event => event.kind === 'handoff' && event.handoffId === saved.id);
    if (!marker) return null;

    const sourceConversationId = saved.provenance?.sourceConversationId;
    // A new source turn after the handoff boundary is activity even before it reaches
    // turn_end. This matters after restart when meta.activeTurnId may be null while the
    // journal already contains the beginning of a stalled turn.
    if (sourceConversationId && events.some(event => event.kind === 'turn_start' &&
        event.seq > marker.seq && event.conversationId === sourceConversationId)) return true;

    // The compaction turn itself may be observed as completed after the durable handoff
    // marker. It is the only source-side work the handoff describes.
    let sourceTurnId = saved.provenance?.sourceTurnId ?? null;
    // A manual ticket can be opened while A is idle, before the compaction prompt is sent.
    // In that case its frozen sourceTurnId is correctly null, but the prompt's turn starts
    // before the handoff marker and may finish just after it. Recover only the unique turn
    // that was already open in the exact source conversation at that durable boundary.
    // Ambiguous overlapping starts remain fail-closed; turns that start after the marker are
    // always new source work and continue to invalidate the saved summary.
    if (!sourceTurnId && sourceConversationId) {
      const openAtMarker = new Set<string>();
      for (const event of events) {
        if (event.seq >= marker.seq) break;
        if (event.kind === 'turn_start' && event.conversationId === sourceConversationId && event.turnId) {
          openAtMarker.add(event.turnId);
        } else if (event.kind === 'turn_end' && event.conversationId === sourceConversationId && event.turnId) {
          openAtMarker.delete(event.turnId);
        }
      }
      if (openAtMarker.size > 1) return null;
      if (openAtMarker.size === 1) sourceTurnId = [...openAtMarker][0]!;
    }
    const isSourceTurn = (event: Extract<SessionEvent, { kind: 'turn_end' }>): boolean =>
      !!sourceTurnId && event.turnId === sourceTurnId &&
      !!sourceConversationId && event.conversationId === sourceConversationId;

    // The exact first turn in B is part of the committed resume transaction, not
    // independent work. Its exception requires both durable WAL delivery identity and
    // the matching recorded native user message after this handoff's marker.
    const committedBootstrapTurnIds = new Set<string>();
    for (const entry of byToken.values()) {
      const checkpoint = entry.destinationSend;
      if (entry.sessionId !== sessionId ||
          (entry.handoffId !== saved.id && entry.reusedHandoffId !== saved.id) || entry.state !== 'committed' ||
          checkpoint.state !== 'sent' || !checkpoint.conversationId || !checkpoint.messageId) continue;
      const bootstrap = events.find(event => event.kind === 'user_message' && event.seq > marker.seq &&
        event.conversationId === checkpoint.conversationId && event.messageId === checkpoint.messageId && event.turnId);
      if (bootstrap?.kind === 'user_message' && bootstrap.turnId) committedBootstrapTurnIds.add(bootstrap.turnId);
    }

    return events.some(event => event.kind === 'turn_end' && event.seq > marker.seq &&
      event.outcome === 'completed' && !isSourceTurn(event) && !committedBootstrapTurnIds.has(event.turnId ?? ''));
  } catch { return null; }
}

/** A failed pre-Send rescue may be retired only after new completed work in its source. */
export async function sourceAdvancedAfterHandoff(sessionId: string, handoffId: string): Promise<boolean> {
  const saved = await readHandoff(sessionId, handoffId).catch(() => null);
  if (!saved) return false;
  return await completedSourceWorkAfterHandoff(sessionId, saved) === true;
}

/** Every manual saved-summary reopening retains the ORIGINAL snapshot as its
 * authority, not its newly attached copy. Fail closed across awaits/restarts. */
async function reusedSummaryStillFresh(entry: Continuation): Promise<boolean> {
  if (!entry.reusedHandoffId) return true;
  const session = await getSession(entry.sessionId).catch(() => null);
  if (!session || session.conversationId !== entry.from || isTurnLive(session) ||
      session.archivedAt) return false;
  const saved = await readHandoff(entry.sessionId, entry.reusedHandoffId).catch(() => null);
  if (!saved || await completedSourceWorkAfterHandoff(entry.sessionId, saved) !== false) return false;
  const latest = await getSession(entry.sessionId).catch(() => null);
  return !!latest && latest.conversationId === entry.from && !latest.archivedAt && !isTurnLive(latest);
}

/** Whether a new chat could start from this saved summary now, open continuations aside. */
export async function savedSummaryUsable(sessionId: string, handoffId: string): Promise<boolean> {
  return (await usableSummary(sessionId, handoffId)) !== null;
}

/** The exact saved text for the alternative, outbox-backed new-chat recovery.
 * Reuse the same current-session, provenance and plan-tail checks as the native
 * continuation instead of copying an unverified handoff from disk. */
export async function savedBriefForNewChat(sessionId: string, handoffId: string): Promise<string | null> {
  return (await usableSummary(sessionId, handoffId))?.brief ?? null;
}

/**
 * A captured brief is only a safe source for automatic recreation while A has
 * produced no new work since that exact handoff. Notes and failed browser
 * attempts are administrative; new turns, content and tool calls are not.
 * Read failures or missing source evidence refuse the operation.
 */
/** How long the source chat must show no activity before it counts as settled for recreation or archive. */
const SOURCE_IDLE_MS = 3 * 60_000;
export async function recreationSourceQuiet(
  sessionId: string, sourceConversationId: string, handoffId: string,
  afterRebind = false, currentHandoffId = handoffId, destinationMessageId: string | null = null,
  expectedArchiveAt: number | null = null
): Promise<boolean> {
  const liveSource = () => liveConversations().filter(row =>
    row.conversationId === sourceConversationId && (row.generating || !!row.activeTurnId));
  const eligible = (session: Awaited<ReturnType<typeof getSession>>): boolean =>
    !!session && (expectedArchiveAt === null ? !session.archivedAt : session.archivedAt === expectedArchiveAt) &&
    (afterRebind
      ? session.conversationId !== sourceConversationId &&
        session.chatIds.includes(sourceConversationId) &&
        typeof session.retiredChatAt?.[sourceConversationId] === 'number'
      : session.conversationId === sourceConversationId &&
        session.lastHandoffId === currentHandoffId && !session.activeTurnId);
  try {
    const before = await getSession(sessionId);
    if (!eligible(before)) return false;
    const saved = await readHandoff(sessionId, handoffId);
    if (!saved || saved.provenance?.sourceConversationId !== sourceConversationId) return false;
    const handoffs = await readEvents(sessionId, { kinds: ['handoff'] });
    const marker = handoffs.find(event => event.kind === 'handoff' && event.handoffId === handoffId);
    if (!marker) return false;
    const options = {
      from: marker.seq + 1,
      kinds: ['turn_start', 'turn_end', 'user_message', 'assistant_message', 'tool_call'] as const
    };
    let changes = await readEvents(sessionId, options);
    const after = await getSession(sessionId);
    let final = after;
    if (before?.events !== after?.events) {
      // An administrative note may land while the journal is being read.
      // Rescan once to include any concurrent source evidence, then require
      // the session event watermark to stay fixed across that second read.
      changes = await readEvents(sessionId, options);
      final = await getSession(sessionId);
      if (final?.events !== after?.events) return false;
    }
    // A and B share the journal. Once rebind commits, B's turns and replies
    // are legitimate even before asynchronous cleanup runs. Every event
    // beyond the exact bootstrap must prove B ownership; a late A event or
    // unknown origin refuses to archive A. Never infer ownership from time.
    // The source generation can report its final `turn_end` *after* the handoff
    // has already been published. This happened on 2026-11-10 in edd3f020:
    // handoff seq 1359, completed end seq 1361. A late end is not new work.
    // Prove its start precedes the handoff; an end of a new generation cannot
    // certify a stale live recorder's `generating` state as harmless.
    const finishedSourceTurns = new Set(changes.filter(event =>
      event.kind === 'turn_end' && event.outcome === 'completed' && !!event.turnId &&
      !!saved.provenance?.sourceTurnId && event.turnId === saved.provenance.sourceTurnId &&
      !!before?.timelineTurns?.[event.turnId] &&
      (before.timelineTurns?.[event.turnId]?.origin ?? Number.POSITIVE_INFINITY) < marker.seq &&
      (!event.conversationId || event.conversationId === sourceConversationId)
    ).map(event => event.turnId));
    if (liveSource().some(row => !row.activeTurnId || !finishedSourceTurns.has(row.activeTurnId))) return false;
    // CEO policy (2026-11-11): a busy chat must still be recreated and, once it settles, retired. Work the source
    // did after the saved handoff is tolerated (the new chat carries the brief); what is never tolerated is a live
    // turn or activity inside the idle window, so a chat paused between two tool calls is not archived under its work.
    if (!afterRebind) {
      // The compaction turn that wrote the handoff is the handoff itself, never new work, however late it ends.
      const handoffTurn = saved.provenance?.sourceTurnId;
      const newWork = changes.filter(event => !(handoffTurn && event.turnId === handoffTurn &&
        (event.kind === 'turn_start' || event.kind === 'turn_end' || event.kind === 'assistant_message')));
      const lastActivity = Math.max(0, ...newWork.map(event => event.time));
      return eligible(final) && Date.now() - lastActivity >= SOURCE_IDLE_MS;
    }
    return eligible(final) && changes.every(event => {
      if (!afterRebind) {
        // After a reload the recorder may append the same source compaction turn's
        // start or final assistant message again. These are *the handoff itself*,
        // not new user work. Match the original generation identity, original
        // conversation and pre-marker start, not merely a nearby timestamp.
        if (event.kind === 'turn_end') return !!event.turnId && finishedSourceTurns.has(event.turnId);
        if (event.kind === 'assistant_message') return !!saved.provenance?.sourceTurnId &&
          event.turnId === saved.provenance.sourceTurnId &&
          !!before?.timelineTurns?.[event.turnId] &&
          (before.timelineTurns[event.turnId]?.origin ?? Number.POSITIVE_INFINITY) < marker.seq &&
          (!event.conversationId || event.conversationId === sourceConversationId);
        return event.kind === 'turn_start' && !!saved.provenance?.sourceTurnId &&
          event.turnId === saved.provenance.sourceTurnId &&
          (!event.conversationId || event.conversationId === sourceConversationId);
      }
      if (event.kind === 'turn_end' && finishedSourceTurns.has(event.turnId)) return true;
      if (event.kind === 'user_message' && !!destinationMessageId &&
          event.messageId === destinationMessageId &&
          (!event.conversationId || event.conversationId === final?.conversationId)) return true;
      const origin = event.kind === 'tool_call' ? event.call.conversationId : event.conversationId;
      return !!final?.conversationId && origin === final.conversationId;
    });
  } catch {
    return false;
  }
}

export async function reopenWithHandoffNow(sessionId: string, handoffId: string,
  options: { recreatedFrom?: string; heading?: string } = {}): Promise<ContinuationView | null> {
  sweep();
  const session = await getSession(sessionId);
  if (!session?.conversationId || session.lastHandoffId !== handoffId) return null;
  const from = session.conversationId;
  if (accountMigrationPrincipalBlocked(sessionId, from)) return null;
  if (openingBySession.has(sessionId) || [...byToken.values()].some((entry) => entry.sessionId === sessionId && isOpen(entry))) return null;
  const usable = await usableSummary(sessionId, handoffId);
  if (!usable) return null;
  const { saved, brief } = usable;
  const recreationText = options.heading ? `${options.heading}\n\n${brief}` : brief;
  // Reading a handoff yields: a different ticket (including an account migration) or an
  // A -> B rebind may have won meanwhile. Never treat openContinuationNow's existing-token
  // return as permission to attach this summary to that other operation.
  const current = await getSession(sessionId);
  if (current?.conversationId !== from || current.lastHandoffId !== handoffId ||
      await completedSourceWorkAfterHandoff(sessionId, saved) !== false ||
      accountMigrationPrincipalBlocked(sessionId, from) ||
      saved.notes?.some(note => /account migration brief|account migration/i.test(note)) ||
      /^ACCOUNT MIGRATION BRIEF\b/i.test(saved.text.trim())) return null;
  // Chat B belongs beside chat A: reuse the Project the abandoned run carried, when it is still known.
  const prior = saved.provenance?.continuationId
    ? [...byToken.values()].find((entry) => handoffContinuationId(entry.token) === saved.provenance?.continuationId)
    : undefined;
  // This check and openContinuationNow's synchronous openingBySession reservation have no
  // await between them. A concurrent owner can no longer be adopted as this reopen's token.
  if (prior && principalUnknown(prior)) return null;
  if (options.recreatedFrom) {
    const failed = byToken.get(options.recreatedFrom);
    if (!failed || failed.sessionId !== sessionId || failed.from !== from ||
        failed.state !== 'aborted' || failed.handoffId !== handoffId ||
        failed.openingFailures < 2 || failed.recreatedFrom ||
        failed.destinationSend.state !== 'not-attempted' ||
        [...byToken.values()].some(other => other.recreatedFrom === failed.token)) return null;
    // The estimate is local, but it must exist and still describe the same source.
    // A restored session with a missing/invalid context counter cannot authorize
    // an unattended re-creation solely on an old saved summary.
    if (!Number.isFinite(current.contextTokens) || current.contextTokens < 0 ||
        !Number.isFinite(saved.sourceTokens) || saved.sourceTokens < 0) return null;
  }
  if (options.recreatedFrom && !await recreationSourceQuiet(sessionId, from, handoffId)) return null;
  if (openingBySession.has(sessionId) || [...byToken.values()].some((entry) => entry.sessionId === sessionId && isOpen(entry))) return null;
  const opened = await openContinuationNow(sessionId, from, false,
    prior?.project ?? normalizeProjectId(session.projectId), null, options.recreatedFrom ?? null, handoffId);
  const entry = byToken.get(opened.token);
  if (!entry || opened.state !== 'awaiting-summary') return null;
  const marked = await withCheckpointLock(entry.token, async () => {
    if (!isOpen(entry) || entry.state !== 'awaiting-summary' || entry.sourceSend.state !== 'not-attempted') return false;
    await transitionNow(entry, (current) => ({ ...current, sourceSend: { state: 'sent', messageId: null } }));
    return true;
  });
  if (!marked) return null;
  // A completed turn while this reopen was reserving the new transaction wins;
  // never attach the now-obsolete brief to a destination command.
  if (await completedSourceWorkAfterHandoff(sessionId, saved) !== false) {
    await abortContinuationNow(entry.token, 'the source completed more work after the saved summary');
    return null;
  }
  const handoff = await attachSummary(entry.token, recreationText, !!options.recreatedFrom);
  if (!handoff) {
    await abortContinuationNow(entry.token, 'the saved summary could not be stored again');
    return null;
  }
  // Saving the new copy is asynchronous. A can complete a new generation while
  // the file/WAL/timeline are being written; the new summary must never escape.
  if (!await reusedSummaryStillFresh(entry)) {
    await abortContinuationNow(entry.token, 'the source completed more work during saved-summary capture');
    return null;
  }
  if (options.recreatedFrom &&
      !await recreationSourceQuiet(sessionId, from, handoffId, false, handoff.id)) {
    await abortContinuationNow(entry.token, 'source became active while recreating its saved handoff');
    return null;
  }
  logInfo(`continuation ${entry.token.slice(0, 8)} reopened from handoff ${handoffId} as ${handoff.id}`);
  return view(entry);
}

/**
 * Continue in a NEW chat from a brief the app wrote itself, without asking chat A for anything
 * (HISTORY-THROTTLE fast path, and a Compact & Resume whose model brief never arrived).
 *
 * Same fences as {@link reopenWithHandoffNow}: A must still be the session's current chat, no
 * continuation of any kind (Compact & Resume, saved-summary reopen, account migration) may be
 * open for the session, and an account migration's blocked principal refuses it. The source
 * send is recorded as `sent` (A was deliberately not asked), the brief goes through the durable
 * fallback gate, and claim, commit and restart recovery are the ordinary ones: one local
 * session, A -> B, one logical entry.
 */
export async function openLocalBriefContinuationNow(
  sessionId: string,
  fromConversationId: string,
  brief: string,
  project: string | null = null,
  targetSlot: import('../../shared/slots.js').ChatSlot | null = null,
  slotMigration: SlotMigrationBinding | null = null
): Promise<ContinuationView | null> {
  sweep();
  const text = brief.trim();
  if (!text) return null;
  const session = await getSession(sessionId);
  if (!session || session.conversationId !== fromConversationId) return null;
  if (slotMigration) {
    if (!validSlotMigration(slotMigration) || (session.slot ?? 1) !== slotMigration.source.slot ||
        !await slotMigrationProofsCurrent(slotMigration)) return null;
  }
  if (accountMigrationPrincipalBlocked(sessionId, fromConversationId)) return null;
  if (openingBySession.has(sessionId) || [...byToken.values()].some((entry) => entry.sessionId === sessionId && isOpen(entry))) return null;
  let opened: ContinuationView;
  try { opened = await openContinuationNow(sessionId, fromConversationId, false, project, null, null, null, targetSlot, slotMigration); }
  catch { return null; }
  const entry = byToken.get(opened.token);
  if (!entry || opened.state !== 'awaiting-summary' || entry.migrationCorrelation ||
      (slotMigration && JSON.stringify(entry.slotMigration) !== JSON.stringify(slotMigration))) return null;
  const marked = await withCheckpointLock(entry.token, async () => {
    if (!isOpen(entry) || entry.state !== 'awaiting-summary' || entry.sourceSend.state !== 'not-attempted') return false;
    await transitionNow(entry, (current) => ({ ...current, sourceSend: { state: 'sent', messageId: null } }));
    return true;
  });
  if (!marked) return null;
  const handoff = await attachDurableFallback(entry.token, text);
  if (!handoff) {
    await abortContinuationNow(entry.token, 'the app-written brief could not be stored');
    return null;
  }
  logInfo(`continuation ${entry.token.slice(0, 8)} opened from an app-written brief for session ${sessionId} as ${handoff.id}`);
  return view(entry);
}

/** The target Project is now verified in the exact account-bound slot; release the held resume. */
export async function completeSlotMigrationProject(token: string, projectId: string, accountHash: string): Promise<boolean> {
  const entry = byToken.get(token);
  if (!entry?.slotMigration || !validSlotMigration(entry.slotMigration) ||
      entry.slotMigration.target.accountHash !== accountHash || !normalizeProjectId(projectId) ||
      entry.state !== 'awaiting-chat' || entry.claimedBy !== null) return false;
  if (!await slotMigrationProofsCurrent(entry.slotMigration)) return false;
  if (entry.slotMigration.projectReady) return entry.project === normalizeProjectId(projectId);
  await transitionNow(entry, current => ({
    ...current,
    project: normalizeProjectId(projectId),
    slotMigration: { ...current.slotMigration!, projectReady: true }
  }));
  return true;
}

/** Exact continuations held on a native Project creation; the request must match slot, account and project. */
export function slotMigrationsWaitingForProject(slot: import('../../shared/slots.js').ChatSlot,
  localProjectId: string, accountHash: string): ContinuationView[] {
  return [...byToken.values()].filter(entry => entry.state === 'awaiting-chat' && entry.slotMigration &&
    !entry.slotMigration.projectReady && entry.targetSlot === slot &&
    entry.slotMigration.localProjectId === localProjectId && entry.slotMigration.target.accountHash === accountHash)
    .map(view);
}

/**
 * A Compact & Resume still waiting for the model's brief takes the app's own brief instead
 * (the model's brief timed out). Only for the exact open ticket of the session that waits for a
 * summary, that no handoff has answered, whose source prompt was sent or never attempted. If the
 * model's brief lands first, or lands after, the first stored handoff wins (capture is idempotent).
 */
export async function adoptLocalBriefForOpenTicketNow(sessionId: string, token: string, brief: string): Promise<ContinuationView | null> {
  sweep();
  const text = brief.trim();
  const entry = byToken.get(token);
  if (!text || !entry || entry.sessionId !== sessionId || !isOpen(entry) || entry.migrationCorrelation || principalUnknown(entry)) return null;
  if (entry.state !== 'awaiting-summary' || entry.handoffId) return null;
  if (entry.sourceSend.state !== 'sent' && entry.sourceSend.state !== 'not-attempted') return null;
  const marked = await withCheckpointLock(entry.token, async () => {
    if (!isOpen(entry) || entry.state !== 'awaiting-summary' || entry.handoffId) return false;
    if (entry.sourceSend.state === 'sent') return true;
    if (entry.sourceSend.state !== 'not-attempted') return false;
    await transitionNow(entry, (current) => ({ ...current, sourceSend: { state: 'sent', messageId: null } }));
    return true;
  });
  if (!marked) return null;
  const handoff = await attachDurableFallback(entry.token, text);
  if (!handoff) return null;
  logInfo(`continuation ${entry.token.slice(0, 8)} took the app-written brief ${handoff.id}: the model's brief did not arrive`);
  return view(entry);
}

/**
 * Opens a Compact & Resume whose source chat A belongs to another ChatGPT account.
 *
 * A cannot be asked for a brief: the signed-in account no longer finds it. The app's own brief,
 * assembled from the durable session history, takes the model brief's place through the same
 * fallback gate as {@link attachDurableFallback}; nothing is sent to A (the source send is
 * recorded as sent, exactly as when reopening from a saved summary). Claim, commit, restart
 * recovery and the single local session S: A → B are then the ordinary ones. Refused (null)
 * unless A is still S's current chat and no continuation is open for S.
 */
export async function openAccountMigrationNow(
  sessionId: string,
  fromConversationId: string,
  brief: string,
  correlation: AccountMigrationCorrelation,
  project: string | null = null
): Promise<ContinuationView | null> {
  // No authenticated historical source principal or destination binding exists. This
  // owner refuses direct callers as well as the ordinary migration coordinator.
  if (correlation.type === 'account-migration') return null;
  sweep();
  const text = brief.trim();
  if (!text || !isAccountMigrationCorrelation(correlation) ||
      correlation.owner !== sessionId || correlation.origin !== fromConversationId) return null;
  const session = await getSession(sessionId);
  if (!session || session.conversationId !== fromConversationId) return null;
  if (openingBySession.has(sessionId)) return null;
  const exact = accountMigrationContinuationForCorrelation(correlation);
  if (exact && exact.state !== 'awaiting-summary') return null;
  // `sent` here means the app-owned migration prompt was deliberately bypassed because A
  // belongs to another account. A crash may occur after that durable checkpoint but before
  // capture() stores the app brief. Re-enter capture with the same tuple; capture() is
  // idempotent and returns an already-written handoff instead of creating another.
  if (exact && exact.sourceSend.state !== 'not-attempted' && exact.sourceSend.state !== 'sent') return null;
  const open = accountMigrationContinuationForSession(sessionId);
  if (open && !sameAccountMigrationCorrelation(open.migrationCorrelation, correlation)) return null;
  // Not `automatic`: Auto compaction Off, a Pro selection or the automatic pickup policy own
  // threshold tickets only, and must never cancel or gate a chat that cannot continue at all.
  let opened: ContinuationView;
  try { opened = await openContinuationNow(sessionId, fromConversationId, false, project, correlation); }
  catch { return null; }
  const entry = byToken.get(opened.token);
  if (!entry || opened.state !== 'awaiting-summary' ||
      !sameAccountMigrationCorrelation(entry.migrationCorrelation, correlation)) return null;
  const marked = await withCheckpointLock(entry.token, async () => {
    if (!isOpen(entry) || entry.state !== 'awaiting-summary') return false;
    if (entry.sourceSend.state === 'sent') return true;
    if (entry.sourceSend.state !== 'not-attempted') return false;
    await transitionNow(entry, (current) => ({ ...current, sourceSend: { state: 'sent', messageId: null } }));
    return true;
  });
  if (!marked) return null;
  const handoff = await capture(entry.token, text, async (current) => prepareHandoff({
    sessionId: current.sessionId,
    text,
    continuationToken: current.token,
    sourceConversationId: current.from,
    sourceTurnId: current.sourceTurnId,
    durableFallback: true,
    notes: ['App-generated account migration brief: the source chat belongs to another ChatGPT account']
  }));
  if (!handoff) {
    await abortContinuationNow(entry.token, 'the account migration brief could not be stored');
    return null;
  }
  logInfo(`continuation ${entry.token.slice(0, 8)} opened for an account migration of session ${sessionId} as ${handoff.id}`);
  return view(entry);
}

/**
 * The one path a brief becomes this continuation's.
 *
 * Single-flight, and the lock is taken before the first await. Two captures of the same
 * finished generation — the page reporting it twice, or a retried report racing the original
 * — would otherwise both see `awaiting-summary`, both produce a handoff, and both store: two
 * briefs for one compaction, of which the second silently wins. Duplicates wait on the first
 * attempt and are answered with its result.
 */
async function capture(
  token: string,
  text: string,
  produce: (entry: Continuation) => Promise<Handoff>
): Promise<Handoff | null> {
  sweep();
  const entry = byToken.get(token);
  if (!entry || principalUnknown(entry)) return null;
  // Deliberately ahead of the liveness check: a handoff that was written stays answerable
  // even once the transaction it belonged to has expired or been abandoned. The brief is on
  // disk either way, and telling a retry "no such thing" would be a lie about durable state.
  if (entry.handoff) {
    if (entry.handoff.text.trim() !== text.trim()) {
      logWarn(`continuation ${entry.token.slice(0, 8)} re-captured a different brief; keeping handoff ${entry.handoffId}`);
    }
    try {
      await ensureHandoffRecorded(
        entry.sessionId,
        entry.handoff.id,
        entry.handoff.text.length,
        'compact and resume',
        entry.token
      );
    } catch (err) {
      // The WAL already committed this handoff. A retry is another chance to repair the
      // session projection, but failure here still cannot make the committed capture false.
      logWarn(
        `continuation ${entry.token.slice(0, 8)} could not repair handoff event ${entry.handoff.id} on retry — ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return entry.handoff;
  }
  if (entry.capture) return settle(entry, entry.capture);
  if (!isOpen(entry)) return null;
  if (entry.state !== 'awaiting-summary') return null;
  entry.capture = (async () => {
    const handoff = await produce(entry);
    const accepted = await withCheckpointLock(token, async () => {
      if (principalUnknown(entry) || !isOpen(entry) || entry.state !== 'awaiting-summary') return false;
      await transitionNow(entry, (current) => ({
        ...current,
        summary: handoff.text,
        handoffId: handoff.id,
        state: 'awaiting-chat',
        error: null
      }));
      entry.handoff = handoff;
      return true;
    });
    if (!accepted) return null;
    // The handoff file was written before the continuation WAL record, but it is deliberately
    // *not* in the session timeline yet. The WAL is the semantic commit for this capture: only
    // after it lands may `lastHandoffId` advertise the brief to unrelated recovery callers.
    // This closes the old inverse ordering where a rejected WAL transition had already made
    // its handoff discoverable and the retry produced a second handoff.
    try {
      await recordHandoff(entry.sessionId, handoff.id, handoff.text.length, 'compact and resume', entry.token);
    } catch (err) {
      // The continuation is already durable and can safely proceed. Recovery has the handoff
      // id in that WAL and repairs this presentation/discovery event idempotently on restart.
      logWarn(
        `continuation ${entry.token.slice(0, 8)} committed handoff ${handoff.id} but could not publish its session event — ${err instanceof Error ? err.message : String(err)}`
      );
    }
    logInfo(`continuation ${entry.token.slice(0, 8)} captured handoff ${handoff.id}`);
    return handoff;
  })();
  return settle(entry, entry.capture);
}

/**
 * Awaits one capture attempt on behalf of every caller waiting on it.
 *
 * Both the caller that started the write and the duplicates that joined it come through
 * here, so a failure is the same answer for all of them: null, meaning "not stored, ask
 * again" — rather than a resolved null for one and a rejected promise for the others, which
 * would surface to a retrying page as a tool error for a step that merely has to be redone.
 */
async function settle(entry: Continuation, capture: Promise<Handoff | null>): Promise<Handoff | null> {
  try {
    return await capture;
  } catch (err) {
    // The handoff file may have been created, but its continuation transition was never
    // published unless the WAL write succeeded. Clearing the single-flight lock therefore
    // makes the semantic step retryable without pretending the continuation advanced.
    if (entry.capture === capture) entry.capture = null;
    logWarn(`continuation ${entry.token.slice(0, 8)} could not store the brief — ${(err as Error).message}`);
    return null;
  }
}

/**
 * Takes this continuation for one replacement chat, and returns the brief to send.
 *
 * One claim, ever. A second claimant — a duplicate command, a second tab redeeming the same
 * marker — is refused, which is the whole of "never allow two replacement chats to claim the
 * same continuation". Re-claiming with the *same* claimant is allowed, because that is a
 * retry of one attempt rather than a second attempt.
 *
 * The state machine only ever moves forwards here. A retry that arrives while the commit is
 * already in flight is answered with the brief — that is all a retrying claimant wants — but
 * must not put the state back to `claimed`, because `committing` is the lock that stops a
 * second {@link commitContinuation} from entering while the first is still awaiting its
 * durable write. Writing the state back was that lock's one escape hatch.
 */
/**
 * Durable claim used by the command redeem route. The brief is not handed to a browser
 * document until the WAL records which claimant owns it.
 */
export async function claimContinuationNow(
  token: string,
  claimant: string,
  commitAllowed?: () => boolean
): Promise<{ summary: string } | null> {
  sweep();
  // A retry by the current claimant is read-only while its commit owns the write.
  const committing = byToken.get(token);
  if (committing && !principalUnknown(committing) &&
      (!committing.slotMigration || (committing.slotMigration.projectReady && await slotMigrationProofsCurrent(committing.slotMigration))) &&
      commitLocks.has(token) && isOpen(committing) && committing.claimedBy === claimant) {
    if (commitAllowed && !commitAllowed()) return null;
    const fresh = await reusedSummaryStillFresh(committing);
    return fresh && (!commitAllowed || commitAllowed()) ? { summary: committing.summary } : null;
  }
  let obsolete = false;
  const claimed = await withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || principalUnknown(entry) || (entry.slotMigration && (!entry.slotMigration.projectReady ||
        !await slotMigrationProofsCurrent(entry.slotMigration))) || !isOpen(entry) || (commitAllowed && !commitAllowed())) return null;
    if (entry.state === 'awaiting-summary') return null;
    if (!await reusedSummaryStillFresh(entry)) { obsolete = true; return null; }
    if (commitAllowed && !commitAllowed()) return null;
    if (entry.claimedBy !== null && entry.claimedBy !== claimant) {
      if (!recoveredPreSendClaims.has(token) || entry.state !== 'claimed' ||
          !['not-attempted', 'attempted-unresolved'].includes(entry.destinationSend.state)) return null;
      await transitionNow(entry, current => ({ ...current, claimedBy: claimant,
        destinationSend: { state: 'not-attempted', conversationId: null, messageId: null } }), commitAllowed);
      recoveredPreSendClaims.delete(token);
      endResumeClaim(token);
    }
    if (entry.claimedBy === claimant) recoveredPreSendClaims.delete(token);
    if (entry.state === 'awaiting-chat') {
      await transitionNow(entry, (current) => ({ ...current, claimedBy: claimant, state: 'claimed' }), commitAllowed);
    } else if (entry.state === 'claimed' && entry.claimedBy === null) {
      await transitionNow(entry, (current) => ({ ...current, claimedBy: claimant }), commitAllowed);
    }
    // After the transition, never before it. A throw here leaves nothing claimed, and arming
    // first would have made every unrelated new chat wait out the window for a claim that
    // does not exist.
    if (entry.state === 'claimed') {
      if (entry.destinationSend.state === 'dispatched-unresolved' || entry.destinationSend.state === 'sent') {
        noteResumeDispatch(entry.token, entry.sessionId);
      } else {
        noteResumeClaim(entry.token);
      }
    }
    // A turn may complete while the durable claim is written. A later page is
    // never allowed to see the obsolete brief, including after app restart.
    if (!await reusedSummaryStillFresh(entry)) { obsolete = true; return null; }
    if (commitAllowed && !commitAllowed()) return null;
    return { summary: entry.summary };
  });
  if (obsolete) await abortContinuationNow(token, 'the source completed more work before saved-summary delivery');
  return claimed;
}

async function publishCommittedProjection(
  entry: Continuation,
  toConversationId: string,
  swarm: 'absent' | 'frozen' | 'recovery'
): Promise<boolean> {
  const interrupted = goalObjectiveSavePending(entry.from);
  let goalReady = true;
  let movedInterrupted = false;
  if (interrupted && (entry.state !== 'committed' || goalObjectiveFor(entry.from))) {
    try {
      movedInterrupted = await moveInterruptedGoalForResumeNow(entry.from, toConversationId);
    } catch {
      logWarn(`continuation ${entry.token.slice(0, 8)} could not safely move an interrupted Goal; retaining its source state for retry`);
      goalReady = false;
    }
  }
  rebindConversation(entry.sessionId, entry.from, toConversationId);
  moveChatWorkspace(entry.from, toConversationId);
  if (!interrupted) {
    moveGoalObjective(entry.from, toConversationId);
    moveGoalSwitch(entry.from, toConversationId);
  } else if (movedInterrupted) retireMovedGoalFence(entry.from);
  // A's final is superseded, never a completed turn in B. B earns its own debt.
  retireGoalDraftsFor(entry.from);
  if (swarm === 'frozen' || swarm === 'absent') {
    if (!commitPrimeTransfer(entry.from, toConversationId)) {
      // The frozen handover cannot expire. A miss here means the run ended outright while
      // the session write was in flight; there is no live prime left in A to split from.
      if (swarm === 'frozen') logWarn(`continuation ${entry.token.slice(0, 8)} committed after its run ended; no prime to move`);
    }
  } else if (swarm === 'recovery') {
    // Normal commitPrimeTransfer intentionally requires the ephemeral frozen transfer. After
    // restart that lock is gone, so only a recovery hook explicitly authorised by the durable
    // continuation WAL may repair the broker's derived A→B prime projection.
    const repaired = recoveryHooks.repairPrimeTransfer?.(entry.from, toConversationId) ?? false;
    if (!repaired && !commitPrimeTransfer(entry.from, toConversationId)) {
      // Every app start replays the committed handoffs it still keeps. A chat that never led
      // sub-agents has no fleet to move, and saying otherwise on each start was only noise.
      if (!recoveryHooks.repairPrimeTransfer) {
        logWarn(`continuation ${entry.token.slice(0, 8)} recovered without a broker prime repair hook`);
      } else if (recoveryHooks.hasPrimeFleet?.(entry.from)) {
        logWarn(`continuation ${entry.token.slice(0, 8)} recovered, but its sub-agent fleet is still led from ${entry.from}`);
      }
    }
  }
  return goalReady;
}

async function rollbackCommitting(
  entry: Continuation,
  error: string
): Promise<boolean> {
  try {
    await transitionNow(entry, (current) => ({
      ...current,
      state: entry.claimedBy ? 'claimed' : 'awaiting-chat',
      to: null,
      error
    }));
    return true;
  } catch (err) {
    logWarn(
      `continuation ${entry.token.slice(0, 8)} could not persist its retry state — ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
}

async function finishCommittedRecord(entry: Continuation, toConversationId: string): Promise<ContinuationCommitResult> {
  const status = acceptedProjections.has(entry) ? 'already-committed' : 'committed';
  acceptedProjections.add(entry);
  try {
    await transitionNow(entry, (current) => ({
      ...current,
      state: 'committed',
      to: toConversationId,
      error: null
    }));
  } catch (err) {
    // The authoritative session already says B and cannot be rolled back. Keeping the WAL in
    // `committing` is intentional: restart/retry can prove B from session meta and finish the
    // idempotent repair. Never report the semantic move as failed after that boundary landed.
    logWarn(
      `continuation ${entry.token.slice(0, 8)} moved its session but could not persist the completion record — ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return { status, conversationId: toConversationId };
}

async function reconcileCommitting(entry: Continuation, toConversationId: string): Promise<ContinuationCommitResult> {
  if (principalUnknown(entry)) return { status: 'rejected', reason: 'principal_unknown' };
  let session;
  try {
    session = await getSession(entry.sessionId);
  } catch (err) {
    return { status: 'retryable', reason: `the local session could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!session) return { status: 'rejected', reason: 'the local session no longer exists' };
  // A previous-version WAL without a slot witness is only compatible with the
  // historical Slot 1, never authority to migrate a Slot 2/3 session.
  const committedHere = session.conversationId === toConversationId;
  if ((session.slot ?? 1) !== (committedHere ? entry.targetSlot ?? entry.sourceSlot ?? 1 : entry.sourceSlot ?? 1))
    return { status: 'rejected', reason: 'source_slot_changed' };

  if (session.conversationId === toConversationId) {
    if (entry.handoffId) {
      try {
        if (!(await ensureCommittedResumeHandoff(entry.sessionId, toConversationId, entry.handoffId))) {
          return { status: 'retryable', reason: 'the committed resume handoff provenance could not be repaired' };
        }
      } catch (err) {
        return {
          status: 'retryable',
          reason: `the committed resume handoff provenance could not be repaired: ${err instanceof Error ? err.message : String(err)}`
        };
      }
    }
    if (!await publishCommittedProjection(entry, toConversationId, 'recovery')) return { status: 'retryable', reason: 'the interrupted Goal could not be safely moved' };
    return finishCommittedRecord(entry, toConversationId);
  }
  if (session.conversationId !== entry.from) {
    const reason = 'the local session is attached to an unexpected chat, so recovery refused to guess';
    try {
      await transitionNow(entry, (current) => ({ ...current, state: 'aborted', error: reason }));
    } catch {
      return { status: 'retryable', reason };
    }
    cancelPrimeTransfer(entry.from);
    return { status: 'rejected', reason };
  }

  if (principalUnknown(entry)) return { status: 'rejected', reason: 'principal_unknown' };

  if (/^[0-9a-f-]{8,64}$/i.test(toConversationId)) {
    let target;
    try {
      target = await findSessionByConversation(toConversationId, { requireUnique: true });
    } catch (err) {
      return { status: 'retryable', reason: `the destination chat ownership could not be checked: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (target && target.id !== entry.sessionId) {
      const reason = RESUME_SHADOW_COLLISION;
      const rolledBack = await rollbackCommitting(entry, reason);
      return rolledBack ? { status: 'rejected', reason } : { status: 'retryable', reason };
    }
  }

  let sourceFence: { events: number; handoffId: string } | undefined;
  if (entry.recreatedFrom || entry.reusedHandoffId) {
    // Both automatic recreation and the CEO's manual reuse carry an old source
    // snapshot. Freeze the exact event watermark BEFORE the asynchronous
    // freshness checks; the session writer compares it atomically with rebind.
    const sourceBefore = await getSession(entry.sessionId).catch(() => null);
    const prior = entry.recreatedFrom ? byToken.get(entry.recreatedFrom) : null;
    const reusedFresh = entry.reusedHandoffId ? await reusedSummaryStillFresh(entry) : true;
    const recreatedQuiet = entry.recreatedFrom
      ? !!prior?.handoffId && !!entry.handoffId &&
        await recreationSourceQuiet(entry.sessionId, entry.from, prior.handoffId, false, entry.handoffId)
      : true;
    if (!sourceBefore || sourceBefore.conversationId !== entry.from || !entry.handoffId ||
        !reusedFresh || !recreatedQuiet) {
      const reason = 'source chat became active or changed since its saved briefing; refusing replacement commit';
      const rolledBack = await rollbackCommitting(entry, reason);
      return rolledBack ? { status: 'rejected', reason } : { status: 'retryable', reason };
    }
    sourceFence = { events: sourceBefore.events, handoffId: entry.handoffId };
  }

  const swarm = freezePrimeTransfer(entry.from);
  if (swarm === 'unavailable') {
    const reason = 'no swarm handover is open for this chat, so the session stayed in the current chat';
    const rolledBack = await rollbackCommitting(entry, reason);
    if (rolledBack) {
      logWarn(`continuation ${entry.token.slice(0, 8)} refused: no usable prime handover from ${entry.from}`);
      return { status: 'rejected', reason };
    }
    return { status: 'retryable', reason };
  }

  // Re-check after ownership awaits and before the irreversible session rebind.
  if (principalUnknown(entry)) {
    if (swarm === 'frozen') thawPrimeTransfer(entry.from);
    return { status: 'rejected', reason: 'principal_unknown' };
  }

  let moved = false;
  try {
    moved = await rebindSession(entry.sessionId, entry.from, toConversationId,
      entry.handoffId ?? undefined, sourceFence, entry.sourceSlot ?? 1, entry.targetSlot ?? entry.sourceSlot ?? 1);
  } catch (err) {
    logWarn(`continuation ${entry.token.slice(0, 8)} rebind threw: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!moved) {
    let after = null;
    try {
      after = await getSession(entry.sessionId);
    } catch {
      // The result stays retryable below; the frozen handover is released first.
    }
    if (after?.conversationId === toConversationId) {
      if (entry.handoffId) {
        try {
          if (!(await ensureCommittedResumeHandoff(entry.sessionId, toConversationId, entry.handoffId))) {
            return { status: 'retryable', reason: 'the committed resume handoff provenance could not be repaired' };
          }
        } catch (err) {
          return {
            status: 'retryable',
            reason: `the committed resume handoff provenance could not be repaired: ${err instanceof Error ? err.message : String(err)}`
          };
        }
      }
      if (!await publishCommittedProjection(entry, toConversationId, swarm === 'frozen' ? 'frozen' : 'absent')) return { status: 'retryable', reason: 'the interrupted Goal could not be safely moved' };
      return finishCommittedRecord(entry, toConversationId);
    }
    if (swarm === 'frozen') thawPrimeTransfer(entry.from);
    if (after && after.conversationId !== entry.from) {
      const reason = 'the local session changed ownership while the continuation was committing';
      try {
        await transitionNow(entry, (current) => ({ ...current, state: 'aborted', error: reason }));
      } catch {
        return { status: 'retryable', reason };
      }
      cancelPrimeTransfer(entry.from);
      return { status: 'rejected', reason };
    }
    const reason = 'the local session could not be moved to the new chat';
    await rollbackCommitting(entry, reason);
    logWarn(`continuation ${entry.token.slice(0, 8)} could not rebind session ${entry.sessionId}`);
    return { status: 'retryable', reason };
  }

  // --- publish after the authoritative durable attachment says B. Interrupted Goal text
  // additionally needs a durable target Off fence; a failed write leaves the WAL retryable.
  if (!await publishCommittedProjection(entry, toConversationId, swarm === 'frozen' ? 'frozen' : 'absent')) return { status: 'retryable', reason: 'the interrupted Goal could not be safely moved' };
  const result = await finishCommittedRecord(entry, toConversationId);
  logInfo(
    `continuation ${entry.token.slice(0, 8)} committed: session ${entry.sessionId} is now chat ${toConversationId}`
  );
  return result;
}

/**
 * Moves the session to chat B, with a result that distinguishes retryable local failures from
 * terminal safety refusals and idempotent success. The boolean wrapper below remains for older
 * callers/tests; bridge transport uses this richer result to decide whether a command survives.
 */
async function commitContinuationUnlocked(
  entry: Continuation,
  toConversationId: string
): Promise<ContinuationCommitResult> {
  if (principalUnknown(entry)) {
    return { status: 'rejected', reason: 'principal_unknown' };
  }
  if (!toConversationId || toConversationId === entry.from) {
    return { status: 'rejected', reason: 'the replacement chat is not a distinct conversation' };
  }
  if (entry.state === 'committed') {
    if (entry.to && entry.to !== toConversationId) {
      return { status: 'rejected', reason: 'the continuation already committed to a different chat' };
    }
    const committedTo = entry.to ?? toConversationId;
    if (entry.handoffId) {
      try {
        if (!(await ensureCommittedResumeHandoff(entry.sessionId, committedTo, entry.handoffId))) {
          return { status: 'retryable', reason: 'the committed resume handoff provenance could not be repaired' };
        }
      } catch (err) {
        return {
          status: 'retryable',
          reason: `the committed resume handoff provenance could not be repaired: ${err instanceof Error ? err.message : String(err)}`
        };
      }
    }
    return { status: 'already-committed', conversationId: committedTo };
  }
  if (entry.state === 'committing') {
    if (entry.to !== toConversationId) {
      return { status: 'rejected', reason: 'another replacement chat already owns the commit' };
    }
    return reconcileCommitting(entry, toConversationId);
  }
  const lateExactDecisionProof = entry.state === 'needs-decision' && entry.destinationSend.state === 'sent' &&
    entry.destinationSend.conversationId === toConversationId && !!entry.destinationSend.messageId;
  if ((!isOpen(entry) || (entry.state !== 'awaiting-chat' && entry.state !== 'claimed')) && !lateExactDecisionProof) {
    return { status: 'rejected', reason: 'the continuation is not ready to commit' };
  }

  try {
    await transitionNow(entry, (current) => ({
      ...current,
      state: 'committing',
      to: toConversationId,
      error: null
    }));
  } catch (err) {
    return {
      status: 'retryable',
      reason: `the continuation intent could not be persisted: ${err instanceof Error ? err.message : String(err)}`
    };
  }
  return reconcileCommitting(entry, toConversationId);
}

export async function commitContinuationResult(
  token: string,
  toConversationId: string
): Promise<ContinuationCommitResult> {
  sweep();
  const entry = byToken.get(token);
  if (!entry) return { status: 'rejected', reason: 'the continuation no longer exists' };
  const locked = commitLocks.get(token);
  if (locked) {
    if (locked.to !== toConversationId) {
      return { status: 'rejected', reason: 'another replacement chat already owns the commit' };
    }
    return locked.promise;
  }

  // Ephemeral single-flight lock, separate from the durable record. Staged WAL persistence
  // deliberately does not publish `committing` before its write succeeds, so this lock is what
  // closes the tiny concurrent-ACK window without reintroducing mutation-before-await.
  const work = withCheckpointLock<ContinuationCommitResult>(token, async (): Promise<ContinuationCommitResult> => {
    if (principalUnknown(entry)) return { status: 'rejected', reason: 'principal_unknown' };
    if (entry.slotMigration && (!entry.slotMigration.projectReady || !await slotMigrationProofsCurrent(entry.slotMigration)))
      return { status: 'rejected', reason: 'slot_migration_proof_changed' };
    const fence = continuationAdmissionFence;
    if (!fence) return commitContinuationUnlocked(entry, toConversationId);
    // The durable admission belongs to the entire transition (including awaits), not
    // to a short-lived HTTP ACK. A retryable outcome may have crossed a rebind WAL
    // boundary, so only the owning ledger may later reconcile an ambiguous lease.
    const lease = await fence.acquire({ sessionId: entry.sessionId, sourceConversationId: entry.from,
      attemptId: token, kind: 'transition', purpose: 'continuation-rebind' });
    let outcome: 'committed' | 'aborted' | 'ambiguous' = 'aborted';
    try {
      await fence.assertCurrent(lease);
      if (principalUnknown(entry)) return { status: 'rejected', reason: 'principal_unknown' };
      outcome = 'ambiguous';
      const result = await commitContinuationUnlocked(entry, toConversationId);
      await fence.assertCurrent(lease);
      outcome = result.status === 'committed' || result.status === 'already-committed'
        ? 'committed' : result.status === 'rejected' ? 'aborted' : 'ambiguous';
      return result;
    } finally {
      await fence.release(lease, outcome);
    }
  });
  commitLocks.set(token, { to: toConversationId, promise: work });
  try {
    return await work;
  } catch (error) {
    // A denied, stale or ambiguous admission is never proof that a destination
    // committed. Keep the original WAL as the owner of recovery; never infer
    // success from a failed lease release or reattempt an uncertain Send.
    logWarn(`continuation ${token.slice(0, 8)} admission refused: ${error instanceof Error ? error.name : 'unknown'}`);
    return { status: 'retryable', reason: 'session admission is not settled; continuation remains pending' };
  } finally {
    if (commitLocks.get(token)?.promise === work) commitLocks.delete(token);
  }
}

/**
 * Recover a lost /compact destination checkpoint from the extension's independent
 * durable /events journal. The journal can outlive the content script, its HTTP response,
 * or a browser reload. A token alone is not proof: require the *entire* recorded prompt
 * to match the stored handoff, a claimed and dispatched send, and a stable message id.
 *
 * This is another witness for the SAME continuation transaction, not an alternative
 * session-reassignment API. The regular commit still checks the source attachment and
 * refuses a destination owned by another session; an ambiguous journal row does nothing.
 */
export async function recoverContinuationFromRecordedBootstrap(
  toConversationId: string,
  messageId: string,
  recorded: string,
  canAliasRoot = false
): Promise<(ContinuationCommitResult & { canonicalMessageId?: string }) | null> {
  if (!toConversationId || !messageId || messageId.length > 200 || !recorded) return null;
  const marker = continuationMarkerOf(recorded);
  if (marker?.kind !== 'RESUME') return null;
  sweep();
  const entry = byToken.get(marker.token);
  if (!entry || principalUnknown(entry) || !entry.handoffId || !entry.claimedBy || toConversationId === entry.from ||
      !resumeBootstrapMatches(recorded, entry.summary)) return null;
  if (entry.state !== 'claimed' && entry.state !== 'needs-decision' && entry.state !== 'committing' && entry.state !== 'committed') return null;
  if (entry.destinationSend.state !== 'dispatched-unresolved' && entry.destinationSend.state !== 'sent') return null;
  // Never stamp a different destination onto a commit that is already in flight or
  // complete. The authoritative commit may have selected B before this journal for C
  // arrived, and writing C's message receipt first would poison later recovery.
  if ((entry.state === 'committing' || entry.state === 'committed') &&
      entry.to !== toConversationId) {
    return { status: 'rejected', reason: 'another replacement chat already owns the continuation' };
  }
  const checkpoint = entry.destinationSend;
  if ((entry.state === 'committing' || entry.state === 'committed') && checkpoint.state === 'sent' &&
      checkpoint.conversationId === toConversationId && checkpoint.messageId && checkpoint.messageId !== messageId) {
    // Text alone cannot distinguish the opening row from a new send with identical text.
    if (!canAliasRoot) {
      logInfo('continuation: journal kept a separate message ID — no unversioned root bootstrap evidence');
      return null;
    }
    // Reconcile a commit whose session moved before its completion record was saved. Only
    // confirmed attachment allows this replay to use the original checkpoint identity.
    const outcome = await commitContinuationResult(marker.token, toConversationId);
    const confirmed = outcome.status === 'committed'
      ? await commitContinuationResult(marker.token, toConversationId)
      : outcome;
    if (confirmed.status === 'committed')
      return { status: 'retryable', reason: 'the recorded resume message is waiting for its destination confirmation' };
    if (confirmed.status !== 'already-committed') return confirmed;
    return { ...outcome, canonicalMessageId: checkpoint.messageId };
  }
  if (!await bindContinuationDestinationMessageNow(marker.token, toConversationId, messageId, true)) {
    return { status: 'rejected', reason: 'the recorded resume message conflicts with the destination checkpoint' };
  }
  return commitContinuationResult(marker.token, toConversationId);
}

export async function commitContinuation(token: string, toConversationId: string): Promise<boolean> {
  const result = await commitContinuationResult(token, toConversationId);
  return result.status === 'committed' || result.status === 'already-committed';
}

/**
 * Gives up, leaving the session attached to chat A.
 *
 * Refuses once the durable phase has started. `committing` is the commit's lock, and an
 * abort that could clear it would cancel the frozen prime handover under a write that is
 * still going to land — the session would move on disk while the swarm stayed behind. The
 * commit either succeeds, or restores a claimable state itself and can be aborted then.
 */
export function abortContinuation(token: string, reason: string): boolean {
  const entry = byToken.get(token);
  if (!entry || entry.state === 'committing' || commitLocks.has(token) || checkpointLocks.has(token)) return false;
  if (entry.state === 'committed' || entry.state === 'aborted') return false;
  entry.state = 'aborted';
  entry.error = reason;
  endResumeClaim(entry.token);
  cancelPrimeTransfer(entry.from);
  changed();
  logWarn(`continuation ${entry.token.slice(0, 8)} abandoned — ${reason}`);
  noteAbandoned(entry, reason);
  return true;
}

/**
 * Puts the reason a Compact & Resume died into the session it was compacting, so the
 * timeline's one row for it can say what went wrong instead of only that nothing came.
 * The log line above is operational and RAM-only; this is the durable, user-facing record.
 */
function noteAbandoned(entry: Continuation, reason: string): void {
  void recordNote(entry.sessionId, `Compact & Resume abandoned — ${reason}`, entry.token);
}

/** Durable abort for user-visible cancellation paths. */
type ExpectedPreSendAbort = {
    sessionId: string;
    from: string;
    historySeq?: number;
    validate?: (summary: Readonly<SessionSummary>) => boolean;
    /** The unattended saved-summary path may retire only its exact source request proven undelivered. */
    allowProvenUndeliveredAutomaticSource?: boolean;
    /** A confirmed hourly reload with no brief may retire an unresolved automatic source dispatch; ACK still races under this lock. */
    allowConfirmedMissingBriefAutomaticSource?: boolean;
};
export type ExpectedDestinationAbort = {
    sessionId: string;
    from: string;
    states: readonly ContinuationSendState[];
    validate?: (current: Readonly<ContinuationRecord>) => boolean | Promise<boolean>;
};
export async function abortContinuationNow(
  token: string,
  reason: string,
  expectedPreSendOrDestinationStates?: ExpectedPreSendAbort | ExpectedDestinationAbort | readonly ContinuationSendState[]
): Promise<boolean> {
  const destinationStates = Array.isArray(expectedPreSendOrDestinationStates)
    ? expectedPreSendOrDestinationStates as readonly ContinuationSendState[] : undefined;
  const expectedObject = !destinationStates ? expectedPreSendOrDestinationStates as ExpectedPreSendAbort | ExpectedDestinationAbort | undefined : undefined;
  const expectedDestination = expectedObject && 'states' in expectedObject ? expectedObject : undefined;
  const expectedPreSend = expectedObject && !expectedDestination ? expectedObject as ExpectedPreSendAbort : undefined;
  return withCheckpointLock(token, async () => {
    const entry = byToken.get(token);
    if (!entry || entry.state === 'committing') return false;
    if (entry.state === 'committed' || entry.state === 'aborted') return false;
    if (expectedDestination && (entry.sessionId !== expectedDestination.sessionId || entry.from !== expectedDestination.from ||
        !expectedDestination.states.includes(entry.destinationSend.state) ||
        (expectedDestination.validate && !await expectedDestination.validate(durableRecord(entry))))) return false;
    // A user-visible saved-summary override may retire only an unsent source ticket.
    // The unattended recovery path may additionally retire an exact automatic ticket after
    // the reloaded page proves that ChatGPT never accepted the source prompt.
    const unsentSource = entry.state === 'awaiting-summary' && entry.handoffId === null &&
      entry.sourceSend.state === 'not-attempted';
    const provenUndeliveredAutomaticSource = expectedPreSend?.allowProvenUndeliveredAutomaticSource === true &&
      entry.automatic && entry.state === 'awaiting-summary' && entry.handoffId === null &&
      entry.sourceSend.state === 'dispatched-unresolved' && Number.isFinite(entry.sourceSend.undeliveredAt);
    const confirmedMissingBriefAutomaticSource = expectedPreSend?.allowConfirmedMissingBriefAutomaticSource === true &&
      entry.automatic && entry.state === 'awaiting-summary' && entry.handoffId === null &&
      entry.sourceSend.state === 'dispatched-unresolved' && typeof entry.sourceSend.before !== 'string';
    if (expectedPreSend && (entry.sessionId !== expectedPreSend.sessionId ||
        entry.from !== expectedPreSend.from || (!unsentSource && !provenUndeliveredAutomaticSource && !confirmedMissingBriefAutomaticSource) ||
        !isOpen(entry) || [...byToken.values()].some(other =>
          other.token !== token && other.sessionId === entry.sessionId && isOpen(other)))) return false;
    if (expectedPreSend?.historySeq !== undefined && expectedPreSend.validate) {
      const validate = expectedPreSend.validate;
      // Serialize this saved-summary cancellation against session event writes. The caller
      // captured historySeq before its asynchronous reads; newer source work keeps the
      // original ticket. Once this fence is held, a later event is ordered after cancellation.
      return withSessionMutationFence(entry.sessionId, async (summary, historySeq) => {
        if (historySeq !== expectedPreSend.historySeq || summary.conversationId !== entry.from ||
            !validate(summary)) return false;
        // Explicitly taking over from a saved summary replaces this ticket; it is not a
        // failed automatic attempt and must not record an automatic-compaction refusal.
        await transitionNow(entry, (current) => ({ ...current, state: 'aborted', error: reason }));
        cancelPrimeTransfer(entry.from);
        logWarn(`continuation ${entry.token.slice(0, 8)} durably abandoned — ${reason}`);
        noteAbandoned(entry, reason);
        return true;
      });
    }
    // Read under the lock: a caller that decided from an earlier copy of the ticket must not end one whose new chat has
    // reported its message meanwhile (#2336).
    if (destinationStates && !destinationStates.includes(entry.destinationSend.state)) return false;
    if (entry.automatic) {
      const source = await getSession(entry.sessionId);
      // The dispatched handoff may already be a new turn. Refuse that current
      // source turn before retiring the ticket; later authored work can rearm it.
      if (source?.conversationId === entry.from) {
        await refuseAutomaticCompactionNow(entry.sessionId, entry.from, source.activeTurnId ?? entry.sourceTurnId);
      }
    }
    await transitionNow(entry, (current) => ({ ...current, state: 'aborted', error: reason }));
    cancelPrimeTransfer(entry.from);
    logWarn(`continuation ${entry.token.slice(0, 8)} durably abandoned — ${reason}`);
    noteAbandoned(entry, reason);
    return true;
  });
}

const SEND_STATES = new Set<ContinuationSendState>([
  'not-attempted',
  'attempted-unresolved',
  'dispatched-unresolved',
  'sent'
]);


/**
 * Restores open continuation transactions after the agent/session projections are loaded.
 *
 * A persisted `committing` record is resolved from the authoritative session meta: if it
 * already names chat B, the durable commit landed and publication is completed; if it still
 * names A, the move did not land and the transaction becomes claimable again. Any third
 * identity is quarantined as aborted rather than guessed across chats.
 */
export async function restoreContinuations(snapshot: ContinuationSnapshot | null): Promise<void> {
  byToken.clear();
  recoveredPreSendClaims.clear();
  if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.entries)) return;
  const now = Date.now();
  const validStates = new Set<ContinuationState>([
    'awaiting-summary',
    'awaiting-chat',
    'claimed',
    'committing',
    'needs-decision',
    'committed',
    'aborted'
  ]);
  for (const raw of snapshot.entries.slice(0, 32)) {
    if (!raw) continue;
    // The retention window scales with the same per-ticket deadline the live sweep uses:
    // a Pro brief still inside its longer writing clock must survive a restart within it
    // rather than vanish silently at twice the ordinary TTL.
    const retentionMs = manualWaitingTtlMs(raw.state, requestedModel(raw.requestedModel)) * 2;
    const lastTouchedAt = Number.isFinite(raw.touchedAt) && raw.touchedAt! <= now ? raw.touchedAt! : raw.openedAt;
    if (
      !/^[A-Za-z0-9_-]{16,64}$/.test(raw.token) ||
      !/^[0-9a-z-]{8,64}$/i.test(raw.sessionId) ||
      typeof raw.from !== 'string' ||
      raw.from.length === 0 || raw.from.length > 256 ||
      !validStates.has(raw.state) ||
      !Number.isFinite(raw.openedAt) ||
      ((raw.state === 'committed' || raw.state === 'aborted') && now - lastTouchedAt >= retentionMs) ||
      (raw.state !== 'committing' && raw.automatic !== true && now - lastTouchedAt >= retentionMs)
    ) {
      continue;
    }
    const entry: Continuation = {
      requestedModel: requestedModel(raw.requestedModel),
      sourceTurnId: typeof raw.sourceTurnId === 'string' ? raw.sourceTurnId : null,
      token: raw.token,
      sessionId: raw.sessionId,
      from: raw.from,
      migrationCorrelation: isAccountMigrationCorrelation(raw.migrationCorrelation) &&
        raw.migrationCorrelation.owner === raw.sessionId && raw.migrationCorrelation.origin === raw.from
        ? { ...raw.migrationCorrelation }
        : null,
      principalHold: raw.principalHold === true ||
        (raw.migrationCorrelation != null && (!isAccountMigrationCorrelation(raw.migrationCorrelation) ||
          raw.migrationCorrelation.owner !== raw.sessionId || raw.migrationCorrelation.origin !== raw.from)) ||
        (raw.slotMigration != null && !validSlotMigration(raw.slotMigration)) ||
        (raw.targetSlot !== undefined && raw.targetSlot !== null && raw.targetSlot !== 1 && raw.targetSlot !== 2 && raw.targetSlot !== 3) ||
        (raw.sourceSlot !== undefined && raw.sourceSlot !== null && raw.sourceSlot !== 1 && raw.sourceSlot !== 2 && raw.sourceSlot !== 3) ||
        (raw.targetSlot !== undefined && raw.sourceSlot !== undefined && raw.targetSlot !== raw.sourceSlot &&
          !validSlotMigration(raw.slotMigration)) ||
        // Before migrationCorrelation existed, the app supplied a source brief without
        // any authored ChatGPT message. An awaiting-summary app-sent source is ambiguous,
        // never authorization to promote it into a normal source prompt after ledger loss.
        (raw.state === 'awaiting-summary' && raw.sourceSend?.state === 'sent' && !raw.sourceSend.messageId) ||
        (typeof raw.summary === 'string' && /^ACCOUNT MIGRATION BRIEF\b/i.test(raw.summary.trim())),
      to: typeof raw.to === 'string' && raw.to ? raw.to : null,
      openedAt: raw.openedAt,
      project: normalizeProjectId(raw.project),
      sourceSlot: raw.sourceSlot === 1 || raw.sourceSlot === 2 || raw.sourceSlot === 3 ? raw.sourceSlot : null,
      targetSlot: raw.targetSlot === 1 || raw.targetSlot === 2 || raw.targetSlot === 3 ? raw.targetSlot :
        (raw.sourceSlot === 1 || raw.sourceSlot === 2 || raw.sourceSlot === 3 ? raw.sourceSlot : null),
      slotMigration: validSlotMigration(raw.slotMigration) ? structuredClone(raw.slotMigration) : null,
      focus: normalizeCompactionFocus(raw.focus),
      // Older snapshots have no touch stamp; the open time is the honest floor for them.
      sourceProgress: Number.isSafeInteger(raw.sourceProgress) && raw.sourceProgress! >= 0 && raw.sourceProgress! <= 4_000_000 ? raw.sourceProgress! : 0,
      touchedAt: Number.isFinite(raw.touchedAt) && raw.touchedAt! >= raw.openedAt && raw.touchedAt! <= now ? Number(raw.touchedAt) : raw.openedAt,
      automatic: raw.automatic === true,
      briefRetries: Number.isSafeInteger(raw.briefRetries) && raw.briefRetries! >= 0 && raw.briefRetries! <= 8 ? raw.briefRetries! : 0,
      openingFailures: Number.isSafeInteger(raw.openingFailures) && raw.openingFailures! >= 0 && raw.openingFailures! <= 50 ? raw.openingFailures! : 0,
      ambiguousRecoveryPickups: Number.isSafeInteger(raw.ambiguousRecoveryPickups) && raw.ambiguousRecoveryPickups! >= 0 && raw.ambiguousRecoveryPickups! <= 3 ? raw.ambiguousRecoveryPickups! : 0,
      openingRetryAt: Number.isFinite(raw.openingRetryAt) && raw.openingRetryAt! > 0 ? raw.openingRetryAt! : null,
      openingRetryLimit: raw.automatic === true ? 3 : raw.openingRetryLimit === 3 ? 3 : 2,
      openingFailureCommandId: typeof raw.openingFailureCommandId === 'string' &&
        /^[a-f0-9]{16}$/.test(raw.openingFailureCommandId) ? raw.openingFailureCommandId : null,
      openingFallbackModel: raw.openingFallbackModel === true,
      recreatedFrom: typeof raw.recreatedFrom === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(raw.recreatedFrom) ? raw.recreatedFrom : null,
      reusedHandoffId: typeof raw.reusedHandoffId === 'string' && raw.reusedHandoffId.length <= 256 ? raw.reusedHandoffId : null,
      askedAt: null,
      state: raw.state,
      summary: typeof raw.summary === 'string' ? raw.summary.slice(0, 512 * 1024) : '',
      handoffId: typeof raw.handoffId === 'string' ? raw.handoffId : null,
      capture: null,
      handoff: null,
      claimedBy: typeof raw.claimedBy === 'string' ? raw.claimedBy : null,
      sourceSend:
        raw.sourceSend && SEND_STATES.has(raw.sourceSend.state as ContinuationSendState)
          ? {
              state: raw.sourceSend.state as ContinuationSendState,
              messageId:
                typeof raw.sourceSend.messageId === 'string' ? raw.sourceSend.messageId.slice(0, 200) : null,
              ...(typeof raw.sourceSend.before === 'string' && Number.isFinite(raw.sourceSend.dispatchedAt)
                ? { before: raw.sourceSend.before.slice(0, 200), dispatchedAt: Number(raw.sourceSend.dispatchedAt),
                    ...(Number.isFinite(raw.sourceSend.undeliveredAt) && Number(raw.sourceSend.undeliveredAt) > Number(raw.sourceSend.dispatchedAt)
                      ? { undeliveredAt: Number(raw.sourceSend.undeliveredAt) } : {}) } : {})
            }
          : {
              // The retired `armed` flag was raised around the click, not before it, so it
              // cannot promise the prompt was never dispatched. It migrates to the ambiguous
              // state, which is exactly what it always meant.
              state: raw.armed === true ? 'dispatched-unresolved' : 'not-attempted',
              messageId: null
            },
      destinationSend:
        raw.destinationSend && SEND_STATES.has(raw.destinationSend.state as ContinuationSendState)
          ? {
              state: raw.destinationSend.state as ContinuationSendState,
              conversationId:
                typeof raw.destinationSend.conversationId === 'string'
                  ? raw.destinationSend.conversationId.slice(0, 256)
                  : null,
              messageId:
                typeof raw.destinationSend.messageId === 'string'
                  ? raw.destinationSend.messageId.slice(0, 200)
                  : null
            }
          : { state: 'not-attempted', conversationId: null, messageId: null },
      error: typeof raw.error === 'string' ? raw.error : null
    };
    if (handoffAsked(entry)) {
      // A record from before the automatic deadline existed starts its clock at this
      // restart: this process has watched the handover for exactly no time.
      entry.askedAt = typeof raw.askedAt === 'number' && Number.isFinite(raw.askedAt) ? raw.askedAt : now;
    }
    const waitingExpired = entry.state !== 'needs-decision' && entry.state !== 'committed' && entry.state !== 'aborted' && expired(entry, now);
    let handoffProvenanceConflict = false;
    if (entry.handoffId) {
      try {
        entry.handoff = await readHandoff(entry.sessionId, entry.handoffId);
        if (entry.handoff && (entry.handoff.notes?.some(note => /account migration brief|account migration/i.test(note)) ||
            /^ACCOUNT MIGRATION BRIEF\b/i.test(entry.handoff.text.trim()))) {
          // The handoff file is independent of both migration and continuation WALs.
          // If the migration ledger/correlation was lost, this surviving forensic
          // marker must still quarantine the original transaction across restarts.
          entry.principalHold = true;
        }
        if (entry.handoff && !handoffMatchesContinuation(entry.handoff, entry.token, entry.from, entry.sourceTurnId)) {
          handoffProvenanceConflict = true;
          logWarn(
            `continuation ${entry.token.slice(0, 8)} refused handoff ${entry.handoff.id}: stored provenance belongs to another transaction`
          );
          entry.handoff = null;
        }
      } catch (err) {
        logWarn(`continuation ${entry.token.slice(0, 8)} handoff recovery failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (entry.handoff && entry.state !== 'awaiting-summary') {
      try {
        await ensureHandoffRecorded(
          entry.sessionId,
          entry.handoff.id,
          entry.handoff.text.length,
          'compact and resume',
          entry.token
        );
      } catch (err) {
        // A missing timeline event is recoverable presentation metadata. The continuation WAL
        // and handoff file still agree, so never abort an otherwise safe transaction for this;
        // the next app start gets another idempotent repair attempt.
        logWarn(
          `continuation ${entry.token.slice(0, 8)} could not repair handoff event ${entry.handoff.id} — ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    if (principalUnknown(entry)) {
      // Keep every ambiguous checkpoint and correlation intact for the audit, but do
      // not thaw a prime, re-arm delivery or invent a retry after restart.
      entry.error = 'principal_unknown';
    } else if (entry.state === 'committing' || entry.state === 'committed') {
      let session = null;
      try {
        session = await getSession(entry.sessionId);
      } catch (err) {
        logWarn(`continuation ${entry.token.slice(0, 8)} session recovery failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      // An expired manual wait can be forgotten only after checking the durable
      // attachment. A committing row already attached to B still owes projection
      // repair, regardless of how long the disk was unavailable.
      if (entry.state === 'committing' && !entry.automatic && now - lastTouchedAt >= retentionMs &&
          session && (!entry.to || session.conversationId !== entry.to)) continue;
      if (session && entry.to && session.conversationId === entry.to) {
        if (entry.handoffId && !handoffProvenanceConflict) {
          try {
            await ensureCommittedResumeHandoff(entry.sessionId, entry.to, entry.handoffId);
          } catch (err) {
            // The continuation/session already prove the move. Keep the durable WAL record so
            // the next startup retries this metadata-only repair rather than inventing a rollback.
            logWarn(
              `continuation ${entry.token.slice(0, 8)} could not repair committed resume provenance — ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }
        if (await publishCommittedProjection(entry, entry.to, 'recovery')) {
          // A newly repaired commit has just completed. Its duplicate-ACK
          // retention starts now, not at the stale pre-repair WAL timestamp.
          if (entry.state === 'committing') entry.touchedAt = now;
          entry.state = 'committed';
          entry.error = null;
          logInfo(`continuation ${entry.token.slice(0, 8)} recovered after durable commit`);
        } else {
          entry.state = 'committing';
          entry.error = 'The interrupted Goal could not be safely moved; retry the continuation.';
        }
      } else if (entry.state === 'committing' && session && session.conversationId === entry.from) {
        if (!entry.handoff) {
          entry.state = 'aborted';
          entry.to = null;
          entry.error = handoffProvenanceConflict
            ? 'The saved handoff belongs to a different continuation.'
            : 'The saved handoff could not be recovered.';
          cancelPrimeTransfer(entry.from);
        } else if (waitingExpired) {
          // The WAL proves the durable session move never landed. Restart must not turn an
          // already-expired ten-minute transaction into a fresh one merely because its
          // ephemeral transfer lock disappeared with the process.
          entry.state = 'aborted';
          entry.to = null;
          entry.error = 'Recovery found the continuation had already expired before the durable session move.';
          cancelPrimeTransfer(entry.from);
        } else {
          thawPrimeTransfer(entry.from);
          entry.state = entry.claimedBy ? 'claimed' : 'awaiting-chat';
          entry.to = null;
          entry.error = 'Recovered before the durable session move; the continuation can be retried.';
          beginPrimeTransfer(entry.from);
        }
      } else if (entry.state === 'committed') {
        // The commit landed durably before this restart; the session has since moved on
        // again (a later handover out of chat B), which does not make the first move less
        // real. Keep the record so the source chat stays superseded instead of aborting a
        // finished transaction and cancelling a transfer that had already committed.
        logInfo(`continuation ${entry.token.slice(0, 8)} stays committed although its session moved on again`);
      } else {
        entry.state = 'aborted';
        entry.error = 'Recovery found an unexpected session attachment and refused to guess a chat.';
        cancelPrimeTransfer(entry.from);
      }
    } else if (entry.state !== 'aborted' && entry.state !== 'needs-decision') {
      if (waitingExpired) {
        // Terminal records are retained up to 2× TTL so duplicate/replayed acknowledgements can
        // still be answered consistently, but a nonterminal wait gets only the actual 10-minute
        // lifetime. In particular, never mint a fresh prime-transfer lease on restart.
        entry.state = 'aborted';
        entry.error = 'Recovery found the continuation had already expired.';
        cancelPrimeTransfer(entry.from);
      // A stored brief is required for every post-capture state. Missing/corrupt durable
      // handoff data is not an empty valid brief and must not be typed into a new chat.
      } else if (entry.state !== 'awaiting-summary' && !entry.handoff) {
        entry.state = 'aborted';
        entry.error = handoffProvenanceConflict
          ? 'The saved handoff belongs to a different continuation.'
          : 'The saved handoff could not be recovered.';
        cancelPrimeTransfer(entry.from);
      } else {
        beginPrimeTransfer(entry.from);
      }
    }
    // A continuation recovered still holding its claim is a move that has not landed yet, and
    // the replacement chat may be sitting in a tab about to report in. Nothing re-arms the
    // gate on its own — the claim that armed it happened in a process that is gone — so the
    // collision it exists to prevent would be wide open for exactly the restart that is most
    // likely to hit it. Re-armed from now rather than from the original claim, because what
    // matters is how long from *here* that chat still has to appear.
    if (entry.state === 'claimed' && !principalUnknown(entry)) {
      if (entry.destinationSend.state === 'dispatched-unresolved' || entry.destinationSend.state === 'sent') {
        noteResumeDispatch(entry.token, entry.sessionId);
      } else {
        if (entry.claimedBy) recoveredPreSendClaims.add(entry.token);
        noteResumeClaim(entry.token);
      }
    }
    byToken.set(entry.token, entry);
  }
  try {
    await changedNow();
  } catch (err) {
    // Broken recovery state must not prevent the whole app from opening. New commits still
    // require an immediate durable write and therefore continue to fail closed.
    logWarn(`continuation recovery could not persist its repaired snapshot: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Test seam. */
export function resetContinuationsForTests(): void {
  byToken.clear();
  recoveredPreSendClaims.clear();
  openingBySession.clear();
  commitLocks.clear();
  uncertainDecisionLocks.clear();
  checkpointLocks.clear();
  recoveryHooks = {};
  continuationAdmissionFence = null;
  currentSlotMigrationProof = null;
  // The gate is part of this module's state even though it lives next door, and a claim
  // outlives a cleared transaction by RESUME_CLAIM_WINDOW_MS. Left behind, it makes the
  // *next* test's unrelated new chat wait for a replacement that will never come.
  resetResumeGate();
  changed();
}
