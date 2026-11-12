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
import { APPROVAL_ANSWERED_TEXT, APPROVAL_PROGRESS_PREFIX, APPROVAL_WAITING_TEXT, type ApprovalCardView, type ApprovalNoticeChat } from '../shared/approval-wait.js';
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
  if (card.complete !== true || !card.allow || !card.raw || card.lines.length >= 8 ||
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
    card.complete === true ? card.raw ?? null : null, card.complete ?? null, card.allow])).digest('hex').slice(0, 24);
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
export interface ApprovalCardFacts { id: string; lines: string[]; allow: boolean; raw?: string; complete?: boolean }
export type ApprovalChoice = 'allow' | 'deny';
export type ApprovalOutcome = 'clicked' | 'dismissed' | 'not_confirmed' | 'card_changed' | 'unavailable' | 'already_pressed' | 'expired';
export type ApprovalDecisionStatus = ApprovalOutcome | 'pending' | 'revoked' | null;
/** The only authority routing outcomes that may affect a tool-approval presentation. */
export type ApprovalRoute = 'coo-auto-approve' | 'ceo' | 'held' | 'none';
interface ApprovalAnswer { token: string; cardId: string; choice: ApprovalChoice; at: number; outcome: ApprovalOutcome | null; delivered: boolean; valid?: () => boolean; blanketGrantId?: string; blanketClaimedAt?: number }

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
  /** Automatic grants cannot create another token for a still-visible episode. */
  blanketIssued: { cardId: string; lines: string[]; allow: boolean } | null;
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
}

const waits = new Map<string, Wait>();
/**
 * CEO-only override for one exact suspicious card. It is granted solely by the native-confirmed
 * "approve all" IPC, binds the card id and its exact words, expires, and never covers a later card.
 */
const CEO_OVERRIDE_MS = 5 * 60_000;
/** Native CEO confirmation belongs to a cardId, never the conversation alone. */
const ceoOverrides = new Map<string, { cardId: string; digest: string; at: number }>();
const ceoConfirmedCards = new Map<string, number>();
const cardDigest = (card: ApprovalCardFacts): string =>
  createHash('sha256').update(JSON.stringify([card.id, card.lines, card.raw ?? ''])).digest('hex');
export function grantCeoApprovalOverride(conversationId: string, card: ApprovalCardFacts, now = Date.now()): void {
  ceoOverrides.set(decisionKey(conversationId, card.id), { cardId: card.id, digest: cardDigest(card), at: now });
}
export function resetCeoApprovalOverridesForTests(): void { ceoOverrides.clear(); }
/** No second native approval for an exact already-authorized card, even if the host omits its receipt. */
export function requestCeoConfirmedCardAnswer(conversationId: string, card: ApprovalCardFacts, now = Date.now()):
  ReturnType<typeof requestApprovalAnswer> {
  const current = approvalCardsView(conversationId, now).find(item => item.id === card.id);
  if (!current || current.id !== card.id || !sameWords(current, card) || current.allow !== card.allow)
    return { ok: false, error: 'card_changed' };
  if (!current.firstSeenAt || now < current.firstSeenAt)
    return { ok: false, error: 'no_card' };
  const key = decisionKey(conversationId, card.id);
  if (ceoConfirmedCards.has(key)) return { ok: false, error: 'answer_pending' };
  grantCeoApprovalOverride(conversationId, card, now);
  const answer = requestApprovalAnswer(conversationId, card.id, 'allow', now, 'human');
  if (answer.ok) ceoConfirmedCards.set(key, now);
  else ceoOverrides.delete(decisionKey(conversationId,card.id));
  if (ceoConfirmedCards.size > 300) ceoConfirmedCards.delete(ceoConfirmedCards.keys().next().value!);
  return answer;
}
/** True when the card is suspicious and the CEO has not overridden this exact card. */
function suspiciousHold(conversationId: string, card: ApprovalCardFacts, now = Date.now()): boolean {
  if (!suspiciousApprovalCard(card)) return false;
  return !ceoCardAuthorized(conversationId,card,now);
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
    a.raw === b.raw && a.complete === b.complete;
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
    if (extra.answer) return;
    const risk=suspiciousApprovalCard(extra.card);
    const nextRoute=risk?'held':route;
    const changed=extra.route!==nextRoute || extra.heldReason!==heldReason;
    extra.route=nextRoute;
    extra.heldReason=nextRoute==='held'?(heldReason??(risk?'suspect_'+risk:'held_for_ceo')):undefined;
    if(changed)try{deps.changed?.();}catch{}
    return;
  }
  // A missing/malformed poll invalidates facts from earlier polls. Never publish a
  // COO decision (or a held reason) for a card not actually observed this poll.
  if (!wait || (cardId !== (wait.card?.id ?? null)) || (!cardId && route !== 'ceo' && route !== 'none')) return;
  if (wait.noticeTimer) { clearTimeout(wait.noticeTimer); wait.noticeTimer = null; }
  // Filing, clicking or denying a host answer outranks any discretionary cue.
  if (wait.answer) return;
  const suspect = !!wait.card && !!suspiciousApprovalCard(wait.card);
  if (suspect) route = 'held';
  const changed = wait.route !== route;
  wait.route = route;
  wait.heldReason = route === 'held' ? (heldReason ?? (suspect ? 'suspect_' + suspiciousApprovalCard(wait.card!) : 'held_for_ceo')) : undefined;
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
    if (anchor && wait.sessionId && waits.get(conversationId) !== wait)
      await deps.record(wait.sessionId, wait.progressId, APPROVAL_ANSWERED_TEXT, anchor).catch(() => null);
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
    const changedIdentity = !!prior && (prior.id !== card.id || !sameWords(prior, card) || prior.allow !== card.allow);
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
  const observedPrimary = cards.find(card => card.id === before?.card?.id);
  // A React frame can temporarily show B while A is still a separately
  // pending request. Keep A's custody for the bounded redraw grace; B receives
  // its own slot immediately. Promote B only after A stayed absent.
  const keptPrimary = waiting && !observedPrimary && before?.card &&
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
export function requestApprovalAnswer(conversationId: string, cardId: string, choice: ApprovalChoice, now = Date.now(), validOrSource?: (() => boolean) | 'human' | 'blanket'):
  { ok: true; token: string } | { ok: false; error: 'retry_limit' | 'no_card' | 'card_changed' | 'allow_unavailable' | 'answer_pending' | 'bad_choice' | 'suspicious_approval' } {
  const source = typeof validOrSource === 'string' ? validOrSource : 'human';
  const valid = typeof validOrSource === 'function' ? validOrSource : undefined;
  if (choice !== 'allow' && choice !== 'deny') return { ok: false, error: 'bad_choice' };
  const wait = waits.get(conversationId);
  const extra=wait?.extraCards?.get(cardId);
  if(extra && now-extra.seenAt<APPROVAL_GONE_MS && wait && now-wait.seenAt<APPROVAL_FRESH_MS){
    if(choice!=='allow'&&choice!=='deny')return {ok:false,error:'bad_choice'};
    if(extra.answer || decisionReceipts.has(decisionKey(conversationId,cardId)) ||
      (choice==='allow'&&humanAllowedCards.has(decisionKey(conversationId,cardId))))
      return {ok:false,error:'answer_pending'};
    if(choice==='allow'&&!extra.card.allow)return {ok:false,error:'allow_unavailable'};
    if(choice==='allow'&&(extra.route==='held'||suspiciousApprovalCard(extra.card)) &&
      !ceoCardAuthorized(conversationId,extra.card,now))
      return {ok:false,error:'suspicious_approval'};
    // Additional cards are manual-only until their independent route can be
    // authorized. COO/blanket must never inherit the first card's decision.
    if(choice==='allow'&&(source==='blanket'||typeof validOrSource==='function'))
      return {ok:false,error:'suspicious_approval'};
    const answer:ApprovalAnswer={token:randomUUID(),cardId,choice,at:now,outcome:null,delivered:false};
    extra.answer=answer;
    decisionReceipts.set(decisionKey(conversationId,cardId),{token:answer.token,at:now,outcome:null});
    if(choice==='allow')humanAllowedCards.add(decisionKey(conversationId,cardId));
    return {ok:true,token:answer.token};
  }
  if (!wait?.card || now - wait.seenAt >= APPROVAL_FRESH_MS) return { ok: false, error: 'no_card' };
  if (wait.card.id !== cardId) return { ok: false, error: 'card_changed' };
  if (choice === 'allow' && source === 'human' && humanAllowedCards.has(decisionKey(conversationId,cardId)))
    return { ok: false, error: 'answer_pending' };
  if (choice === 'allow' && ceoConfirmedCards.has(decisionKey(conversationId, cardId)))
    return { ok: false, error: 'answer_pending' };
  if (choice === 'allow' && wait.route === 'held' && !ceoCardAuthorized(conversationId,wait.card,now))
    return { ok: false, error: 'suspicious_approval' };
  if (choice === 'allow' && suspiciousHold(conversationId, wait.card)) return { ok: false, error: 'suspicious_approval' };
  if (choice === 'allow' && !wait.card.allow) return { ok: false, error: 'allow_unavailable' };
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
  if (source === 'blanket') wait.blanketIssued = { cardId, lines: [...wait.card.lines], allow: wait.card.allow };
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
  if (answer.choice === 'allow' && (!wait.card || suspiciousHold(conversationId, wait.card) ||
      (wait.route === 'held' && !ceoCardAuthorized(conversationId,wait.card,now)))) {
    withdrawApprovalAnswer(conversationId, answer.token);
    return null;
  }
  return { token: answer.token, cardId: answer.cardId, choice: answer.choice };
}

/** Called only from the ledger's serial commit, after the current context has been checked. */
export function requestApprovalBlanketAnswer(conversationId: string, expected: ApprovalCardFacts, grantId: string): boolean {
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

/** An HTTP-delivered token is still revocable until the browser claims it before clicking. */
export function approvalBlanketClaimCandidate(conversationId: string, token: string): { grantId: string; card: ApprovalCardFacts } | null {
  const wait = waits.get(conversationId), answer = wait?.answer;
  if (wait?.card && suspiciousApprovalCard(wait.card)) return null;
  if (!wait?.card || !answer?.blanketGrantId || answer.token !== token || answer.outcome !== null || answer.delivered ||
      answer.blanketClaimedAt !== undefined || answer.cardId !== wait.card.id || !wait.blanketIssued ||
      wait.blanketIssued.cardId !== wait.card.id || !sameWords({ ...wait.blanketIssued, id: wait.blanketIssued.cardId }, wait.card) ||
      wait.blanketIssued.allow !== wait.card.allow || !approvalCardView(conversationId)) return null;
  return { grantId: answer.blanketGrantId, card: { id: wait.card.id, lines: [...wait.card.lines],
    raw: wait.card.raw, complete: wait.card.complete, allow: wait.card.allow } };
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

/** Withdraw only undelivered Blanket tokens, never manual or COO answers. */
export function withdrawApprovalBlanketGrantAnswers(grantId: string): number {
  let withdrawn = 0;
  for (const [conversationId, wait] of waits) {
    if (wait.answer?.blanketGrantId === grantId && withdrawApprovalAnswer(conversationId, wait.answer.token)) withdrawn++;
  }
  return withdrawn;
}

/** The answer this chat's page should carry out on its next poll, if one is waiting. */
export function approvalAnswerFor(conversationId: string, now = Date.now()): { token: string; cardId: string; choice: ApprovalChoice; claimRequired?: boolean } | null {
  const wait = waits.get(conversationId);
  // Each pending card owns its answer. One transport token per page poll keeps
  // the old wire contract, and the next poll can dispatch a different card.
  if(wait)for(const extra of wait.extraCards?.values() ?? []){
    const answer=extra.answer;
    if(!answer || answer.outcome!==null || answer.delivered)continue;
    if(now-answer.at>=APPROVAL_ANSWER_MS){answer.outcome='expired';receiptOutcome(conversationId,answer,'expired');continue;}
    if(now-extra.seenAt>=APPROVAL_GONE_MS)continue;
    if(answer.choice==='allow' &&
      (extra.route==='held'||suspiciousApprovalCard(extra.card)) &&
      !ceoCardAuthorized(conversationId,extra.card,now)){
      answer.outcome='unavailable';
      const receipt=decisionReceipts.get(decisionKey(conversationId,answer.cardId));
      if(receipt){receipt.revoked=true;receipt.outcome=null;}
      continue;
    }
    answer.delivered=true;
    return {token:answer.token,cardId:answer.cardId,choice:answer.choice};
  }
  if (!wait?.answer) return null;
  expire(wait, now);
  const answer = wait.answer;
  if (!answer || answer.outcome !== null || answer.delivered) return null;
  if (answer.choice === 'allow' && (!wait.card || suspiciousHold(conversationId, wait.card) ||
      (wait.route === 'held' && !ceoCardAuthorized(conversationId,wait.card,now)))) {
    withdrawApprovalAnswer(conversationId, answer.token);
    return null;
  }
  if (answer.valid && !answer.valid()) { withdrawApprovalAnswer(conversationId, answer.token); return null; }
  if (answer.blanketGrantId) return { token: answer.token, cardId: answer.cardId, choice: answer.choice, claimRequired: true };
  // The bridge is about to expose this token to the page. From this synchronous
  // point onward it cannot be withdrawn as though the exposure never happened.
  answer.delivered = true;
  return { token: answer.token, cardId: answer.cardId, choice: answer.choice };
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
  for(const extra of waits.get(conversationId)?.extraCards?.values()??[]){
    const answer=extra.answer;
    if(!answer || answer.token!==token)continue;
    if(answer.outcome!==null)return false;
    answer.outcome=outcome;
    receiptOutcome(conversationId,answer,outcome);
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
  const intent = intents.get(conversationId);
  if (intent && answer.choice === 'allow') {
    const now = Date.now();
    if (outcome === 'clicked' || outcome === 'dismissed') {
      intent.pending = false; intent.state = outcome === 'dismissed' ? 'confirmed' : 'awaiting';
      if (intent.attempts > 1) observe(conversationId, answer.cardId, intent, 'confirmed');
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
  if (!raw || raw.length > 8_000) return null;
  try {
    const value = JSON.parse(raw) as Partial<ApprovalCardFacts>;
    if (typeof value?.id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(value.id) || typeof value.allow !== 'boolean' || !Array.isArray(value.lines)) return null;
    const lines = value.lines.filter((line): line is string => typeof line === 'string')
      .map(line => line.replace(/\s+/g, ' ').trim().slice(0, 300)).filter(Boolean).slice(0, 8);
    const rawText = typeof value.raw === 'string' ? value.raw : '';
    const complete = value.complete === true && value.lines.length === lines.length &&
      value.lines.every((line, index) => typeof line === 'string' && line.length <= 300 && line.trim() === lines[index]) &&
      rawText.length > 0 && rawText.length <= 4000 && lines.length > 0 && lines.length < 8 &&
      lines.every(line => line.length < 300);
    return { id: value.id, lines, allow: value.allow, raw: rawText.slice(0, 4000), complete };
  } catch { return null; }
}

/** The page's report on an answer it was given, from its activity poll. */
export function parseApprovalResult(raw: string | null): { token: string; outcome: Exclude<ApprovalOutcome, 'expired'> } | null {
  if (!raw || raw.length > 500) return null;
  try {
    const value = JSON.parse(raw) as { token?: unknown; outcome?: unknown };
    if (typeof value?.token !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(value.token)) return null;
    return value.outcome === 'clicked' || value.outcome === 'dismissed' || value.outcome === 'not_confirmed' || value.outcome === 'card_changed' || value.outcome === 'unavailable' || value.outcome === 'already_pressed'
      ? { token: value.token, outcome: value.outcome } : null;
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
  humanAllowedCards.clear();
  ceoConfirmedCards.clear();
}
