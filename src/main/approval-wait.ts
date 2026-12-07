/**
 * Chats whose ChatGPT page shows ChatGPT's own tool approval card.
 *
 * Found by the VM stress test on 2026-10-06: a Loop ran ten clean turns, then ChatGPT asked
 * "Allow ChatGPT to use Chat Marks Core?" before an `echo` and flagged it as suspicious.
 * Only a person can answer that card. No call reached the app, silence recovery found nothing it
 * could repair, and the chat stood still with nobody told.
 *
 * The page reports the card on every activity poll. While it stands, this module says so once
 * in the chat's timeline, sends one desktop notice after a short grace (a person already looking
 * at the card answers it first), and holds recovery: a reload or a Continue cannot answer the
 * card and could lose it. The app never answers the card itself; that consent is the user's.
 *
 * Since 2.1.38 the person can answer it in the app (the maintainer's request, 2026-10-14): the page
 * reports the card's words, an id for that exact card and whether ChatGPT lets Allow once be pressed.
 * A click in the app files one answer for that card id, which the same page's next poll carries
 * back; the page presses the button only if the card it shows is still that card. A replaced card,
 * a second click or an answer nobody took within `APPROVAL_ANSWER_MS` sends nothing.
 *
 * Chat Marks (2026-10-29): the one other filer of that same answer is marks-coo, only for chats the
 * Company provably owns and only while the CEO's revocable authority is on (company-coo-approval.ts).
 */
import { createHash, randomUUID } from 'node:crypto';
import { APPROVAL_ANSWERED_TEXT, APPROVAL_PROGRESS_PREFIX, APPROVAL_WAITING_TEXT, type ApprovalCardView, type ApprovalInboxEntry, type ApprovalNoticeChat } from '../shared/approval-wait.js';
import { queueOutboundNotice, type OutboundNotice } from './notification-center.js';
import { approvalCommandPrefix } from './approval-command-prefix.js';
import { suspiciousApprovalCard } from './approval-suspicious.js';

/** Hidden idle tabs poll every 30 s; two missed polls end the episode. */
export const APPROVAL_FRESH_MS = 75_000;
/** Time for a person looking at the card to answer it before a desktop notice interrupts them. */
export const APPROVAL_NOTICE_GRACE_MS = 30_000;
/** Hidden pages poll every 30s: allow scheduler jitter without treating the click as acceptance. */
export const APPROVAL_ANSWER_MS = 70_000;
/**
 * ChatGPT sometimes redraws the card: gone for a poll, then back with the same words (VM,
 * 2026-10-20: 1.2 s). Back within this long, it is the same request, not an answer and a new one.
 */
export const APPROVAL_GONE_MS = 4_000;

/**
 * Approve-until-confirmed. A decision to Allow that the page could not confirm (`card_changed`: ChatGPT
 * redrew the card; `not_confirmed`) is re-applied only to a positively identified, safe
 * connector/action, a bounded number of times, never after a deny, dismissal or restart.
 * Automatic sources (Blanket, COO) are re-issued by their own pipelines, which revalidate every time.
 */
export const APPROVAL_RETRY_MAX = 4; // attempts in total, the original one included
export const APPROVAL_RETRY_DELAY_MS = 3_000;
export const APPROVAL_RETRY_WINDOW_MS = 60_000;
export interface ApprovalRetryInfo { attempt: number; max: number; state: 'retrying' | 'confirmed' | 'failed' }
interface RetryIntent { key: string | null; presentation: string; sessionId: string | null; source: 'human' | 'auto'; attempts: number; firstAt: number; lastAt: number;
  state: 'awaiting' | 'retrying' | 'confirmed' | 'failed'; pending: boolean }
interface GlobalUnavailableRetry { cardId: string; grantId: string; attempts: number; firstAt: number; lastAt: number; failed?: boolean }
const intents = new Map<string, RetryIntent>();
/** CEO manual consent is not an automatic retry strategy. Every card has one human Allow. */
const humanAllowedCards = new Set<string>();
let retryObserver: ((conversationId: string, cardId: string, info: { source: 'human' | 'auto'; attempt: number; state: 'retrying' | 'confirmed' | 'failed' }) => void) | null = null;
/** Diagnostics hook: one call per re-application and per final state. */
export function setApprovalRetryObserver(observer: typeof retryObserver): void { retryObserver = observer; }
/** A bounded structured connector/action identity, not an approval from a prose summary.
 * An unknown or clipped worker card has no provable action identity: one human
 * click may be delivered, but its replacement cannot be automatically approved.
 */
export function approvalActionKey(card: ApprovalCardFacts): string | null {
  if (card.recognized === false || (card.surfaceKind !== undefined && card.surfaceKind !== 'tool-approval') ||
      card.complete !== true || !card.allow || !card.raw || card.lines.length >= 8 ||
      card.lines.some(line => line.length >= 300)) return null;
  const connector = card.lines.filter(line =>
    /^Chat (?:Marks|On Steroids) Core(?: \([a-z0-9-]+\))?$/i.test(line.trim()));
  const tools = card.lines.map(line => /^Tool:\s*([a-z][\w.-]*)$/i.exec(line.trim()))
    .filter((row): row is RegExpExecArray => !!row);
  const commands = card.lines.map(line => /^(?:cmd|command|comando|exec_command|command_exec):\s*(.+)$/i.exec(line.trim()))
    .filter((row): row is RegExpExecArray => !!row);
  if (connector.length !== 1 || tools.length !== 1 || commands.length !== 1 ||
      !['exec_command', 'command_exec'].includes(tools[0]![1]!.toLowerCase())) return null;
  const prefix = approvalCommandPrefix(commands[0]![1]!.trim());
  if (!prefix) return null;
  // The prefix is only a safety classifier. It does not identify the action:
  // a second card may have identical command text with a different cwd, arguments
  // or reviewer context. Require complete observed facts including raw payload.
  return createHash('sha256').update(JSON.stringify(['chat-marks-core', 'exec_command', card.lines, card.raw, card.allow])).digest('hex').slice(0, 24);
}
/** Exact observed words are a duplicate-click fence, never an authorization key. */
function presentationKey(card: ApprovalCardFacts): string {
  // A truncated card has no trustworthy full raw payload. Its visible words
  // still suffice to suppress a second human click while this episode stands.
  return createHash('sha256').update(JSON.stringify([card.lines,
    card.complete === true ? card.raw ?? null : null, card.complete ?? null, card.allow,
    card.recognized ?? true,card.surfaceKind ?? null])).digest('hex').slice(0, 24);
}
function observe(conversationId: string, cardId: string, it: RetryIntent, state: 'retrying' | 'confirmed' | 'failed'): void {
  try { retryObserver?.(conversationId, cardId, { source: it.source, attempt: it.attempts, state }); } catch { /* diagnostics only */ }
}
function retryView(conversationId: string, card: ApprovalCardFacts): ApprovalRetryInfo | undefined {
  const it = intents.get(conversationId);
  if (!it || !it.key || it.key !== approvalActionKey(card) || it.attempts < 2 && it.state !== 'failed' && !it.pending && it.state !== 'confirmed') return undefined;
  if (it.state === 'confirmed' && it.attempts < 2) return undefined;
  return { attempt: it.attempts, max: APPROVAL_RETRY_MAX, state: it.state === 'awaiting' ? 'retrying' : it.state };
}
/** Same words, still unconfirmed: re-apply (human) or release the fences so the pipelines revalidate and re-issue (auto). */
function maybeRetry(conversationId: string, wait: Wait, now: number): void {
  const it = intents.get(conversationId);
  if (!it || !it.pending || !wait.card) return;
  if (it.source === 'human') {
    it.pending = false; it.state = 'failed';
    return;
  }
  if (suspiciousHold(conversationId, wait.card)) { it.pending = false; it.state = 'failed'; return; }
  if (!it.key || !wait.sessionId || it.sessionId !== wait.sessionId || !wait.card.allow || approvalActionKey(wait.card) !== it.key) { it.pending = false; return; }
  if (now - it.firstAt >= APPROVAL_RETRY_WINDOW_MS || it.attempts >= APPROVAL_RETRY_MAX) {
    it.state = 'failed'; it.pending = false; observe(conversationId, wait.card.id, it, 'failed'); return;
  }
  if (now - it.lastAt < APPROVAL_RETRY_DELAY_MS || (wait.answer && wait.answer.outcome === null)) return;
  if (it.source === 'auto') {
    wait.blanketIssued = null;
    if (wait.answer) wait.answer = null;
    return;
  }
  wait.answer = { token: randomUUID(), cardId: wait.card.id, choice: 'allow', at: now, outcome: null, delivered: false };
  decisionReceipts.set(decisionKey(conversationId, wait.card.id), { token: wait.answer.token, at: now, outcome: null });
  it.attempts++; it.lastAt = now; it.pending = false; it.state = 'retrying';
  observe(conversationId, wait.card.id, it, 'retrying');
}

/** What the page reports about the card it shows. */
export interface ApprovalCardFacts {
  id: string; lines: string[]; allow: boolean; allowEnabled?: boolean | null; raw?: string; complete?: boolean;
  recognized?: boolean; surfaceKind?: ApprovalCardView['surfaceKind']; nativeRequestId?: string;
  /** Opaque per-document identity and SPA epoch; only used to prove an exact DOM redraw. */
  pageDocumentId?: string; pageEpoch?: number;
  /** Structured fields from this exact native approval surface, not its descriptive words. */
  structuredTool?: { connector: string; tool: string; action?: string; command?: string; argsDigest?: string };
}
export type ApprovalChoice = 'allow' | 'deny';
export type ApprovalOutcome = 'clicked' | 'dismissed' | 'allowed' | 'waiting-second-step' | 'needs-ceo' | 'not_confirmed' | 'card_changed' | 'unavailable' | 'already_pressed' | 'expired';
export type ApprovalDecisionStatus = ApprovalOutcome | 'pending' | 'revoked' | null;
/** The only authority routing outcomes that may affect a tool-approval presentation. */
export type ApprovalRoute = 'coo-auto-approve' | 'ceo' | 'held' | 'none';
interface ApprovalAnswer { token: string; cardId: string; choice: ApprovalChoice; at: number; outcome: ApprovalOutcome | null; delivered: boolean; nativeConfirmed?: boolean; ceoSecondStep?: boolean; valid?: () => boolean; blanketGrantId?: string; projectGrantId?: string; globalGrantId?: string; globalAuditReady?: boolean; auditReady?: boolean; blanketClaimedAt?: number }
interface ApprovalRerenderSource { fromCardId: string; toCardId: string; at: number; nativeRequestId: string; argsDigest: string; pageDocumentId: string; pageEpoch: number; staleClickResolved?: boolean }
type ApprovalRerenderChoice = 'allow-once' | 'chat' | 'project' | 'four-hours' | 'until-restart' | 'global-until-restart';
interface CeoRerenderConsent { sessionId: string | null; turnId: string | null; sourceCardId: string; nativeRequestId: string; pageDocumentId: string; pageEpoch: number;
  structuredTool: NonNullable<ApprovalCardFacts['structuredTool']>; choice: ApprovalRerenderChoice; at: number; applied: number }

export interface ApprovalWaitDeps {
  record(sessionId: string, progressId: string, text: string, anchor?: { seq: number; time: number }): Promise<{ seq: number; time: number } | null>;
  /** One desktop notification attempt per card; false means the focused window did not show it. */
  notify(sessionId: string, conversationId?: string, lines?: readonly string[]): boolean | void;
  /** Notification Center delivery, always through its existing channel preferences. */
  outbound?(notice: OutboundNotice): void | Promise<void>;
  log(message: string): void;
  /** A chat started or stopped waiting, so the session list's `approval` changed. */
  changed?(): void;
  /**
   * The session's latest approval row if it still says waiting: one an earlier app run wrote and
   * never rewrote. A new wait takes it over instead of adding a row after every restart.
   */
  previous?(sessionId: string): Promise<{ progressId: string; anchor: { seq: number; time: number } } | null>;
}

interface Wait {
  since: number;
  seenAt: number;
  /** The first report without a card; a transient React remount does not dismiss consent. */
  missingSince: number | null;
  noticed: boolean;
  /** Chat Marks: the Notification center was told of this wait (once, unlike the desktop notice). */
  outboundNoticed?: boolean;
  progressId: string;
  sessionId: string | null;
  row: Promise<{ seq: number; time: number } | null> | null;
  card: ApprovalCardFacts | null;
  /** Last poll positively showing the primary node, distinct from chat activity. */
  primarySeenAt?: number;
  /** Other simultaneously pending provider cards. Each has independent consent custody. */
  extraCards?: Map<string, ExtraApprovalCard>;
  /** Positive concurrent observation distinguishes two requests from a guessed redraw. */
  simultaneousCardIds?: Set<string>;
  /** Last verified identity, retained only to dedupe redraw after an invalid poll. Never actionable. */
  lastCard: ApprovalCardFacts | null;
  answer: ApprovalAnswer | null;
  /** A provider-identified DOM replacement observed while the prior card vanished. */
  rerenderedFrom?: ApprovalRerenderSource;
  /** Bounded retries after a live global-grant token found no usable Allow control. */
  globalUnavailableRetry?: GlobalUnavailableRetry;
  /** Automatic grants cannot create another token for a still-visible episode. */
  blanketIssued: { cardId: string; lines: string[]; raw?: string; complete?: boolean; nativeRequestId?: string;
    recognized?: boolean; surfaceKind?: ApprovalCardFacts['surfaceKind'];
    structuredTool?: ApprovalCardFacts['structuredTool']; allow: boolean } | null;
  /** A newly created grant applies only to NEXT approval episodes, never
   * to an already visible card (even if React remounts it in this episode). */
  blanketExcludedCurrent?: boolean;
  /** One owner for this approval cue; separate from any host-issued token. */
  route: ApprovalRoute | 'pending';
  /** Main's held classification; never authorization or a replacement for card facts. */
  heldReason?: string;
  /** Fires when no poll has refreshed the wait for `APPROVAL_FRESH_MS`: nothing else would say so. */
  stale: NodeJS.Timeout | null;
  /** CEO notification after grace, even if an idle page never polls again. */
  noticeTimer: NodeJS.Timeout | null;
}
interface ExtraApprovalCard {
  card: ApprovalCardFacts;
  since: number;
  seenAt: number;
  route: ApprovalRoute | 'pending';
  heldReason?: string;
  answer: ApprovalAnswer | null;
  globalUnavailableRetry?: GlobalUnavailableRetry;
}

const waits = new Map<string, Wait>();
const ceoRerenderConsents = new Map<string, CeoRerenderConsent>();
const APPROVAL_RERENDER_CONSENT_MS = APPROVAL_ANSWER_MS;
const APPROVAL_RERENDER_MAX = 4;
function sameNativeAction(a: ApprovalCardFacts | null | undefined, b: ApprovalCardFacts | null | undefined): boolean {
  const x = a?.structuredTool, y = b?.structuredTool;
  return !!a && !!b && !!a.nativeRequestId && a.nativeRequestId === b.nativeRequestId &&
    !!x && !!y && !!x.argsDigest && x.argsDigest === y.argsDigest &&
    x.connector === y.connector && x.tool === y.tool && (x.action ?? '') === (y.action ?? '') &&
    (x.command ?? '') === (y.command ?? '') && a.allow && b.allow &&
    a.surfaceKind === 'tool-approval' && b.surfaceKind === 'tool-approval';
}
function sameDocumentNativeAction(a: ApprovalCardFacts | null | undefined, b: ApprovalCardFacts | null | undefined): boolean {
  return sameNativeAction(a,b) && !!a?.pageDocumentId && a.pageDocumentId === b?.pageDocumentId &&
    Number.isSafeInteger(a?.pageEpoch) && a?.pageEpoch === b?.pageEpoch;
}
/** The current report proves one specific native approval was replaced, not merely repeated. */
export function approvalRerenderSource(conversationId: string, cardId: string): string | null {
  const wait = waits.get(conversationId), source = wait?.rerenderedFrom;
  const target = wait?.card?.id === cardId ? wait.card : wait?.extraCards?.get(cardId)?.card;
  if (!target || !source || source.toCardId !== cardId ||
      Date.now() < source.at || Date.now() - source.at >= APPROVAL_FRESH_MS ||
      target.nativeRequestId !== source.nativeRequestId ||
      target.structuredTool?.argsDigest !== source.argsDigest ||
      target.pageDocumentId !== source.pageDocumentId || target.pageEpoch !== source.pageEpoch) return null;
  return source.fromCardId;
}
/** One bounded click recovery: resolve a stale UI id only to its proven same-document provider request. */
export function approvalRerenderTargetForStaleClick(conversationId: string, staleCardId: string,
  now = Date.now()): ApprovalCardFacts | null {
  const wait=waits.get(conversationId), source=wait?.rerenderedFrom;
  if(!wait||!source||source.staleClickResolved||source.fromCardId!==staleCardId||now<source.at||now-source.at>=APPROVAL_FRESH_MS)
    return null;
  const target=wait.card?.id===source.toCardId?wait.card:wait.extraCards?.get(source.toCardId)?.card;
  if(!target||approvalRerenderSource(conversationId,target.id)===null||
      target.pageDocumentId!==source.pageDocumentId||target.pageEpoch!==source.pageEpoch||
      target.nativeRequestId!==source.nativeRequestId||target.structuredTool?.argsDigest!==source.argsDigest)
    return null;
  source.staleClickResolved=true;
  return {...target,lines:[...target.lines],structuredTool:target.structuredTool?{...target.structuredTool}:undefined};
}
/** Record only the CEO's already-audited click and the exact provider action it covered. */
export function rememberCeoApprovalRerenderConsent(conversationId: string, sessionId: string | null,
  turnId: string | null, card: ApprovalCardFacts, choice: ApprovalRerenderChoice, now = Date.now()): void {
  const structuredTool = card.structuredTool;
  if (!card.nativeRequestId || !structuredTool?.argsDigest || !/^[a-f0-9]{64}$/.test(structuredTool.argsDigest) ||
      card.surfaceKind !== 'tool-approval' || !card.allow || !card.pageDocumentId ||
      typeof card.pageEpoch !== 'number' || !Number.isSafeInteger(card.pageEpoch)) return;
  ceoRerenderConsents.set(conversationId,{sessionId,turnId,sourceCardId:card.id,
    nativeRequestId:card.nativeRequestId,pageDocumentId:card.pageDocumentId,pageEpoch:card.pageEpoch,
    structuredTool:{...structuredTool},choice,at:now,applied:0});
  while (ceoRerenderConsents.size > 200) ceoRerenderConsents.delete(ceoRerenderConsents.keys().next().value!);
}
export function ceoApprovalRerenderConsent(conversationId: string, sessionId: string | null,
  turnId: string | null, card: ApprovalCardFacts, now = Date.now()):
  { sourceCardId: string; choice: ApprovalRerenderChoice } | null {
  const consent = ceoRerenderConsents.get(conversationId);
  if (!consent || now < consent.at || now - consent.at >= APPROVAL_RERENDER_CONSENT_MS ||
      consent.applied >= APPROVAL_RERENDER_MAX || consent.sessionId !== sessionId || consent.turnId !== turnId ||
      consent.sourceCardId === card.id || consent.nativeRequestId !== card.nativeRequestId ||
      consent.pageDocumentId !== card.pageDocumentId || consent.pageEpoch !== card.pageEpoch ||
      !sameNativeAction({id:consent.sourceCardId,lines:[],allow:true,nativeRequestId:consent.nativeRequestId,
        surfaceKind:'tool-approval',pageDocumentId:consent.pageDocumentId,pageEpoch:consent.pageEpoch,
        structuredTool:consent.structuredTool},card) ||
      !approvalRerenderSource(conversationId,card.id)) return null;
  return {sourceCardId:consent.sourceCardId,choice:consent.choice};
}
export function markCeoApprovalRerenderApplied(conversationId: string, sourceCardId: string, cardId: string): boolean {
  const consent = ceoRerenderConsents.get(conversationId);
  if (!consent || consent.sourceCardId !== sourceCardId || !approvalRerenderSource(conversationId,cardId))
    return false;
  consent.sourceCardId = cardId;
  consent.applied++;
  return true;
}
/** CEO-click override for one exact suspicious card; binds identity and words and expires. */
const CEO_OVERRIDE_MS = 15_000;
/** Native CEO confirmation belongs to a cardId, never the conversation alone. */
const ceoOverrides = new Map<string, { cardId: string; digest: string; at: number }>();
const ceoConfirmedCards = new Map<string, number>();
const cardDigest = (card: ApprovalCardFacts): string =>
  createHash('sha256').update(JSON.stringify([card.id, card.lines, card.raw ?? '', card.nativeRequestId ?? null,
    card.complete, card.allow, card.structuredTool ?? null])).digest('hex');
export function grantCeoApprovalOverride(conversationId: string, card: ApprovalCardFacts, now = Date.now()): void {
  // Used by the legacy batch path. NEVER grant a suspicious request here.
  if (suspiciousApprovalCard(card)) return;
  ceoOverrides.set(decisionKey(conversationId, card.id), { cardId: card.id, digest: cardDigest(card), at: now });
}
export function resetCeoApprovalOverridesForTests(): void { ceoOverrides.clear(); }
/** No second native approval for an exact already-authorized card, even if the host omits its receipt. */
export function requestCeoClickCardAnswer(conversationId: string, card: ApprovalCardFacts,
  nowOrValid: number | (() => boolean) = Date.now(), suppliedValid?: () => boolean):
  ReturnType<typeof requestApprovalAnswer> {
  const now=typeof nowOrValid==='number'?nowOrValid:Date.now();
  const valid=typeof nowOrValid==='function'?nowOrValid:(suppliedValid??(()=>true));
  const current = approvalCardsView(conversationId, now).find(item => item.id === card.id);
  // Suspicious requests require one exact CEO click. The content script holds
  // the physical node for this cardId and rejects any remount.
  const risky = !!suspiciousApprovalCard(card) || !!(current && suspiciousApprovalCard(current));
  if (risky && current?.nativeRequestId !== card.nativeRequestId)
    return {ok:false,error:'suspicious_approval'};
  if (!current || current.id !== card.id || !sameWords(current, card) || current.allow !== card.allow)
    return { ok: false, error: 'card_changed' };
  if (!current.firstSeenAt || now < current.firstSeenAt)
    return { ok: false, error: 'no_card' };
  const key = decisionKey(conversationId, card.id);
  if (ceoConfirmedCards.has(key)) return { ok: false, error: 'answer_pending' };
  // Only this private CEO native-consent route may mint a suspicious override.
  // Exported batch/COO override helpers continue to refuse suspicious cards.
  if (risky) ceoOverrides.set(key, {cardId:card.id,digest:cardDigest(card),at:now});
  else grantCeoApprovalOverride(conversationId, card, now);
  if (!valid()) return {ok:false,error:'card_changed'};
  const answer = requestApprovalAnswer(conversationId, card.id, 'allow', now, 'ceo_native', valid);
  if (answer.ok) {
    ceoConfirmedCards.set(key, now);
    // The isolated preload supplies the actual trusted click; the token remains
    // bound to that card and to the main-process validity predicate.
    const wait = waits.get(conversationId);
    const pending = wait?.card?.id === card.id ? wait.answer : wait?.extraCards?.get(card.id)?.answer;
    if (pending?.token === answer.token) {
      pending.nativeConfirmed = true;
      pending.ceoSecondStep = true;
    }
  } else ceoOverrides.delete(decisionKey(conversationId,card.id));
  if (ceoConfirmedCards.size > 300) ceoConfirmedCards.delete(ceoConfirmedCards.keys().next().value!);
  return answer;
}
/** Keep a direct CEO answer out of browser polls until its lifecycle audit is durable. */
export function markCeoApprovalAnswerAudited(conversationId: string, token: string): boolean {
  const wait=waits.get(conversationId);
  const answer=wait?.answer?.token===token?wait.answer:
    [...(wait?.extraCards?.values()??[])].map(row=>row.answer).find(row=>row?.token===token);
  if(!answer||answer.token!==token||answer.outcome!==null||answer.delivered)return false;
  answer.auditReady=true;
  return true;
}
/** Denials also wait for their durable decision record before browser delivery. */
export function holdApprovalAnswerForAudit(conversationId: string, token: string): boolean {
  const wait=waits.get(conversationId);
  const answer=wait?.answer?.token===token?wait.answer:
    [...(wait?.extraCards?.values()??[])].map(row=>row.answer).find(row=>row?.token===token);
  if(!answer||answer.token!==token||answer.outcome!==null||answer.delivered)return false;
  answer.auditReady=false;
  return true;
}
/** A pre-audited durable grant may mint one token ONLY for a new, exact native card. */
export function requestProjectGrantedCardAnswer(conversationId: string, card: ApprovalCardFacts,
  projectGrantId: string, grantStillCurrent: () => boolean, now = Date.now()): ReturnType<typeof requestApprovalAnswer> {
  if (!grantStillCurrent() || !card.nativeRequestId || !card.structuredTool)
    return {ok:false,error:'suspicious_approval'};
  const current = approvalCardsView(conversationId,now).find(row => row.id === card.id);
  // Only the current primary card has an authenticated /approval/claim route.
  // Parallel cards have independent custody and remain on manual CEO review.
  if (waits.get(conversationId)?.card?.id !== card.id || !current ||
      current.nativeRequestId !== card.nativeRequestId || !sameWords(current,card) ||
      current.allow !== true || !current.firstSeenAt || now < current.firstSeenAt)
    return {ok:false,error:'card_changed'};
  const key = decisionKey(conversationId, card.id);
  if (ceoConfirmedCards.has(key)) return {ok:false,error:'answer_pending'};
  ceoOverrides.set(key,{cardId:card.id,digest:cardDigest(card),at:now});
  const answer = requestApprovalAnswer(conversationId,card.id,'allow',now,'project_grant',grantStillCurrent);
  if (answer.ok) {
    ceoConfirmedCards.set(key,now);
    const wait = waits.get(conversationId);
    const pending = wait?.card?.id === card.id ? wait.answer : wait?.extraCards?.get(card.id)?.answer;
    if (pending?.token === answer.token) {
      pending.nativeConfirmed = true;
      pending.projectGrantId = projectGrantId;
    }
  } else ceoOverrides.delete(key);
  return answer;
}

/** A CEO-click choice may authorize an exact live provider card under the active global grant. */
export function requestGlobalGrantedCardAnswer(conversationId: string, card: ApprovalCardFacts,
  globalGrantId: string, grantStillCurrent: () => boolean, now = Date.now()): ReturnType<typeof requestApprovalAnswer> {
  if (!globalGrantId || !grantStillCurrent() || card.surfaceKind === 'second-step' ||
      card.allow !== true || card.allowEnabled === false)
    return {ok:false,error:'suspicious_approval'};
  const current = approvalCardsView(conversationId,now).find(row => row.id === card.id);
  if (!current || current.id !== card.id || !sameWords(current,card) || current.allow !== true ||
      current.allowEnabled === false || !current.firstSeenAt || now < current.firstSeenAt)
    return {ok:false,error:'card_changed'};
  const wait = waits.get(conversationId);
  const owner: Wait | ExtraApprovalCard | undefined = wait?.card?.id === card.id
    ? wait : wait?.extraCards?.get(card.id);
  const retry = owner?.globalUnavailableRetry;
  if (retry) {
    if (retry.cardId !== card.id || retry.grantId !== globalGrantId || !grantStillCurrent()) {
      delete owner!.globalUnavailableRetry;
      return {ok:false,error:'card_changed'};
    }
    if (retry.failed || now - retry.firstAt >= APPROVAL_RETRY_WINDOW_MS || retry.attempts >= APPROVAL_RETRY_MAX) {
      if (!retry.failed) {
        retry.failed = true;
        retryObserver?.(conversationId,card.id,{source:'auto',attempt:retry.attempts,state:'failed'});
      }
      return {ok:false,error:'retry_limit'};
    }
    if (now - retry.lastAt < APPROVAL_RETRY_DELAY_MS)
      return {ok:false,error:'answer_pending'};
  }
  const filed = requestApprovalAnswer(conversationId,card.id,'allow',now,'global_grant',grantStillCurrent);
  if (!filed.ok) return filed;
  const pending = wait?.card?.id === card.id ? wait.answer : wait?.extraCards?.get(card.id)?.answer;
  if (!pending || pending.token !== filed.token) {
    withdrawApprovalAnswer(conversationId,filed.token);
    return {ok:false,error:'card_changed'};
  }
  pending.globalGrantId = globalGrantId;
  pending.globalAuditReady = false;
  if (retry) {
    retry.attempts++;
    retry.lastAt=now;
    retryObserver?.(conversationId,card.id,{source:'auto',attempt:retry.attempts,state:'retrying'});
  }
  return filed;
}
/** Keep the token invisible to browser polls until its privacy-redacted audit is durable. */
export function markGlobalApprovalAnswerAudited(conversationId:string,token:string,grantId:string):boolean {
  const wait=waits.get(conversationId);
  const extra=[...(wait?.extraCards?.values()??[])].find(row=>row.answer?.token===token);
  const answer=extra?.answer??wait?.answer;
  if(!answer||answer.token!==token||answer.globalGrantId!==grantId||answer.outcome!==null||answer.delivered||
      answer.globalAuditReady===true)return false;
  answer.globalAuditReady=true;
  return true;
}
/** A suspicious native card has no application-level Allow path, including CEO overrides. */
function suspiciousHold(_conversationId: string, card: ApprovalCardFacts, _now = Date.now()): boolean {
  // Automatic/COO/batch routes remain held even after the CEO has confirmed
  // an individual card: only its exact CEO-click answer may be delivered.
  return suspiciousApprovalCard(card) !== null;
}
function ceoCardAuthorized(conversationId:string,card:ApprovalCardFacts,now=Date.now()):boolean {
  const override = ceoOverrides.get(decisionKey(conversationId,card.id));
  return !!override && override.cardId === card.id && override.digest === cardDigest(card) &&
    now>=override.at && now-override.at<CEO_OVERRIDE_MS;
}
/** The previous episode, kept briefly to distinguish a redraw from a separately dismissed request. */
const answered = new Map<string, { wait: Wait; at: number; anchor: { seq: number; time: number } | null }>();
/** Only a receipt of what the page observed, not a grant or host authorization. */
const decisionReceipts = new Map<string, { token: string; at: number; outcome: ApprovalOutcome | null; revoked?: boolean }>();
/** A host response can arrive after card A was replaced by card B. This is receipt custody only. */
const replacedAnswers = new Map<string, { conversationId: string; cardId: string; at: number }>();
const DECISION_RECEIPT_MS = 5 * 60_000;
const decisionKey = (conversationId: string, cardId: string): string => JSON.stringify([conversationId, cardId]);

/** Exposes the exact card's page observation to an authorized outbound channel. */
export function approvalDecisionStatus(conversationId: string, cardId: string, now = Date.now()): ApprovalDecisionStatus {
  const key = decisionKey(conversationId, cardId);
  const receipt = decisionReceipts.get(key);
  if (!receipt) return null;
  if (now - receipt.at >= DECISION_RECEIPT_MS || now < receipt.at - 60_000) {
    decisionReceipts.delete(key);
    return null;
  }
  if (receipt.revoked) return 'revoked';
  if (receipt.outcome === null && now - receipt.at >= APPROVAL_ANSWER_MS) receipt.outcome = 'expired';
  return receipt.outcome ?? 'pending';
}

function receiptOutcome(conversationId: string, answer: ApprovalAnswer, outcome: ApprovalOutcome): void {
  const receipt = decisionReceipts.get(decisionKey(conversationId, answer.cardId));
  if (receipt?.token === answer.token) receipt.outcome = outcome;
}

function sameWords(a: ApprovalCardFacts | null, b: ApprovalCardFacts | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.lines.length === b.lines.length && a.lines.every((line, index) => line === b.lines[index]) &&
    a.raw === b.raw && a.complete === b.complete && a.nativeRequestId === b.nativeRequestId &&
    a.recognized === b.recognized && a.surfaceKind === b.surfaceKind &&
    JSON.stringify(a.structuredTool ?? null) === JSON.stringify(b.structuredTool ?? null);
}

/** Whether this chat's page said, recently enough to still be true, that the card is waiting. */
export function approvalCardWaiting(conversationId: string, now = Date.now()): boolean {
  const wait = waits.get(conversationId);
  return !!wait && now - wait.seenAt < APPROVAL_FRESH_MS;
}

/** Every chat `approvalCardWaiting` holds true for; the session list carries it as `approval`. */
export function approvalWaitingChats(now = Date.now()): string[] {
  return [...waits.keys()].filter(conversationId => approvalCardWaiting(conversationId, now));
}

/** CEO/held approvals only; derived from the existing wait ledger, never a second watcher. */
export function approvalNoticeChats(now = Date.now()): ApprovalNoticeChat[] {
  return [...waits.entries()].flatMap(([conversationId, wait]) =>
    approvalCardWaiting(conversationId, now) && wait.sessionId
      ? [
        ...((wait.route === 'ceo' || wait.route === 'held')
          ? [{ conversationId, sessionId: wait.sessionId, cardId: wait.card?.id ?? null }] : []),
        ...[...(wait.extraCards?.values() ?? [])]
          .filter(extra => extra.route === 'ceo' || extra.route === 'held')
          .map(extra => ({conversationId, sessionId:wait.sessionId!, cardId:extra.card.id}))
      ]
      : []);
}

/** Every still-visible provider approval, including ordinary, held, secondary and unrecognized cards. */
export function approvalInbox(now = Date.now()): ApprovalInboxEntry[] {
  const entries: ApprovalInboxEntry[] = [];
  for (const [conversationId, wait] of waits) {
    if (!approvalCardWaiting(conversationId, now)) continue;
    for (const card of approvalCardsView(conversationId, now)) {
      // Keep unresolved receipts visible for status, but terminal provider
      // receipts no longer belong in the pending inbox. Any remaining answer
      // is a one-shot decision and must not expose another choice.
      if (card.answer?.outcome === 'allowed' || card.answer?.outcome === 'dismissed') continue;
      entries.push({ conversationId, sessionId: wait.sessionId, card });
    }
  }
  return entries.sort((a,b)=>(a.card.firstSeenAt??0)-(b.card.firstSeenAt??0));
}

/** Page-visible cards without a proven local session can still be shown to the CEO. */
export function approvalUnattributedChats(now = Date.now()): string[] {
  return [...waits.entries()].filter(([id, wait]) =>
    wait.sessionId === null && approvalCardWaiting(id, now) && approvalCardsView(id, now).length > 0)
    .map(([id]) => id);
}

/**
 * Publishes the result from the first owner (`cooHostApprover().consider`). A COO-safe card
 * remains only a chat indicator. CEO cards get one cue and one Notification Center dispatch;
 * held cards already sent their reason-bearing outbound notice from the COO owner, so they only
 * get the desktop cue here and can never send a duplicate WhatsApp message.
 */
export function routeApprovalCard(
  conversationId: string,
  cardId: string | null,
  route: ApprovalRoute,
  deps: ApprovalWaitDeps,
  now = Date.now(),
  heldReason?: string
): void {
  const wait = waits.get(conversationId);
  const extra=cardId ? wait?.extraCards?.get(cardId) : undefined;
  if (extra && now-extra.seenAt<APPROVAL_GONE_MS) {
    if (extra.answer) {
      if (extra.answer.globalGrantId && route === 'none' &&
          (extra.route !== 'none' || extra.heldReason !== undefined)) {
        extra.route='none';extra.heldReason=undefined;
        try { deps.changed?.(); } catch { /* next read remains authoritative */ }
      }
      return;
    }
    const risk=suspiciousApprovalCard(extra.card);
    const unrecognized=extra.card.recognized===false||extra.card.complete===false||
      (extra.card.surfaceKind!==undefined&&extra.card.surfaceKind!=='tool-approval');
    const nextRoute=risk||unrecognized?'held':route;
    const changed=extra.route!==nextRoute || extra.heldReason!==heldReason;
    extra.route=nextRoute;
    extra.heldReason=nextRoute==='held'?(heldReason??(risk?'suspect_'+risk:unrecognized?'unrecognized_or_incomplete_approval':'held_for_ceo')):undefined;
    if(changed)try{deps.changed?.();}catch{}
    return;
  }
  // A missing/malformed poll invalidates facts from earlier polls. Never publish a
  // COO decision (or a held reason) for a card not actually observed this poll.
  if (!wait || (cardId !== (wait.card?.id ?? null)) || (!cardId && route !== 'ceo' && route !== 'none')) return;
  if (wait.noticeTimer) { clearTimeout(wait.noticeTimer); wait.noticeTimer = null; }
  // Filing, clicking or denying a host answer outranks any discretionary cue.
  if (wait.answer) {
    if (wait.answer.globalGrantId && route === 'none' &&
        (wait.route !== 'none' || wait.heldReason !== undefined)) {
      wait.route='none';wait.heldReason=undefined;
      try { deps.changed?.(); } catch { /* next read remains authoritative */ }
    }
    return;
  }
  const suspect = !!wait.card && !!suspiciousApprovalCard(wait.card);
  const unrecognized = !!wait.card && (wait.card.recognized === false || wait.card.complete === false ||
    (wait.card.surfaceKind!==undefined&&wait.card.surfaceKind!=='tool-approval'));
  if (suspect || unrecognized) route = 'held';
  const changed = wait.route !== route;
  wait.route = route;
  wait.heldReason = route === 'held' ? (heldReason ?? (suspect ? 'suspect_' + suspiciousApprovalCard(wait.card!) : unrecognized ? 'unrecognized_or_incomplete_approval' : 'held_for_ceo')) : undefined;
  if (route === 'held' && !suspect) wait.outboundNoticed = true; // COO already sent the reason-bearing notice.
  if (changed) {
    try { deps.changed?.(); } catch { /* The next list read remains authoritative. */ }
  }
  if ((route !== 'ceo' && route !== 'held') || !wait.sessionId) return;
  if (now - wait.since < APPROVAL_NOTICE_GRACE_MS) {
    // A page can go idle immediately after reporting its card. A subsequent
    // /activity poll is not guaranteed, especially for an unseated rescue B.
    // Only a CURRENT exact card in the same episode may raise the CEO cue.
    const current = wait;
    const expected = wait.card?.id ?? null;
    const delay = Math.max(1, wait.since + APPROVAL_NOTICE_GRACE_MS - now);
    current.noticeTimer = setTimeout(() => {
      current.noticeTimer = null;
      if (waits.get(conversationId) !== current ||
          (current.card?.id ?? null) !== expected ||
          !approvalCardWaiting(conversationId) || current.answer ||
          (current.route !== 'ceo' && current.route !== 'held')) return;
      routeApprovalCard(conversationId, expected, current.route === 'held' ? 'held' : 'ceo', deps);
    }, delay);
    current.noticeTimer.unref?.();
    return;
  }
  if (!wait.noticed) {
    // The notifier may send a phone alert before returning false because the
    // desktop window has focus. Never re-enter it on a later activity poll.
    wait.noticed = true;
    try { deps.notify(wait.sessionId, conversationId, wait.card?.lines ?? []); }
    catch { wait.noticed = true; /* The in-app toast and timeline indicator remain available. */ }
  }
  if ((route === 'ceo' || suspect) && !wait.outboundNoticed) {
    wait.outboundNoticed = true;
    const notice: OutboundNotice = {
      event: 'approval-pending', title: suspect ? 'Suspicious — approve in chat' : 'Approval pending', project: 'Chat Marks',
      ...(suspect ? { excerpt: `Open the originating chat: ${conversationId}` } : {}),
      dedupeKey: cardId && wait.card
        ? `${conversationId}:${cardId}:${createHash('sha256').update(JSON.stringify([wait.card.lines, wait.card.allow])).digest('hex').slice(0, 16)}`
        : conversationId,
      // A suspicious card never exposes an actionable remote Allow, even in a digest.
      ...(!suspect && wait.card ? { approvals: [{ conversationId, cardId: wait.card.id, allow: wait.card.allow }] } : {})
    };
    void Promise.resolve(deps.outbound ? deps.outbound(notice) : queueOutboundNotice(notice)).catch(() => undefined);
  }
}

/**
 * One activity poll's word on the card. `sessionId` is the recorded session of this chat, if any:
 * the row and the notice need one, the recovery hold does not.
 */
export async function noteApprovalCard(
  conversationId: string,
  waiting: boolean,
  sessionId: string | null,
  deps: ApprovalWaitDeps,
  now = Date.now(),
  card?: ApprovalCardFacts | null
): Promise<void> {
  let wait = waits.get(conversationId);
  if (wait?.sessionId && sessionId && wait.sessionId !== sessionId) {
    // A new local session cannot inherit approval or progress custody from the
    // previous session even if the provider reuses the same conversation id.
    if (wait.stale) clearTimeout(wait.stale);
    if (wait.noticeTimer) clearTimeout(wait.noticeTimer);
    waits.delete(conversationId);
    answered.delete(conversationId);
    intents.delete(conversationId);
    ceoRerenderConsents.delete(conversationId);
    wait = undefined;
  }
  let changedCard = false;
  const stale = !!wait && now - wait.seenAt >= APPROVAL_FRESH_MS;
  const replacedAfterGap = !!wait && waiting && wait.missingSince !== null && !!card &&
    (wait.answer?.outcome === 'dismissed' || !sameWords(wait.card, card));
  if (wait && !waiting && !stale && wait.card && wait.answer?.outcome !== 'dismissed') {
    // A disappearing card is often just an intermediate React frame. Preserve the
    // consent episode and its actionable app card through that short gap.
    wait.missingSince ??= now;
    if (now - wait.missingSince < APPROVAL_GONE_MS) return;
  }
  if (wait && (!waiting || stale || replacedAfterGap)) {
    // A proved close of the previous episode allows a future separate request.
    // A transient disappearance keeps the prior one-shot decision fenced.
    if (wait.answer?.outcome === 'dismissed' || stale ||
        (!waiting && wait.missingSince !== null && now - wait.missingSince >= APPROVAL_GONE_MS)) {
      intents.delete(conversationId);
    }
    waits.delete(conversationId);
    if (wait.stale) clearTimeout(wait.stale);
    if (wait.noticeTimer) clearTimeout(wait.noticeTimer);
    deps.log(`bridge: ${conversationId} no longer shows ChatGPT's tool approval card`);
    try { deps.changed?.(); } catch { /* The list is reread on the next push. */ }
    // Kept before anything is awaited: the redrawn card's poll can come while the row is still
    // being written, and must find this episode rather than start a new one with a new notice.
    const gone = waiting ? null : { wait, at: wait.missingSince ?? now, anchor: null as { seq: number; time: number } | null };
    if (gone) {
      for (const [id, entry] of answered) if (now - entry.at >= APPROVAL_GONE_MS) answered.delete(id);
      answered.set(conversationId, gone);
    }
    // Only an answer seen on the page itself rewrites the row; a page that stopped reporting
    // says nothing about the card.
    const anchor = gone ? await wait.row : null;
    if (gone) gone.anchor = anchor;
    // Redrawn meanwhile: the episode goes on, and its row must keep saying waiting.
    if (anchor && wait.sessionId && waits.get(conversationId) !== wait) {
      // The inline surface disappeared, but a second provider confirmation
      // may still be waiting. The original waiting row must not claim success.
      const secondStep = wait.answer?.outcome === 'waiting-second-step' ||
        wait.answer?.outcome === 'needs-ceo';
      await deps.record(wait.sessionId, wait.progressId,
        secondStep ? APPROVAL_WAITING_TEXT : APPROVAL_ANSWERED_TEXT, anchor).catch(() => null);
    }
    wait = undefined;
  }
  if (!waiting) return;
  const before = answered.get(conversationId);
  answered.delete(conversationId);
  if (!wait && before && now - before.at < APPROVAL_GONE_MS && before.wait.answer?.outcome !== 'dismissed' &&
    sameWords(before.wait.card, card) && !waits.has(conversationId)) {
    // Only an unresolved card can be redrawn. An observed host dismissal closes
    // this consent episode even if the next separate request has identical words.
    wait = before.wait;
    wait.seenAt = now;
    waits.set(conversationId, wait);
    changedCard = true;
    deps.log(`bridge: ${conversationId} shows the same tool approval card again; it was redrawn, not answered`);
    if (before.anchor && wait.sessionId) await deps.record(wait.sessionId, wait.progressId, APPROVAL_WAITING_TEXT, before.anchor).catch(() => null);
  }
  if (!wait) {
    wait = { since: now, seenAt: now, missingSince: null, noticed: false, progressId: `${APPROVAL_PROGRESS_PREFIX}${conversationId}:${now}`, sessionId: null, row: null, card: null, lastCard: null, answer: null, blanketIssued: null, route: 'pending', stale: null, noticeTimer: null };
    waits.set(conversationId, wait);
    changedCard = true;
    deps.log(`bridge: ${conversationId} waits for the user to answer ChatGPT's tool approval card`);
  }
  wait.seenAt = now;
  wait.missingSince = null;
  if (deps.changed) {
    // A page that stops reporting ends the wait with no poll left to say so.
    const current = wait;
    if (current.stale) clearTimeout(current.stale);
    const arm = (delay: number): void => {
      current.stale = setTimeout(() => {
        current.stale = null;
        if (waits.get(conversationId) !== current) return;
        // A timer may fire a moment early. Pushed then, the list would still say waiting, and
        // nothing would push again: wait out what is left of the freshness window first.
        const left = current.seenAt + APPROVAL_FRESH_MS - Date.now();
        if (left > 0) { arm(left); return; }
        try { deps.changed?.(); } catch { /* as above */ }
      }, delay);
      current.stale.unref?.();
    };
    arm(APPROVAL_FRESH_MS);
  }
  if (card === null && wait.card) {
    // approval=1 without valid card facts cannot retain the previously verified
    // Allow target. Leave the wait/badge visible while failing closed for COO.
    if (wait.answer?.outcome === null) {
      receiptOutcome(conversationId, wait.answer, 'card_changed');
    }
    wait.answer = null;
    wait.card = null;
    wait.lastCard = null; // Explicitly invalid facts cannot authorize or dedupe a later card.
    wait.route = 'pending';
    changedCard = true;
  }
  if (card) {
    const prior = wait.card ?? wait.lastCard;
    const priorAnswer = wait.answer;
    const automaticRetryAfterProviderChange = !!prior && !!card && prior.id !== card.id &&
      priorAnswer?.choice === 'allow' && priorAnswer.outcome === 'card_changed' &&
      !priorAnswer.nativeConfirmed &&
      (!!priorAnswer.valid || !!priorAnswer.blanketGrantId || !!priorAnswer.projectGrantId || !!priorAnswer.globalGrantId) &&
      sameNativeAction(prior, card);
    if (automaticRetryAfterProviderChange) {
      // A provider receipt says the previous DOM card was replaced. Re-arm only
      // the same provider request, so COO/Blanket must run their current policy
      // against the fresh card before minting another token. A CEO click never
      // transfers: nativeConfirmed is deliberately excluded above.
      const intent = intents.get(conversationId);
      if (intent?.source === 'auto') intents.delete(conversationId);
      if (wait.blanketIssued?.cardId === prior.id) wait.blanketIssued = null;
      wait.answer = null;
      changedCard = true;
      deps.log(`bridge: ${conversationId} re-registered the same provider approval after card_changed; automatic authority must be checked again`);
    }
    const changedIdentity = !!prior && (prior.id !== card.id || !sameWords(prior, card) || prior.allow !== card.allow);
    if (wait.globalUnavailableRetry &&
        (wait.globalUnavailableRetry.cardId !== card.id || (prior && !sameWords(prior,card))))
      delete wait.globalUnavailableRetry;
    if (wait.card?.id !== card.id || !sameWords(wait.card, card) || wait.card.allow !== card.allow) changedCard = true;
    // A DOM node can be reused in-place by React. Content/Allow changes are a new
    // consent identity even if a buggy or older page repeats the same card id.
    if (changedIdentity && wait.answer) {
      if (wait.answer.delivered && wait.answer.outcome === null) {
        replacedAnswers.set(wait.answer.token, { conversationId, cardId: wait.answer.cardId, at: now });
        if (replacedAnswers.size > 150) replacedAnswers.delete(replacedAnswers.keys().next().value!);
      }
      if (wait.answer.outcome === null) receiptOutcome(conversationId, wait.answer, 'card_changed');
      if (wait.answer.outcome === 'dismissed') intents.delete(conversationId);
      // A changed consent identity cannot inherit a clicked or unconfirmed host result.
      wait.answer = null;
    }
    if (changedIdentity || !prior) {
      if (wait.noticeTimer) { clearTimeout(wait.noticeTimer); wait.noticeTimer = null; }
      wait.route = 'pending';
      wait.noticed = false;
      wait.outboundNoticed = false;
    }
    // Preserve blanketIssued across DOM redraw: same episode cannot mint another automatic token.
    if (wait.card && wait.card.id !== card.id) {
      if (wait.answer?.outcome === null) receiptOutcome(conversationId, wait.answer, 'card_changed');
      wait.answer = null;
      // A new DOM card id without a proved dismissal is not a new authorization episode.
      // Keep its automatic token fence until this wait itself has ended.
    }
    wait.card = card;
    wait.lastCard = card;
    if (suspiciousHold(conversationId, card) && wait.answer?.choice === 'allow' && !wait.answer.delivered)
      withdrawApprovalAnswer(conversationId, wait.answer.token);
  }
  if (wait.card) maybeRetry(conversationId, wait, now);
  // Publish an atomic snapshot: the list says "needs approval" only after its exact
  // card is available. A replacement also wakes already-rendered home/worker controls.
  if (changedCard) {
    try { deps.changed?.(); } catch { /* The list is reread on the next push. */ }
  }
  if (sessionId && !wait.sessionId) {
    wait.sessionId = sessionId;
    const current = wait;
    const own = `${APPROVAL_PROGRESS_PREFIX}${conversationId}:`;
    const dismissedId = before?.wait.answer?.outcome === 'dismissed' ? before.wait.progressId : null;
    current.row = (async () => {
      // Only this chat's row: after Compact & Resume the session's earlier rows belong to the chat it left.
      const earlier = deps.previous ? await deps.previous(sessionId).catch(() => null) : null;
      if (earlier?.progressId.startsWith(own) && earlier.progressId !== dismissedId) {
        current.progressId = earlier.progressId;
        return earlier.anchor;
      }
      return deps.record(sessionId, current.progressId, APPROVAL_WAITING_TEXT).catch(() => null);
    })();
    await current.row;
  }
}

/**
 * One complete browser observation, including two requests with identical words.
 * Card ID, not text or DOM ordering, owns consent. Legacy single-card consumers
 * still see the primary wait; additional cards live inside that same wait ledger.
 */
export async function noteApprovalCards(
  conversationId: string, waiting: boolean, sessionId: string | null,
  deps: ApprovalWaitDeps, now = Date.now(), observed: ApprovalCardFacts[] = []
): Promise<void> {
  const deduped = new Map<string, ApprovalCardFacts>();
  for (const card of observed.slice(0, 64)) if (!deduped.has(card.id)) deduped.set(card.id, card);
  const cards = [...deduped.values()];
  const before = waits.get(conversationId);
  const previousPrimary = before?.card ? {...before.card,lines:[...before.card.lines],
    structuredTool:before.card.structuredTool?{...before.card.structuredTool}:undefined} : null;
  const observedPrimary = cards.find(card => card.id === before?.card?.id);
  // A React frame can temporarily show B while A is still a separately
  // pending request. Keep A's custody for the bounded redraw grace; B receives
  // its own slot immediately. Promote B only after A stayed absent.
  const keptPrimary = waiting && !observedPrimary && before?.card &&
    !cards.some(card=>sameNativeAction(before.card,card)) &&
    now - (before.primarySeenAt ?? before.seenAt) < APPROVAL_GONE_MS
      ? before.card : null;
  const primary = observedPrimary ?? keptPrimary ?? cards[0] ?? null;
  const promoted = primary && before?.extraCards?.get(primary.id);
  // Capture before the legacy wait updates its primary. A replaced host card
  // cannot take another card's pending answer or its CEO override.
  const existing = before?.sessionId && sessionId && before.sessionId !== sessionId
    ? undefined : before?.extraCards;
  await noteApprovalCard(conversationId, waiting, sessionId, deps, now, primary);
  const wait = waits.get(conversationId);
  if (!wait) return;
  if (primary && (observedPrimary || !keptPrimary))
    wait.primarySeenAt = now;
  const replaced = previousPrimary && before?.sessionId === sessionId && !cards.some(card=>card.id===previousPrimary.id)
    ? cards.filter(card=>sameNativeAction(previousPrimary,card)) : [];
  if (replaced.length === 1 && wait.sessionId === sessionId && sameDocumentNativeAction(previousPrimary,replaced[0])) {
    const nextCard = replaced[0]!;
    wait.rerenderedFrom = {fromCardId:previousPrimary!.id,toCardId:nextCard.id,at:now,
      nativeRequestId:nextCard.nativeRequestId!,argsDigest:nextCard.structuredTool!.argsDigest!,
      pageDocumentId:nextCard.pageDocumentId!,pageEpoch:nextCard.pageEpoch!};
  } else if (wait.rerenderedFrom && (cards.some(card=>card.id===wait.rerenderedFrom!.fromCardId) ||
      !cards.some(card=>card.id===wait.rerenderedFrom!.toCardId))) {
    wait.rerenderedFrom = undefined;
  }
  if (cards.length > 1) {
    wait.simultaneousCardIds ??= new Set<string>();
    for (const card of cards) wait.simultaneousCardIds.add(card.id);
  }
  if (promoted && wait.card?.id === promoted.card.id) {
    wait.since = promoted.since;
    wait.answer = promoted.answer;
    wait.route = promoted.route;
    wait.heldReason = promoted.heldReason;
  }
  const next = new Map<string, ExtraApprovalCard>();
  for (const card of cards) {
    if (card.id === wait.card?.id) continue;
    const previous = existing?.get(card.id);
    const same = previous && sameWords(previous.card, card) && previous.card.allow === card.allow;
    next.set(card.id, same
      ? {...previous, card, seenAt: now}
      : {card, since: now, seenAt: now, route:'held',
          heldReason:sessionId?'parallel_card':'no_session', answer:null});
  }
  // A card's brief React unmount is not evidence that the host dismissed it.
  // Retain its exact identity for the redraw window, but stop presenting it.
  for (const [id, previous] of existing ?? []) {
    if (!next.has(id) && id !== wait.card?.id) {
      if (waiting && now - previous.seenAt < APPROVAL_GONE_MS) {
        next.set(id, previous);
      } else if (previous.answer?.outcome === null && previous.answer.delivered) {
        // Outcome can arrive after the page has already stopped showing this
        // specific card. Keep token custody, never transfer its approval.
        replacedAnswers.set(previous.answer.token,{conversationId,cardId:id,at:now});
        receiptOutcome(conversationId,previous.answer,'card_changed');
      }
    }
  }
  const changed = (wait.extraCards?.size ?? 0) !== next.size ||
    [...next].some(([id, state]) => {
      const old = wait.extraCards?.get(id);
      return !old || old.card !== state.card && !sameWords(old.card, state.card) || old.route !== state.route;
    });
  wait.extraCards = next;
  if (changed) try { deps.changed?.(); } catch { /* next read remains authoritative */ }
}

/** The card a person can answer in the app, with the last answer filed for it. */
export function approvalCardView(conversationId: string, now = Date.now()): ApprovalCardView | null {
  const wait = waits.get(conversationId);
  if (!wait?.card || now - wait.seenAt >= APPROVAL_FRESH_MS) return null;
  expire(wait, now);
  const retry = retryView(conversationId, wait.card);
  const human = intents.get(conversationId);
  const awaitingConfirmation = !!human && human.source === 'human' &&
    human.presentation === presentationKey(wait.card) && human.state !== 'failed' &&
    now - human.firstAt < APPROVAL_RETRY_WINDOW_MS;
  const risk = suspiciousApprovalCard(wait.card);
  const suspectLine = risk ? wait.card.lines.findIndex(line => suspiciousApprovalCard({lines:[line]}) === risk) : -1;
  return { ...wait.card, lines: [...wait.card.lines], suspicious: !!risk,
    humanConsentFiled: humanAllowedCards.has(decisionKey(conversationId,wait.card.id)),
    ...(risk ? { suspiciousReason: risk } : {}),
    ...(suspectLine >= 0 ? { suspiciousLine: suspectLine } : {}),
    heldReason: wait.heldReason, route: wait.route, firstSeenAt: wait.since,
    answer: wait.answer ? { choice: wait.answer.choice, outcome: wait.answer.outcome } : null,
    ...(retry ? { retry } : {}), ...(awaitingConfirmation ? { awaitingConfirmation } : {}) };
}

/** Stable first-observation order; each element owns its exact cardId and receipt. */
export function approvalCardsView(conversationId: string, now = Date.now()): ApprovalCardView[] {
  const wait = waits.get(conversationId);
  if (!wait || now - wait.seenAt >= APPROVAL_FRESH_MS) return [];
  const primary = approvalCardView(conversationId, now);
  const views = primary ? [primary] : [];
  for (const extra of wait.extraCards?.values() ?? []) {
    if (now - extra.seenAt >= APPROVAL_GONE_MS) continue;
    const risk = suspiciousApprovalCard(extra.card);
    const suspiciousLine = risk ? extra.card.lines.findIndex(line =>
      suspiciousApprovalCard({lines:[line]}) === risk) : -1;
    views.push({
      ...extra.card, lines:[...extra.card.lines], suspicious:!!risk,
      ...(risk ? {suspiciousReason:risk} : {}),
      ...(suspiciousLine >= 0 ? {suspiciousLine} : {}),
      firstSeenAt:extra.since, route:extra.route, heldReason:extra.heldReason,
      humanConsentFiled:humanAllowedCards.has(decisionKey(conversationId,extra.card.id)),
      answer:extra.answer ? {choice:extra.answer.choice,outcome:extra.answer.outcome} : null
    });
  }
  return views.sort((a,b)=>(a.firstSeenAt??0)-(b.firstSeenAt??0));
}

/** A person's click in the app: one answer for exactly the card they were shown. */
export function requestApprovalAnswer(conversationId: string, cardId: string, choice: ApprovalChoice, now = Date.now(), validOrSource?: (() => boolean) | 'human' | 'blanket' | 'ceo_native' | 'project_grant' | 'global_grant', grantedValid?: () => boolean):
  { ok: true; token: string } | { ok: false; error: 'retry_limit' | 'no_card' | 'card_changed' | 'allow_unavailable' | 'answer_pending' | 'bad_choice' | 'suspicious_approval' } {
  const source = typeof validOrSource === 'string' ? validOrSource : 'human';
  const valid = typeof validOrSource === 'function' ? validOrSource : grantedValid;
  const globalGrantValid = source === 'global_grant' && !!valid?.();
  const automatedAuthority = source === 'blanket' || source === 'project_grant' ||
    source === 'global_grant' || typeof validOrSource === 'function' || typeof grantedValid === 'function';
  if (choice !== 'allow' && choice !== 'deny') return { ok: false, error: 'bad_choice' };
  const wait = waits.get(conversationId);
  const extra=wait?.extraCards?.get(cardId);
  if(extra && now-extra.seenAt<APPROVAL_GONE_MS && wait && now-wait.seenAt<APPROVAL_FRESH_MS){
    if(choice!=='allow'&&choice!=='deny')return {ok:false,error:'bad_choice'};
    if(extra.answer || decisionReceipts.has(decisionKey(conversationId,cardId)) ||
      (choice==='allow'&&humanAllowedCards.has(decisionKey(conversationId,cardId))))
      return {ok:false,error:'answer_pending'};
    if(choice==='allow'&&(!extra.card.allow || extra.card.allowEnabled===false&&!automatedAuthority))
      return {ok:false,error:'allow_unavailable'};
    if(choice==='allow'&&extra.card.complete===false&&source!=='ceo_native'&&source!=='project_grant'&&!globalGrantValid)
      return {ok:false,error:'suspicious_approval'};
    if(choice==='allow'&&suspiciousApprovalCard(extra.card) && !globalGrantValid &&
      (source!=='ceo_native'||!ceoCardAuthorized(conversationId,extra.card,now)))
      return {ok:false,error:'suspicious_approval'};
    if(choice==='allow'&&extra.route==='held' &&
      !ceoCardAuthorized(conversationId,extra.card,now)&&!globalGrantValid)
      return {ok:false,error:'suspicious_approval'};
    // Additional cards are manual-only until their independent route can be
    // authorized. COO/blanket must never inherit the first card's decision.
    if(choice==='allow'&&(source==='blanket'||(typeof validOrSource==='function'&&source!=='global_grant')))
      return {ok:false,error:'suspicious_approval'};
    if(valid && !valid())return {ok:false,error:'card_changed'};
    const answer:ApprovalAnswer={token:randomUUID(),cardId,choice,at:now,outcome:null,delivered:false,valid};
    extra.answer=answer;
    decisionReceipts.set(decisionKey(conversationId,cardId),{token:answer.token,at:now,outcome:null});
    if(choice==='allow')humanAllowedCards.add(decisionKey(conversationId,cardId));
    return {ok:true,token:answer.token};
  }
  if (!wait?.card || now - wait.seenAt >= APPROVAL_FRESH_MS) return { ok: false, error: 'no_card' };
  if (wait.card.id !== cardId) return { ok: false, error: 'card_changed' };
  if (choice==='allow'&&wait.card.complete===false&&source!=='ceo_native'&&source!=='project_grant'&&!globalGrantValid)
    return {ok:false,error:'suspicious_approval'};
  if (choice === 'allow' && suspiciousApprovalCard(wait.card) && !globalGrantValid &&
      (source!=='ceo_native'||!ceoCardAuthorized(conversationId,wait.card,now)))
    return { ok: false, error: 'suspicious_approval' };
  if (choice === 'allow' && source === 'human' && humanAllowedCards.has(decisionKey(conversationId,cardId)))
    return { ok: false, error: 'answer_pending' };
  if (choice === 'allow' && ceoConfirmedCards.has(decisionKey(conversationId, cardId)))
    return { ok: false, error: 'answer_pending' };
  if (choice === 'allow' && wait.route === 'held' && !ceoCardAuthorized(conversationId,wait.card,now)&&!globalGrantValid)
    return { ok: false, error: 'suspicious_approval' };
  if (choice === 'allow' && source !== 'ceo_native' && source !== 'project_grant' &&
      source !== 'global_grant' && suspiciousHold(conversationId, wait.card)) return { ok: false, error: 'suspicious_approval' };
  if (choice === 'allow' && (!wait.card.allow || wait.card.allowEnabled===false&&!automatedAuthority))
    return { ok: false, error: 'allow_unavailable' };
  if (source === 'blanket' && (wait.blanketIssued || wait.answer))
    return { ok: false, error: 'answer_pending' };
  expire(wait, now);
  if (wait.answer && wait.answer.outcome === null) return { ok: false, error: 'answer_pending' };
  const auto = source === 'blanket' || !!valid;
  const intent = intents.get(conversationId);
  if (choice === 'allow' && wait.answer?.cardId === cardId)
    return { ok: false, error: 'answer_pending' };
  if (choice === 'allow' && auto && intent?.source === 'auto' && intent.state === 'failed' &&
      intent.presentation === presentationKey(wait.card))
    return { ok: false, error: 'answer_pending' };
  const retrying = choice === 'allow' && auto && !!intent && intent.pending && intent.source === 'auto' &&
    !!intent.key && intent.key === approvalActionKey(wait.card);
  // One human decision remains in custody for the whole unresolved approval
  // episode, including React remounts with new DOM ids. A later real request
  // must first prove the old one was dismissed (or leave the wait altogether).
  if (intent && intent.source === 'human' && intent.state !== 'failed' &&
      choice === 'allow' && !retrying &&
      intent.presentation === presentationKey(wait.card) &&
      !wait.simultaneousCardIds?.has(cardId) &&
      !ceoCardAuthorized(conversationId,wait.card,now) &&
      now - intent.firstAt < APPROVAL_RETRY_WINDOW_MS)
    return { ok: false, error: 'answer_pending' };
  if (retrying && intent) {
    if (now - intent.firstAt >= APPROVAL_RETRY_WINDOW_MS || intent.attempts >= APPROVAL_RETRY_MAX) {
      intent.state = 'failed'; intent.pending = false; observe(conversationId, wait.card.id, intent, 'failed');
      return { ok: false, error: 'retry_limit' };
    }
    if (now - intent.lastAt < APPROVAL_RETRY_DELAY_MS) return { ok: false, error: 'answer_pending' };
  }
  wait.answer = { token: randomUUID(), cardId, choice, at: now, outcome: null, delivered: false, valid };
  if (source === 'blanket') wait.blanketIssued = { cardId, lines: [...wait.card.lines], raw: wait.card.raw,
    complete: wait.card.complete, nativeRequestId: wait.card.nativeRequestId,
    recognized: wait.card.recognized, surfaceKind: wait.card.surfaceKind,
    structuredTool: wait.card.structuredTool ? { ...wait.card.structuredTool } : undefined, allow: wait.card.allow };
  if (choice !== 'allow') intents.delete(conversationId);
  else if (retrying && intent) {
    intent.attempts++; intent.lastAt = now; intent.pending = false; intent.state = 'retrying';
    observe(conversationId, cardId, intent, 'retrying');
  } else intents.set(conversationId, { key: wait.sessionId ? approvalActionKey(wait.card) : null, presentation: presentationKey(wait.card), sessionId: wait.sessionId,
    source: auto ? 'auto' : 'human', attempts: 1, firstAt: now, lastAt: now, state: 'awaiting', pending: false });
  decisionReceipts.set(decisionKey(conversationId, cardId), { token: wait.answer.token, at: now, outcome: null });
  if(choice==='allow' && source==='human')humanAllowedCards.add(decisionKey(conversationId,cardId));
  if (decisionReceipts.size > 150) decisionReceipts.delete(decisionReceipts.keys().next().value!);
  return { ok: true, token: wait.answer.token };
}

/** A non-consuming inspection for internal control/tests; never use this in a Bridge response. */
export function approvalAnswerPreview(conversationId: string, now = Date.now()): { token: string; cardId: string; choice: ApprovalChoice } | null {
  const wait = waits.get(conversationId);
  if (wait) for (const extra of wait.extraCards?.values() ?? []) {
    const answer=extra.answer;
    if (answer && answer.outcome===null && !answer.delivered && now-answer.at<APPROVAL_ANSWER_MS)
      return {token:answer.token,cardId:answer.cardId,choice:answer.choice};
  }
  if (!wait?.answer) return null;
  expire(wait, now);
  const answer = wait.answer;
  if(answer?.valid && !answer.valid()) { withdrawApprovalAnswer(conversationId,answer.token); return null; }
  if (!answer || answer.outcome !== null || answer.delivered) return null;
  if (answer.choice === 'allow' && (!wait.card ||
      (suspiciousHold(conversationId,wait.card) &&
        !(answer.projectGrantId && answer.nativeConfirmed && answer.valid?.()) &&
        (!answer.nativeConfirmed || !ceoCardAuthorized(conversationId,wait.card,now))) ||
      (wait.route === 'held' && !answer.projectGrantId && !ceoCardAuthorized(conversationId,wait.card,now)))) {
    withdrawApprovalAnswer(conversationId, answer.token);
    return null;
  }
  return { token: answer.token, cardId: answer.cardId, choice: answer.choice };
}

/** Called only from the ledger's serial commit, after the current context has been checked. */
export function requestApprovalBlanketAnswer(conversationId: string, expected: ApprovalCardFacts, grantId: string): boolean {
  if (waits.get(conversationId)?.blanketExcludedCurrent) return false;
  const current = approvalCardView(conversationId);
  if (!current || current.answer || current.id !== expected.id || current.allow !== expected.allow ||
      current.raw !== expected.raw || current.complete !== expected.complete ||
      current.lines.length !== expected.lines.length || current.lines.some((line, index) => line !== expected.lines[index])) return false;
  const result = requestApprovalAnswer(conversationId, expected.id, 'allow', Date.now(), 'blanket');
  if (!result.ok) return false;
  const answer = waits.get(conversationId)?.answer;
  if (!answer || answer.token !== result.token) return false;
  answer.blanketGrantId = grantId;
  return true;
}

/** Called BEFORE the durable grant write, while the current episode is
 * observed. An ordinary AppApi grant never authorizes its own current card. */
export function excludeExistingApprovalFromNewBlanket(conversationId: string): void {
  const wait = waits.get(conversationId);
  if (wait?.card || wait?.extraCards?.size) wait.blanketExcludedCurrent = true;
}

/** An HTTP-delivered token is still revocable until the browser claims it before clicking. */
export function approvalBlanketClaimCandidate(conversationId: string, token: string): { grantId: string; card: ApprovalCardFacts } | null {
  const wait = waits.get(conversationId), answer = wait?.answer;
  if (wait?.card && suspiciousApprovalCard(wait.card)) return null;
  if (!wait?.card || !answer?.blanketGrantId || answer.token !== token || answer.outcome !== null || answer.delivered ||
      answer.blanketClaimedAt !== undefined || answer.cardId !== wait.card.id || !wait.blanketIssued ||
      wait.blanketIssued.cardId !== wait.card.id || !sameWords({ ...wait.blanketIssued, id: wait.blanketIssued.cardId }, wait.card) ||
      wait.blanketIssued.allow !== wait.card.allow || !approvalCardView(conversationId)) return null;
  return { grantId: answer.blanketGrantId, card: { ...wait.card, id: wait.card.id, lines: [...wait.card.lines],
    structuredTool: wait.card.structuredTool ? { ...wait.card.structuredTool } : undefined } };
}

export function claimApprovalBlanketAnswer(conversationId: string, token: string, grantId: string, card: ApprovalCardFacts): boolean {
  const candidate = approvalBlanketClaimCandidate(conversationId, token);
  if (!candidate || candidate.grantId !== grantId || candidate.card.id !== card.id ||
      candidate.card.allow !== card.allow || !sameWords(candidate.card, card)) return false;
  const answer = waits.get(conversationId)?.answer;
  if (!answer || answer.token !== token) return false;
  answer.blanketClaimedAt = Date.now();
  answer.delivered = true;
  return true;
}

/** Claim a native project-grant token immediately before the browser's actual click. */
export function approvalProjectClaimCandidate(conversationId: string, token: string):
  { grantId: string; card: ApprovalCardFacts } | null {
  const wait = waits.get(conversationId), answer = wait?.answer;
  if (!wait?.card || !answer?.projectGrantId || answer.token !== token ||
      answer.outcome !== null || answer.delivered || answer.blanketClaimedAt !== undefined ||
      Date.now()-answer.at>=APPROVAL_ANSWER_MS || Date.now()<answer.at ||
      answer.cardId !== wait.card.id || answer.choice !== 'allow' || !answer.nativeConfirmed ||
      !wait.card.nativeRequestId || !wait.card.structuredTool || !wait.card.allow ||
      (answer.valid && !answer.valid()) || !approvalCardView(conversationId)) return null;
  if (answer.outcome !== null || answer.delivered) return null;
  return {grantId:answer.projectGrantId,card:{...wait.card,lines:[...wait.card.lines]}};
}
export function claimProjectGrantedAnswer(conversationId: string, token: string, grantId: string,
  observed: ApprovalCardFacts): boolean {
  const candidate = approvalProjectClaimCandidate(conversationId,token);
  if (!candidate || candidate.grantId !== grantId || candidate.card.id !== observed.id ||
      candidate.card.nativeRequestId !== observed.nativeRequestId ||
      candidate.card.allow !== observed.allow || !sameWords(candidate.card,observed)) return false;
  const answer = waits.get(conversationId)?.answer;
  if (!answer || answer.token !== token || answer.valid && !answer.valid()) return false;
  answer.blanketClaimedAt=Date.now();
  answer.delivered=true;
  return true;
}

export function approvalGlobalClaimCandidate(conversationId: string, token: string):
  { grantId: string; card: ApprovalCardFacts } | null {
  const wait = waits.get(conversationId);
  const extra = [...(wait?.extraCards?.values() ?? [])].find(row => row.answer?.token === token);
  const card = extra?.card ?? (wait?.answer?.token === token ? wait.card : null);
  const answer = extra?.answer ?? wait?.answer;
  const seenAt = extra?.seenAt ?? wait?.seenAt;
  if (!wait || !card || !answer?.globalGrantId || answer.globalAuditReady!==true || answer.token !== token || answer.choice !== 'allow' ||
      answer.outcome !== null || answer.delivered || answer.blanketClaimedAt !== undefined ||
      Date.now()-answer.at>=APPROVAL_ANSWER_MS || Date.now()<answer.at || !seenAt ||
      Date.now()-seenAt >= (extra ? APPROVAL_GONE_MS : APPROVAL_FRESH_MS) || !card.allow ||
      card.allowEnabled === false || card.surfaceKind === 'second-step' ||
      (answer.valid && !answer.valid())) return null;
  return {grantId:answer.globalGrantId,card:{...card,lines:[...card.lines],
    structuredTool:card.structuredTool?{...card.structuredTool}:undefined}};
}

/** Claim only after the same page reports the same live card; revocation wins until this boundary. */
export function claimGlobalGrantedAnswer(conversationId: string, token: string, grantId: string,
  observed: ApprovalCardFacts): boolean {
  const candidate = approvalGlobalClaimCandidate(conversationId,token);
  if (!candidate || candidate.grantId !== grantId || candidate.card.id !== observed.id ||
      candidate.card.allow !== observed.allow || candidate.card.allowEnabled !== observed.allowEnabled ||
      candidate.card.complete !== observed.complete || !sameWords(candidate.card,observed)) return false;
  const wait = waits.get(conversationId);
  const extra = [...(wait?.extraCards?.values() ?? [])].find(row => row.answer?.token === token);
  const answer = extra?.answer ?? wait?.answer;
  if (!answer || answer.token !== token || answer.globalAuditReady!==true || answer.valid && !answer.valid()) return false;
  answer.blanketClaimedAt = Date.now();
  answer.delivered = true;
  return true;
}

/** Withdraw only undelivered Blanket tokens, never manual or COO answers. */
export function withdrawApprovalBlanketGrantAnswers(grantId: string): number {
  let withdrawn = 0;
  for (const [conversationId, wait] of waits) {
    if (wait.answer?.blanketGrantId === grantId && withdrawApprovalAnswer(conversationId, wait.answer.token)) withdrawn++;
  }
  return withdrawn;
}

/** Withdraw an undelivered saved-action token as soon as its CEO rule is revoked. */
export function withdrawProjectApprovalGrantAnswers(grantId: string): number {
  let withdrawn = 0;
  for (const [conversationId, wait] of waits) {
    if (wait.answer?.projectGrantId === grantId && withdrawApprovalAnswer(conversationId, wait.answer.token)) withdrawn++;
  }
  return withdrawn;
}

/** Withdraw an undelivered global-grant token as soon as its process-lifetime authority is revoked. */
export function withdrawGlobalApprovalGrantAnswers(grantId: string): number {
  let withdrawn = 0;
  for (const [conversationId, wait] of waits) {
    if (wait.globalUnavailableRetry?.grantId === grantId)
      delete wait.globalUnavailableRetry;
    if (wait.answer?.globalGrantId === grantId && withdrawApprovalAnswer(conversationId,wait.answer.token)) withdrawn++;
    for (const extra of wait.extraCards?.values() ?? []) {
      if (extra.globalUnavailableRetry?.grantId === grantId)
        delete extra.globalUnavailableRetry;
      if (extra.answer?.globalGrantId === grantId && withdrawApprovalAnswer(conversationId,extra.answer.token)) withdrawn++;
    }
  }
  return withdrawn;
}

/** The answer this chat's page should carry out on its next poll, if one is waiting. */
export function approvalAnswerFor(conversationId: string, now = Date.now()): { token: string; cardId: string; choice: ApprovalChoice; claimRequired?: boolean; nativeConfirmed?: boolean; globalApproval?: boolean; ceoSecondStep?: boolean; nativeRequestId?: string; pageDocumentId?:string; pageEpoch?:number } | null {
  const wait = waits.get(conversationId);
  const pageFields=(card:ApprovalCardFacts|undefined)=>({
    ...(card?.pageDocumentId?{pageDocumentId:card.pageDocumentId}:{}),
    ...(Number.isSafeInteger(card?.pageEpoch)?{pageEpoch:card!.pageEpoch}: {})
  });
  // Each pending card owns its answer. One transport token per page poll keeps
  // the old wire contract, and the next poll can dispatch a different card.
  if(wait)for(const extra of wait.extraCards?.values() ?? []){
    const answer=extra.answer;
    if(!answer || answer.outcome!==null || answer.delivered)continue;
    if(answer.auditReady===false)continue;
    if(answer.valid && !answer.valid()){
      answer.outcome='unavailable';
      const receipt=decisionReceipts.get(decisionKey(conversationId,answer.cardId));
      if(receipt){receipt.revoked=true;receipt.outcome=null;}
      continue;
    }
    if(answer.globalGrantId&&answer.globalAuditReady!==true)continue;
    if(now-answer.at>=APPROVAL_ANSWER_MS){answer.outcome='expired';receiptOutcome(conversationId,answer,'expired');continue;}
    if(now-extra.seenAt>=APPROVAL_GONE_MS)continue;
    if(answer.choice==='allow' &&
      ((suspiciousApprovalCard(extra.card) && !answer.globalGrantId && (!answer.nativeConfirmed ||
        !ceoCardAuthorized(conversationId,extra.card,now))) ||
        (extra.route==='held' && !answer.globalGrantId && !ceoCardAuthorized(conversationId,extra.card,now)))){
      answer.outcome='unavailable';
      const receipt=decisionReceipts.get(decisionKey(conversationId,answer.cardId));
      if(receipt){receipt.revoked=true;receipt.outcome=null;}
      continue;
    }
    if (answer.globalGrantId) return {token:answer.token,cardId:answer.cardId,choice:answer.choice,
      ...pageFields(extra.card),claimRequired:true,globalApproval:true};
    answer.delivered=true;
    return {token:answer.token,cardId:answer.cardId,choice:answer.choice,...pageFields(extra.card),...(answer.nativeConfirmed
      ? { nativeConfirmed: true, ...(answer.ceoSecondStep ? {ceoSecondStep:true} : {}),
        ...(extra.card.nativeRequestId ? {nativeRequestId:extra.card.nativeRequestId} : {}) } : {})};
  }
  if (!wait?.answer) return null;
  expire(wait, now);
  const answer = wait.answer;
  if (!answer || answer.outcome !== null || answer.delivered) return null;
  if(answer.auditReady===false)return null;
  if (answer.choice === 'allow' && (!wait.card ||
      (suspiciousHold(conversationId,wait.card) &&
        !(answer.projectGrantId && answer.nativeConfirmed && answer.valid?.()) &&
        !(answer.globalGrantId && answer.valid?.()) &&
        (!answer.nativeConfirmed || !ceoCardAuthorized(conversationId,wait.card,now))) ||
      (wait.route === 'held' && !answer.projectGrantId && !answer.globalGrantId && !ceoCardAuthorized(conversationId,wait.card,now)))) {
    withdrawApprovalAnswer(conversationId, answer.token);
    return null;
  }
  if (answer.valid && !answer.valid()) { withdrawApprovalAnswer(conversationId, answer.token); return null; }
  if (answer.globalGrantId && answer.globalAuditReady!==true) return null;
  if (answer.blanketGrantId) return { token: answer.token, cardId: answer.cardId, choice: answer.choice,
    ...pageFields(wait.card??undefined),claimRequired: true };
  if (answer.globalGrantId) return {token:answer.token,cardId:answer.cardId,choice:answer.choice,
    ...pageFields(wait.card??undefined),claimRequired:true,globalApproval:true};
  if (answer.projectGrantId) return {token:answer.token,cardId:answer.cardId,choice:answer.choice,
    ...pageFields(wait.card??undefined),claimRequired:true,nativeConfirmed:true,
    ...(wait.card?.nativeRequestId?{nativeRequestId:wait.card.nativeRequestId}:{})};
  // The bridge is about to expose this token to the page. From this synchronous
  // point onward it cannot be withdrawn as though the exposure never happened.
  answer.delivered = true;
  const nativeRequestId = wait.card?.nativeRequestId;
  return { token: answer.token, cardId: answer.cardId, choice: answer.choice,
    ...pageFields(wait.card??undefined),
    ...(answer.ceoSecondStep ? {ceoSecondStep:true} : {}),
    ...(answer.nativeConfirmed ? { nativeConfirmed: true, ...(nativeRequestId
      ? { nativeRequestId } : {}) } : {}) };
}

/** Correlate a transport receipt with an observed card ID, never with its command text. */
export function approvalCardIdForToken(conversationId: string, token: string): string | null {
  for(const extra of waits.get(conversationId)?.extraCards?.values()??[])
    if(extra.answer?.token===token)return extra.card.id;
  const answer=waits.get(conversationId)?.answer ?? answered.get(conversationId)?.wait.answer;
  if (answer?.token===token) return answer.cardId;
  const replaced = replacedAnswers.get(token);
  if (replaced && Date.now() - replaced.at >= DECISION_RECEIPT_MS) {
    replacedAnswers.delete(token);
    return null;
  }
  return replaced?.conversationId === conversationId ? replaced.cardId : null;
}

/** Main-process exact token lookup for async ownership revalidation; never included in card views. */
export function approvalAnswerTokenForCard(conversationId:string,cardId:string):string|null {
  const wait=waits.get(conversationId);
  if(wait?.card?.id===cardId&&wait.answer)return wait.answer.token;
  for(const extra of wait?.extraCards?.values()??[])
    if(extra.card.id===cardId&&extra.answer)return extra.answer.token;
  return null;
}

/**
 * Takes back an answer no Bridge response has exposed yet, so its card stays for a person:
 * the CEO's revocation of the COO's authority (company-coo-approval.ts). Once exposed, the token
 * cannot be recalled; a later page receipt remains evidence about that already-exposed answer.
 */
export function withdrawApprovalAnswer(conversationId: string, token: string): boolean {
  const wait = waits.get(conversationId);
  for(const extra of wait?.extraCards?.values()??[]){
    const answer=extra.answer;
    if(!answer||answer.token!==token)continue;
    if(answer.outcome!==null||answer.delivered)return false;
    extra.answer=null;
    const receipt=decisionReceipts.get(decisionKey(conversationId,answer.cardId));
    if(receipt?.token===token){receipt.revoked=true;receipt.outcome=null;}
    return true;
  }
  const answer = wait?.answer;
  if (!wait || !answer || answer.token !== token || answer.outcome !== null || answer.delivered || answer.blanketClaimedAt !== undefined) return false;
  wait.answer = null;
  const key = decisionKey(conversationId, answer.cardId);
  const receipt = decisionReceipts.get(key);
  if (receipt?.token === token) { receipt.revoked = true; receipt.outcome = null; }
  return true;
}

/** The page's report on an answer it was given: pressed, or why not. Unknown tokens are ignored. */
export function settleApprovalAnswer(conversationId: string, token: string, outcome: Exclude<ApprovalOutcome, 'expired'>): boolean {
  const wait = waits.get(conversationId);
  for(const extra of wait?.extraCards?.values()??[]){
    const answer=extra.answer;
    if(!answer || answer.token!==token)continue;
    if(answer.outcome!==null)return false;
    answer.outcome=outcome;
    receiptOutcome(conversationId,answer,outcome);
    if (answer.globalGrantId && outcome === 'unavailable' && answer.valid?.() &&
        extra.card.id === answer.cardId) {
      const retry=extra.globalUnavailableRetry;
      if (!retry || retry.cardId!==answer.cardId || retry.grantId!==answer.globalGrantId)
        extra.globalUnavailableRetry={cardId:answer.cardId,grantId:answer.globalGrantId,attempts:1,firstAt:answer.at,lastAt:Date.now()};
      else {
        retry.lastAt=Date.now();
        if (retry.attempts>=APPROVAL_RETRY_MAX || retry.lastAt-retry.firstAt>=APPROVAL_RETRY_WINDOW_MS)
          retry.failed=true;
      }
      extra.answer=null;
      intents.delete(conversationId);
      return true;
    }
    if (outcome !== 'unavailable') delete extra.globalUnavailableRetry;
    return true;
  }
  // The page can report stable dismissal after its earlier activity poll has
  // already told us the card is gone. Retain that exact token for the short
  // redraw window without ever applying it to a subsequent card/episode.
  const answer = waits.get(conversationId)?.answer ?? answered.get(conversationId)?.wait.answer;
  const replaced = replacedAnswers.get(token);
  if ((!answer || answer.token !== token) && replaced?.conversationId === conversationId &&
      Date.now() - replaced.at < DECISION_RECEIPT_MS) {
    replacedAnswers.delete(token);
    const receipt = decisionReceipts.get(decisionKey(conversationId, replaced.cardId));
    if (receipt?.token !== token || receipt.outcome !== 'card_changed') return false;
    receipt.outcome = outcome;
    return true;
  }
  if (!answer || answer.token !== token || answer.outcome !== null || (answer.blanketGrantId !== undefined && answer.blanketClaimedAt === undefined)) return false;
  answer.outcome = outcome;
  receiptOutcome(conversationId, answer, outcome);
  if (answer.globalGrantId && outcome === 'unavailable' && answer.valid?.() &&
      wait?.card?.id === answer.cardId) {
    const retry=wait.globalUnavailableRetry;
    if (!retry || retry.cardId!==answer.cardId || retry.grantId!==answer.globalGrantId)
      wait.globalUnavailableRetry={cardId:answer.cardId,grantId:answer.globalGrantId,attempts:1,firstAt:answer.at,lastAt:Date.now()};
    else {
      retry.lastAt=Date.now();
      if (retry.attempts>=APPROVAL_RETRY_MAX || retry.lastAt-retry.firstAt>=APPROVAL_RETRY_WINDOW_MS)
        retry.failed=true;
    }
    wait.answer=null;
    intents.delete(conversationId);
    return true;
  }
  if (outcome !== 'unavailable' && wait?.globalUnavailableRetry?.cardId === answer.cardId)
    delete wait.globalUnavailableRetry;
  const intent = intents.get(conversationId);
  if (intent && answer.choice === 'allow') {
    const now = Date.now();
    if (outcome === 'clicked' || outcome === 'dismissed' || outcome === 'allowed') {
      intent.pending = false; intent.state = outcome === 'allowed' ? 'confirmed' : 'awaiting';
      if (outcome === 'allowed' && intent.attempts > 1) observe(conversationId, answer.cardId, intent, 'confirmed');
    } else if (outcome === 'card_changed' || outcome === 'not_confirmed') {
      // A person approved exactly one observed card. Never re-click the same
      // card, or silently press a later DOM card, without another CEO gesture.
      // A retry would have a new token (or even a new DOM cardId), not a
      // second CEO gesture. Unknown host acceptance must never authorize it.
      intent.pending = false;
      intent.lastAt = now;
      intent.state='failed';
    } else intents.delete(conversationId);
  }
  return true;
}

/** The page's card report from its activity poll; anything malformed is no card at all. */
export function parseApprovalCard(raw: string | null): ApprovalCardFacts | null {
  if (!raw || raw.length > 16_000) return null;
  try {
    const value = JSON.parse(raw) as Partial<ApprovalCardFacts>;
    if (typeof value?.id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(value.id) || typeof value.allow !== 'boolean' || !Array.isArray(value.lines)) return null;
    const lines = value.lines.filter((line): line is string => typeof line === 'string')
      .map(line => line.replace(/\s+/g, ' ').trim().slice(0, 300)).filter(Boolean).slice(0, 32);
    const rawText = typeof value.raw === 'string' ? value.raw : '';
    const recognized = value.recognized === true;
    const complete = recognized && value.complete === true && value.lines.length === lines.length &&
      value.lines.every((line, index) => typeof line === 'string' && line.length <= 300 && line.trim() === lines[index]) &&
      rawText.length > 0 && rawText.length <= 4000 && lines.length > 0;
    // A false `allow` on a truncated/legacy report is NOT evidence that
    // ChatGPT disabled the button. Only an explicit DOM observation is.
    const allowEnabled = Object.prototype.hasOwnProperty.call(value,'allowEnabled')
      ? (value.allowEnabled === null || typeof value.allowEnabled === 'boolean' ? value.allowEnabled : undefined)
      : value.allow === true ? true : value.complete === true ? false : undefined;
    const nativeRequestId = typeof value.nativeRequestId === 'string' &&
      /^[a-zA-Z0-9:_-]{8,128}$/.test(value.nativeRequestId) ? value.nativeRequestId : undefined;
    const candidate = value.structuredTool;
    const structuredTool = candidate && typeof candidate === 'object' && !Array.isArray(candidate) &&
      typeof candidate.connector === 'string' && typeof candidate.tool === 'string' &&
      candidate.connector.length <= 80 && candidate.tool.length <= 80 &&
      (candidate.action === undefined || typeof candidate.action === 'string' && candidate.action.length <= 80) &&
      (candidate.command === undefined || typeof candidate.command === 'string' && candidate.command.length <= 2048) &&
      (candidate.argsDigest === undefined || typeof candidate.argsDigest === 'string' && /^[a-f0-9]{64}$/.test(candidate.argsDigest)) &&
      Object.keys(candidate).every(key => ['connector','tool','action','command','argsDigest'].includes(key))
      ? {connector:candidate.connector,tool:candidate.tool,
        ...(candidate.action !== undefined ? {action:candidate.action} : {}),
        ...(candidate.command !== undefined ? {command:candidate.command} : {}),
        ...(candidate.argsDigest !== undefined ? {argsDigest:candidate.argsDigest} : {})} : undefined;
    const surfaceKind = value.surfaceKind === 'tool-approval' || value.surfaceKind === 'second-step' ||
      value.surfaceKind === 'data-sharing' || value.surfaceKind === 'unknown' ? value.surfaceKind : 'unknown';
    const pageDocumentId=typeof value.pageDocumentId==='string'&&/^[a-f0-9-]{36}$/i.test(value.pageDocumentId)
      ? value.pageDocumentId : undefined;
    const pageEpoch=typeof value.pageEpoch==='number'&&Number.isSafeInteger(value.pageEpoch)&&value.pageEpoch>=0
      ? value.pageEpoch : undefined;
    return { id: value.id, lines, allow: value.allow === true, ...(allowEnabled === undefined ? {} : {allowEnabled}), raw: rawText.slice(0, 4000), complete, recognized,
      ...(surfaceKind ? {surfaceKind} : {}),
      ...(pageDocumentId?{pageDocumentId}:{}),...(pageEpoch!==undefined?{pageEpoch}:{}),
      ...(nativeRequestId ? {nativeRequestId} : {}),
      ...(nativeRequestId && structuredTool ? {structuredTool} : {}) };
  } catch { return null; }
}

/** The page's report on an answer it was given, from its activity poll. */
export function parseApprovalResult(raw: string | null): { token: string; outcome: Exclude<ApprovalOutcome, 'expired'>;
  diagnostic?:{requestedCardId?:string;domCardIdAtPress?:string;nodeOrdinalAtPress?:number;pageDocumentId?:string;pageEpoch?:number} } | null {
  if (!raw || raw.length > 1_000) return null;
  try {
    const value = JSON.parse(raw) as { token?: unknown; outcome?: unknown; diagnostic?:Record<string,unknown> };
    if (typeof value?.token !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(value.token)) return null;
    const d=value.diagnostic;
    const diagnostic=d&&typeof d==='object'?{
      ...(typeof d.requestedCardId==='string'&&/^[a-z0-9-]{8,64}$/i.test(d.requestedCardId)?{requestedCardId:d.requestedCardId}:{}),
      ...(typeof d.domCardIdAtPress==='string'&&/^[a-z0-9-]{8,64}$/i.test(d.domCardIdAtPress)?{domCardIdAtPress:d.domCardIdAtPress}:{}),
      ...(typeof d.nodeOrdinalAtPress==='number'&&Number.isSafeInteger(d.nodeOrdinalAtPress)&&d.nodeOrdinalAtPress>=0
        ?{nodeOrdinalAtPress:d.nodeOrdinalAtPress}:{}),
      ...(typeof d.pageDocumentId==='string'&&/^[a-f0-9-]{36}$/i.test(d.pageDocumentId)?{pageDocumentId:d.pageDocumentId}:{}),
      ...(typeof d.pageEpoch==='number'&&Number.isSafeInteger(d.pageEpoch)&&d.pageEpoch>=0?{pageEpoch:d.pageEpoch}:{})
    }:undefined;
    return value.outcome === 'clicked' || value.outcome === 'dismissed' || value.outcome === 'allowed' ||
      value.outcome === 'waiting-second-step' || value.outcome === 'needs-ceo' ||
      value.outcome === 'not_confirmed' || value.outcome === 'card_changed' || value.outcome === 'unavailable' || value.outcome === 'already_pressed'
      ? { token: value.token, outcome: value.outcome,...(diagnostic?{diagnostic}:{}) } : null;
  } catch { return null; }
}

function expire(wait: Wait, now: number): void {
  if (wait.answer && wait.answer.outcome === null && now - wait.answer.at >= APPROVAL_ANSWER_MS) {
    wait.answer.outcome = 'expired';
    // No host confirmation was received in time.
    const receipt = [...decisionReceipts.values()].find(value => value.token === wait.answer!.token);
    if (receipt) receipt.outcome = 'expired';
  }
}

export function resetApprovalWaits(): void {
  for (const wait of waits.values()) {
    if (wait.stale) clearTimeout(wait.stale);
    if (wait.noticeTimer) clearTimeout(wait.noticeTimer);
  }
  waits.clear();
  answered.clear();
  decisionReceipts.clear();
  replacedAnswers.clear();
  intents.clear();
  ceoRerenderConsents.clear();
  humanAllowedCards.clear();
  ceoConfirmedCards.clear();
}
