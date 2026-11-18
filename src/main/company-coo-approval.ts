/**
 * marks-coo answers ChatGPT's tool approval card for the Company's own chats (P0, 2026-10-29).
 *
 * The CEO switches it on in Company settings (`cooHostApproval` in company.json, off by default)
 * behind a native confirmation. While it is on, a card that approval-wait.ts reports in a chat the
 * Company provably owns gets Allow once through the same exact-card answer a person's click files
 * (`requestApprovalAnswer`), and the page is woken to press it. Nothing else is answered:
 *
 * - Ownership is exact: the chat's conversation id is the one the broker recorded on exactly one
 *   live, admitted or running ticket, or the verified delegated chief's binding. No title or seat
 *   name is read. A chat no Company record names is the person's own and is left alone; one that
 *   several records, or an inactive ticket, name is held for the CEO.
 * - A card whose words match a CEO risk term, whose words may be cut off, or whose Allow once
 *   ChatGPT disabled is held for the CEO, who is told through the notification center.
 * - Every decision is one audit row (who, when, tool, chat, session, card id and fingerprint).
 * - Revocation or any policy change cancels every answer no page has taken yet.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ApprovalCardView } from '../shared/approval-wait.js';
import { resolveCompanyRole, type CompanySnapshot, type CooHostApprovalAudit } from '../shared/company.js';
import { approvalCardView, approvalDecisionStatus, approvalWaitingChats, requestApprovalAnswer, withdrawApprovalAnswer } from './approval-wait.js';
import { wakeApprovalConversation } from './browser-wake.js';
import { companyAuthoritySnapshot, getCompany, mutateCompany } from './company-store.js';
import { requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { logInfo } from './logger.js';
import { queueOutboundNotice } from './notification-center.js';
import { practicalRisk } from './approval-practical-risk.js';
import { suspiciousApprovalCard } from './approval-suspicious.js';
import { redactPersonalText, redactSecretText } from './redaction.js';
import { findSessionByConversation } from './session/store.js';
import { classifyCooRisk, cooReadFileOperand, cooReadPathVerified } from './company-coo-risk.js';
import { classifyCooRiskBroad, readCooCoreCommand } from './company-coo-broad.js';
import { workspaceForChat } from './workspace.js';
import { getSessionProject, serverRootOf } from './projects.js';
import { indexedSessions, sessionIdentityRevision } from './session/store.js';
import { companyChatSuggestions } from './company-live.js';
import { workerPrimeOwner, agentInfoForOwnedConversation } from './agents.js';

export type CooApprovalOwner =
  | { kind: 'owned'; requestId: string | null; seat: string | null }
  | { kind: 'ambiguous'; reason: string; requestId: string | null; seat: string | null };

/** An inherited worker seat is bound by the broker lineage, not by the worker's session id. */
export function companyWorkerInheritsSeat(snapshot: CompanySnapshot, conversationId: string, seat: string | null): boolean {
  if (!seat || !snapshot.company.seats.includes(seat)) return false;
  const lineage = workerPrimeOwner(conversationId);
  const agent = agentInfoForOwnedConversation(conversationId);
  if (!lineage.owned || !lineage.primeConversationId || !lineage.runId ||
      agent?.role !== 'worker' || agent.conversationId !== conversationId || !agent.id?.startsWith('worker-') ||
      agent.runId !== lineage.runId) return false;
  const binding = snapshot.confirmedChatBindings[seat];
  const suggested = snapshot.suggestedChatBindings?.[seat];
  return !!binding && !!suggested && binding.confirmedBy === 'ceo' &&
    // Compact & Resume rotates the prime conversation A→B without changing its
    // CEO-confirmed local session. The persisted binding may therefore still name
    // A; only the current suggestion must match the exact live prime lineage.
    binding.sessionId === suggested.sessionId &&
    suggested.conversationId === lineage.primeConversationId;
}

/** Which Company record owns this exact conversation; null when none names it. */
export function companyApprovalOwner(snapshot: CompanySnapshot, conversationId: string, now = Date.now()): CooApprovalOwner | null {
  if (snapshot.demo || !conversationId) return null;
  const tickets = snapshot.requests.filter(request => request.execution?.conversationId === conversationId);
  // No catalog projection means no proof of *current* chat identity. A new chat
  // suspends the old grant immediately; compact/resume may inherit it ONLY when
  // the catalog preserves the exact same sessionId.
  const seats = Object.entries(snapshot.confirmedChatBindings).filter(([seat, binding]) => {
    const current=snapshot.suggestedChatBindings?.[seat];
    return snapshot.company.seats.includes(seat) && !!current &&
      current.sessionId===binding.sessionId && current.conversationId===conversationId;
  });
  const lineage=workerPrimeOwner(conversationId);
  const agent=agentInfoForOwnedConversation(conversationId);
  const nativeWorker=agent?.role==='worker' && agent.conversationId===conversationId &&
    !!agent.runId && !!agent.id && agent.id.startsWith('worker-') &&
    lineage.owned && lineage.runId===agent.runId && !!lineage.primeConversationId;
  const inherited=nativeWorker?Object.entries(snapshot.confirmedChatBindings).filter(([seat,binding])=>{
    const current=snapshot.suggestedChatBindings?.[seat];
    return snapshot.company.seats.includes(seat) && !!current && binding.sessionId===current.sessionId &&
      current.conversationId===lineage.primeConversationId;
  }):[];
  const binding = snapshot.delegation.mode === 'delegated' ? snapshot.delegation.binding : null;
  const chief = binding?.conversationId === conversationId ? binding : null;
  if (!tickets.length && !chief && !seats.length && !inherited.length) return null;
  if (tickets.length + (chief ? 1 : 0) + seats.length + inherited.length > 1)
    return { kind: 'ambiguous', reason: 'several Company records name this chat', requestId: null, seat: null };
  if(inherited.length===1)return {kind:'owned',requestId:null,seat:inherited[0]![0]};
  if (seats.length === 1) return { kind: 'owned', requestId: null, seat: seats[0]![0] };
  if (chief) {
    return chief.expiresAt > now ? { kind: 'owned', requestId: null, seat: chief.seat }
      : { kind: 'ambiguous', reason: 'the chief binding expired', requestId: null, seat: chief.seat };
  }
  const ticket = tickets[0]!;
  const execution = ticket.execution!;
  const live = execution.mode === 'live' && (execution.phase === 'admitted' || execution.phase === 'running') &&
    !!execution.ownerId && !!execution.runId && !!execution.workerId && !!ticket.seat && ticket.status !== 'done';
  return live ? { kind: 'owned', requestId: ticket.id, seat: ticket.seat }
    : { kind: 'ambiguous', reason: `the ticket is ${execution.phase}, not an active worker`, requestId: ticket.id, seat: ticket.seat };
}

/** Persisted fields that can change the effective COO, exact chat owner or approval policy. */
function samePersistedCooAuthority(current: CompanySnapshot, expected: CompanySnapshot): boolean {
  return current.demo===expected.demo &&
    current.cooHostApproval.enabled===expected.cooHostApproval.enabled &&
    current.cooHostApproval.epoch===expected.cooHostApproval.epoch &&
    JSON.stringify(current.company.roleAssignments)===JSON.stringify(expected.company.roleAssignments) &&
    JSON.stringify(current.company.seats)===JSON.stringify(expected.company.seats) &&
    JSON.stringify(current.chatBindings)===JSON.stringify(expected.chatBindings) &&
    JSON.stringify(current.confirmedChatBindings)===JSON.stringify(expected.confirmedChatBindings) &&
    JSON.stringify(current.requests)===JSON.stringify(expected.requests) &&
    JSON.stringify(current.delegation)===JSON.stringify(expected.delegation);
}

/** The first risk term the card's words contain, matched case-insensitively at a word start. */
export function cooApprovalRisk(lines: readonly string[], terms: readonly string[]): string | null {
  const text = lines.join('\n').toLowerCase();
  for (const raw of terms) {
    const term = raw.trim().toLowerCase();
    if (term.length < 2) continue;
    for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) {
      // "rm -r" must not match "form -r"; "delete" still matches "deleted" and "fs_delete".
      if (at === 0 || !/[a-z0-9]/.test(text[at - 1]!) || !/^[a-z0-9]/.test(term)) return term;
    }
  }
  return null;
}

export function cooApprovalFingerprint(lines: readonly string[], allow = true, raw?: string, complete?: boolean): string {
  return createHash('sha256').update(JSON.stringify([lines, allow, raw, complete])).digest('hex').slice(0, 16);
}

/** The tool the card names, for the audit; a snake_case or dotted identifier, else its first line. */
export function cooApprovalTool(lines: readonly string[]): string {
  const explicit = lines.map(line => /^Tool:\s*([a-z][a-z0-9_.-]*)\s*$/i.exec(line.trim()))
    .filter((match): match is RegExpExecArray => !!match);
  if (explicit.length === 1) return explicit[0]![1]!.toLowerCase().slice(0, 80);
  for (const line of lines) {
    const match = /\b[a-z][a-z0-9]*(?:[_.][a-z0-9]+)+\b/i.exec(line);
    if (match) return match[0].slice(0, 80);
  }
  return (lines[0] ?? 'unknown tool').slice(0, 80) || 'unknown tool';
}

const APPROVAL_PATH_REDACTED = '[path redacted]';
const APPROVAL_FILE_URL_REDACTED = '[file URL redacted]';
const APPROVAL_PATH_DELIMITERS = new Set(['"', "'", '`', '(', ')', '{', '}', '[', ']', ',', ';', '<', '>', '|']);

function escapedAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor--) slashes++;
  return slashes % 2 === 1;
}

function quotedPathEnd(text: string, start: number, quote: string | null): number {
  if (!quote) return start;
  let cursor = start;
  while (cursor < text.length) {
    if (text[cursor] === quote && !escapedAt(text, cursor)) break;
    cursor++;
  }
  return cursor;
}

function unquotedPathEnd(text: string, start: number): number {
  let cursor = start;
  while (cursor < text.length) {
    const char = text[cursor]!;
    if (/\s/.test(char) && !escapedAt(text, cursor)) {
      // An unquoted native path can contain spaces in a folder or user name.
      // Join only if the following bounded words lead to another path separator;
      // ordinary prose or another command/URL must remain outside the path.
      const rest = text.slice(cursor);
      const continuation = /^( +)(?:(?!\b(?:and|or|then)\b|[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s"'`(){}\[\],;<>|]+ +){0,3}[^\s"'`(){}\[\],;<>|]*[\\/]/i.exec(rest);
      if (!continuation || /\b(?:and|or|then)\b/i.test(continuation[0])) break;
      cursor += continuation[1]!.length;
      continue;
    }
    if (APPROVAL_PATH_DELIMITERS.has(char)) break;
    cursor++;
  }
  return cursor;
}

function pathEnd(text: string, start: number, quote: string | null): number {
  return quote ? quotedPathEnd(text, start, quote) : unquotedPathEnd(text, start);
}

function uncPathAt(text: string, start: number, quote: string | null): boolean {
  const rest = text.slice(start);
  if (/^\\\\(?:\?\\UNC\\|\.\\UNC\\)/i.test(rest) || /^\\\\\?\\[A-Za-z]:[\\/]/i.test(rest)) return true;
  if (!rest.startsWith('\\\\')) return false;

  const segmentEnd = (from: number): number => {
    let cursor = from;
    while (cursor < text.length) {
      const char = text[cursor]!;
      if (char === '\\' || char === '/') break;
      if (quote ? char === quote && !escapedAt(text, cursor) : (/\s/.test(char) && !escapedAt(text, cursor)) || APPROVAL_PATH_DELIMITERS.has(char)) break;
      cursor++;
    }
    return cursor;
  };

  const serverEnd = segmentEnd(start + 2);
  if (serverEnd === start + 2 || (text[serverEnd] !== '\\' && text[serverEnd] !== '/')) return false;
  const shareEnd = segmentEnd(serverEnd + 1);
  return shareEnd > serverEnd + 1;
}

function approvalPathAt(text: string, index: number, quote: string | null): 'file-url' | 'path' | null {
  if (text.slice(index, index + 7).toLowerCase() === 'file://') return 'file-url';
  if (text[index] === '/') return 'path';
  if (text[index] === '~' && (text[index + 1] === '/' || text[index + 1] === '\\')) return 'path';
  if ((index === 0 || !/[A-Za-z0-9+.-]/.test(text[index - 1]!)) && /[A-Za-z]/.test(text[index] ?? '') && text[index + 1] === ':' && (text[index + 2] === '/' || text[index + 2] === '\\')) return 'path';
  if (text[index] === '\\' && text[index + 1] === '\\' && uncPathAt(text, index, quote)) return 'path';
  return null;
}

/** Redacts complete path values, retaining their surrounding quotes and argument delimiters. */
function redactApprovalPaths(text: string): string {
  let output = '';
  let quote: string | null = null;
  for (let index = 0; index < text.length;) {
    const char = text[index]!;
    if (quote) {
      if (char === quote && !escapedAt(text, index)) quote = null;
    } else if ((char === '"' || char === "'") && !escapedAt(text, index)) {
      quote = char;
    }

    // Treat a normal URI as one opaque unit: its 's://' or 'p://' suffix is
    // never a Windows drive, nor are its slash characters filesystem roots.
    if (!/^file:\/\//i.test(text.slice(index)) && (index === 0 || !/[A-Za-z0-9+.-]/.test(text[index - 1]!))) {
      const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(text.slice(index));
      if (scheme) {
        const end = unquotedPathEnd(text, index);
        output += text.slice(index, end);
        index = end;
        continue;
      }
    }
    const kind = approvalPathAt(text, index, quote);
    if (kind) {
      const end = pathEnd(text, index, quote);
      if (end > index) {
        output += kind === 'file-url' ? APPROVAL_FILE_URL_REDACTED : APPROVAL_PATH_REDACTED;
        index = end;
        continue;
      }
    }

    output += char;
    index++;
  }
  return output;
}

/** Credentials in URL query strings and fragments (signed URLs, ?token=...), by parameter name. */
const SENSITIVE_URL_PARAM = /token|secret|passw|pwd|sig|credential|key|auth|session|code|jwt|bearer|cookie|otp/i;
export function redactUrlCredentials(text: string): string {
  return text
    .replace(/(https?:\/\/)[^\s/@?#]+@/gi, '$1[redacted]@')
    .replace(/([?&#;])([^=&#\s;]{1,80})=([^&#\s;]*)/g, (match, lead: string, name: string) =>
      SENSITIVE_URL_PARAM.test(name) ? `${lead}${name}=[redacted]` : match);
}

/** A short review aid only. Never persist raw arguments, secret paths or personal home paths. */
export function cooApprovalCardExcerpt(lines: readonly string[], redact: (text: string) => string): string[] {
  const clean = (line: string): string => {
    let text = redactUrlCredentials(redactSecretText(redact(line)));
    text = redactApprovalPaths(text);
    text = redactPersonalText(text);
    text = text.replace(/(?:^|[\s=:])(?:\.env(?:\.[A-Za-z0-9_-]+)?|\.ssh|\.aws|\.npmrc|\.netrc|[^\s/\\]+\.(?:pem|key))(?:$|[\s,;])/gi, ' [sensitive path redacted] ');
    text = text.replace(/\b(password|passwd|token|api[_ -]?key|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
    return text.slice(0, 300);
  };
  return lines.slice(0, 8).map(clean);
}

export interface CooApprovalDeps {
  /** Live MarksPanel admission proof, rechecked after awaits and at exact-card commit. */
  assertAuthorized?(): void;
  company(): Promise<CompanySnapshot>;
  /** mutateCompany('cooHostAudit'); rejects an `allowed` row whose epoch is no longer the enabled one. */
  audit(entry: CooHostApprovalAudit): Promise<unknown>;
  card(conversationId: string): ApprovalCardView | null;
  answer(conversationId: string, cardId: string, valid?:()=>boolean): { ok: true; token: string } | { ok: false; error: string };
  identityRevision?():number;
  /** Immutable persisted Company snapshot/revision; null means no synchronous authority can be proven. */
  authoritySnapshot(): { snapshot: CompanySnapshot; revision: number } | null;
  status(conversationId: string, cardId: string): string | null;
  withdraw(conversationId: string, token: string): boolean;
  wake(conversationId: string): void;
  session(conversationId: string): Promise<string | null>;
  /** The exact chat's local project root; null if missing, remote or unprovable. */
  workspace(conversationId: string): Promise<string | null>;
  /** The home directory `~` stands for in broad mode; the process's own when omitted. */
  home?(): string;
  /** The CEO hears of a held card once, through the notification center. */
  notify(title: string, excerpt: string, dedupeKey: string,
    approval?: { conversationId: string; cardId: string; allow: boolean }): void;
  redact(text: string): string;
  log(message: string): void;
}

const FOREIGN_RECHECK_MS = 60_000;
export type CooApprovalRoute = 'coo-auto-approve' | 'ceo' | 'held' | 'none';
interface Pending {
  conversationId: string; cardId: string; fingerprint: string; token: string; entry: CooHostApprovalAudit;
  nativeRequestId?: string; surfaceKind?: ApprovalCardView['surfaceKind'];
  structuredTool?: NonNullable<ApprovalCardView['structuredTool']>;
  identityRevision?: number; authorityRevision: number;
}

/** A changed DOM node can inherit a fresh COO evaluation only for the same provider request. */
function sameProviderApprovalRequest(pending: Pending, card: ApprovalCardView | null): boolean {
  const before = pending.structuredTool, after = card?.structuredTool;
  return !!card && card.id !== pending.cardId && card.allow === true &&
    pending.surfaceKind === 'tool-approval' && card.surfaceKind === pending.surfaceKind &&
    !!pending.nativeRequestId &&
    card.nativeRequestId === pending.nativeRequestId && !!before?.argsDigest &&
    !!after?.argsDigest && before.argsDigest === after.argsDigest &&
    before.connector === after.connector && before.tool === after.tool &&
    (before.action ?? '') === (after.action ?? '') && (before.command ?? '') === (after.command ?? '');
}

export function createCooHostApprover(deps: CooApprovalDeps): {
  consider(conversationId: string): Promise<CooApprovalRoute>;
  revoke(reason: string): Promise<number>;
  pending(): number;
} {
  /** An answer filed and not yet reported on by its page, by conversation. */
  const pending = new Map<string, Pending>();
  /** Card identity to its already-decided route, so every poll returns the same owner. */
  const decided = new Map<string, CooApprovalRoute>();
  const chains = new Map<string, Promise<CooApprovalRoute>>();
  /** Cards in chats no Company record named, until they are worth reading company.json again. */
  const foreign = new Map<string, number>();
  /** Bumped by `revoke`: a decision that started under an older generation sends nothing. */
  let generation = 0;
  const key = (conversationId: string, cardId: string, fingerprint = '') => `${conversationId}\n${cardId}\n${fingerprint}`;

  const write = async (entry: CooHostApprovalAudit): Promise<boolean> => {
    try { if (entry.decision === 'allowed') deps.assertAuthorized?.(); await deps.audit(entry); return true; }
    catch (error) { deps.log(`company: COO host approval audit refused for ${entry.conversationId}: ${(error as Error).message}`); return false; }
  };

  const settle = async (conversationId: string): Promise<CooApprovalRoute | null> => {
    const filed = pending.get(conversationId);
    if (!filed) return null;
    const status = deps.status(conversationId, filed.cardId);
    if (status === 'revoked') {
      pending.delete(conversationId);
      await write({ ...filed.entry, at: Date.now(), decision: 'revoked', reason: 'synchronous delivery fence rejected current authority' });
      decided.set(key(conversationId, filed.cardId, filed.fingerprint), 'ceo');
      return 'ceo';
    }
    if (status === 'pending') {
      // A newly suggested chat must withdraw any Allow that has not been clicked.
      // The catalog is queried afresh by the production deps.company method.
      const current=await deps.company();
      const currentStatus=deps.status(conversationId,filed.cardId);
      if (currentStatus === 'revoked') {
        pending.delete(conversationId);
        await write({ ...filed.entry, at: Date.now(), decision: 'revoked', reason: 'synchronous delivery fence rejected current authority' });
        decided.set(key(conversationId, filed.cardId, filed.fingerprint), 'ceo');
        return 'ceo';
      }
      if (currentStatus !== 'pending') {
        pending.delete(conversationId);
        const decision=currentStatus==='clicked'?'clicked':currentStatus==='dismissed'?'dismissed':'unconfirmed';
        await write({ ...filed.entry, at: Date.now(), decision, reason: currentStatus ? `page reported ${currentStatus}` : 'approval receipt expired or was no longer available' });
        const replacement = currentStatus === 'card_changed' ? deps.card(conversationId) : null;
        const sameProviderRequest = currentStatus === 'card_changed' &&
          sameProviderApprovalRequest(filed, replacement);
        const route: CooApprovalRoute = currentStatus === 'clicked' ? 'coo-auto-approve' : currentStatus === 'dismissed' ? 'none' : 'ceo';
        decided.set(key(conversationId, filed.cardId, filed.fingerprint), route);
        // Continue this poll only when the page already supplied a distinct DOM
        // card backed by the same provider request. decide() then rechecks current
        // Company ownership, role, risk policy and grant epoch for that card.
        if (sameProviderRequest) return null;
        return route;
      }
      const now=Date.now();
      const owner=companyApprovalOwner(current,conversationId,now);
      const card=deps.card(conversationId);
      const fingerprint=card?cooApprovalFingerprint(card.lines,card.allow,card.raw,card.complete):'';
      const currentAuthority=deps.authoritySnapshot();
      const identityStable=filed.identityRevision===undefined || deps.identityRevision?.()===filed.identityRevision;
      const authorityStable=!!currentAuthority && currentAuthority.revision===filed.authorityRevision &&
        samePersistedCooAuthority(currentAuthority.snapshot,current);
      if(identityStable && authorityStable && current.cooHostApproval.enabled && current.cooHostApproval.epoch===filed.entry.epoch &&
        resolveCompanyRole(current.company.roleAssignments,'marks-coo',now)===filed.entry.actor &&
        owner?.kind==='owned' && owner.seat===filed.entry.seat && owner.requestId===filed.entry.requestId &&
        fingerprint===filed.fingerprint) {
        decided.set(key(conversationId, filed.cardId, filed.fingerprint), 'coo-auto-approve');
        return 'coo-auto-approve';
      }
      pending.delete(conversationId);
      const withdrawn=deps.withdraw(conversationId,filed.token);
      await write({...filed.entry,at:Date.now(),decision:withdrawn?'revoked':'unconfirmed',
        reason:withdrawn?'confirmed chat identity or COO policy changed':'authority changed after the page received the answer'});
      decided.set(key(conversationId, filed.cardId, filed.fingerprint), 'ceo');
      return 'ceo';
    }
    pending.delete(conversationId);
    const decision = status === 'clicked' ? 'clicked' : status === 'dismissed' ? 'dismissed' : 'unconfirmed';
    await write({ ...filed.entry, at: Date.now(), decision, reason: status ? `page reported ${status}` : 'no page report' });
    const replacement = status === 'card_changed' ? deps.card(conversationId) : null;
    const sameProviderRequest = status === 'card_changed' && sameProviderApprovalRequest(filed, replacement);
    const route: CooApprovalRoute = status === 'clicked' ? 'coo-auto-approve' : status === 'dismissed' ? 'none' : 'ceo';
    decided.set(key(conversationId, filed.cardId, filed.fingerprint), route);
    if (sameProviderRequest) return null;
    return route;
  };

  const decide = async (conversationId: string): Promise<CooApprovalRoute> => {
    deps.assertAuthorized?.();
    const settled = await settle(conversationId);
    deps.assertAuthorized?.();
    if (settled) return settled;
    if (pending.has(conversationId)) return 'coo-auto-approve';
    const card = deps.card(conversationId);
    if (!card) return 'ceo'; // Older extension reports a wait without exposing the exact card facts.
    const fingerprint=cooApprovalFingerprint(card.lines,card.allow,card.raw,card.complete);
    const cardKey = key(conversationId, card.id, fingerprint);
    if (card.answer && (card.answer.outcome === null || card.answer.outcome === 'clicked' || card.answer.outcome === 'dismissed')) return 'none';
    const previous = decided.get(cardKey);
    if (previous) return previous;
    if ((foreign.get(cardKey) ?? 0) > Date.now()) return 'ceo';
    // A person's own answer for this card is already on its way.
    const started = generation;
    const snapshot = await deps.company();
    deps.assertAuthorized?.();
    const policy = snapshot.cooHostApproval;
    if (!policy.enabled || snapshot.demo || started !== generation) return 'ceo';
    const actingCoo = resolveCompanyRole(snapshot.company.roleAssignments, 'marks-coo');
    if (!actingCoo) return 'ceo';
    const owner = companyApprovalOwner(snapshot, conversationId);
    if (!owner) {
      deps.log('COO: card not owned by a confirmed seat');
      // The person's own chat: its standing card polls often, so look again only after a while.
      foreign.set(cardKey, Date.now() + FOREIGN_RECHECK_MS);
      if (foreign.size > 500) foreign.delete(foreign.keys().next().value!);
      return 'ceo';
    }
    // The card may have been replaced while the company was read.
    const current = deps.card(conversationId);
    if (!current || current.id !== card.id ||
        cooApprovalFingerprint(current.lines,current.allow,current.raw,current.complete)!==fingerprint || started !== generation) return 'ceo';
    const tool = deps.redact(cooApprovalTool(card.lines)).slice(0, 80) || 'unknown tool';
    const coreCommand = readCooCoreCommand(card.lines);
    // Strict: the short allowlist. Broad (the CEO's choice): everything except maximum risk.
    const mode = policy.mode ?? 'strict';
    const tier = mode === 'broad'
      ? classifyCooRiskBroad(card.lines, { workspace: await deps.workspace(conversationId).catch(() => null), home: deps.home?.() ?? homedir() })
      : classifyCooRisk(card.lines);
    const practical = card.complete !== true ? 'card_truncated' :
      card.raw !== undefined ? practicalRisk(card.raw, card.complete === true) : null;
    const practicalUnknownAllowed = mode === 'broad' && card.complete === true && practical === null &&
      tier.reason === 'broad: command could not be read with certainty';
    const exactSession=(await deps.session(conversationId).catch(()=>null))?.slice(0,160)??null;
    const directBinding=owner.kind==='owned'&&owner.seat&&!owner.requestId?snapshot.confirmedChatBindings[owner.seat]:undefined;
    // A worker's session is intentionally distinct from its confirmed prime. Its current
    // lineage is rechecked by companyApprovalOwner across every async boundary below.
    const inheritedWorker=owner.kind==='owned'&&owner.requestId===null&&
      companyWorkerInheritsSeat(snapshot,conversationId,owner.seat);
    const confirmedSessionChanged=!!directBinding&&!inheritedWorker&&directBinding.sessionId!==exactSession;
    const entry: CooHostApprovalAudit = {
      at: Date.now(), actor: actingCoo, conversationId: conversationId.slice(0, 160),
      sessionId: exactSession,
      requestId: owner.requestId, seat: owner.seat as CooHostApprovalAudit['seat'], cardId: card.id.slice(0, 64),
      fingerprint, tool, decision: 'allowed',
      reason: mode === 'broad' ? `exact Company ownership · ${tier.reason}`.slice(0, 160) : 'exact Company ownership', epoch: policy.epoch,
      category: policy.categories || mode === 'broad' ? tier.category : 'legacy', command: coreCommand?.summary ?? tier.command, mode
      , cardExcerpt: cooApprovalCardExcerpt(card.lines, deps.redact)
    };
    const risk = cooApprovalRisk(card.lines, policy.riskTerms);
    const operand = cooReadFileOperand(card.lines);
    let unverifiedRead = false;
    if (operand !== null && owner.kind === 'owned' && card.allow && !risk && card.complete === true) {
      const root = await deps.workspace(conversationId).catch(() => null);
      // Shell reads only: no symlink component, inside the workspace, not sensitive.
      unverifiedRead = !root || !(await cooReadPathVerified(root, operand));
    }
    // Broad-mode reads still require an exact local, nonsensitive, symlink-free path.
    const readFile=tool.toLowerCase()==='read_file'||/\bread_file\b/i.test(card.lines.join('\n'));
    const broadRead = readFile && mode === 'broad' && tier.level === 'normal';
    const readPath = broadRead ? card.lines.map(line => /^\s*(?:path|file|caminho):\s*(.+)$/i.exec(line))
      .filter((match): match is RegExpExecArray => !!match) : [];
    const readRoot = broadRead ? await deps.workspace(conversationId).catch(() => null) : null;
    const readVerified = broadRead && readPath.length === 1 && !!readRoot &&
      await cooReadPathVerified(readRoot, readPath[0]![1]!.trim());
    const suspect = suspiciousApprovalCard(card);
    const hold = suspect ? { decision: 'held-risk' as const, reason: `suspect:${suspect}` }
      : owner.kind === 'ambiguous' ? { decision: 'held-unattributed' as const, reason: owner.reason }
      : confirmedSessionChanged ? {decision:'held-unattributed' as const,reason:'confirmed chat session no longer matches'}
      : readFile && !(broadRead && readVerified) ? {decision:'held-risk' as const,reason:'read_file target is not a verified workspace file'}
      : !card.allow ? { decision: 'held-unavailable' as const, reason: 'ChatGPT disabled Allow once' }
      : practical === 'card_truncated' ? { decision: 'held-risk' as const, reason: 'the card text may be cut off' }
      : practical === 'secrets' ? { decision: 'held-risk' as const, reason: 'card may contain secret material' }
      : practical === 'disaster' ? { decision: 'held-risk' as const, reason: 'maximum-risk operation requires CEO' }
      : card.complete !== true ? { decision: 'held-risk' as const, reason: 'the card text may be cut off' }
      : tier.level === 'disaster' && !practicalUnknownAllowed ? { decision: 'held-risk' as const, reason: tier.reason }
      : risk ? { decision: 'held-risk' as const, reason: `matches CEO risk term "${risk}"` }
      : unverifiedRead ? { decision: 'held-risk' as const, reason: 'file target is unresolved, sensitive or outside the workspace' }
      // Broad mode has no categories: whatever is not maximum risk is the COO's to approve.
      : mode === 'broad' ? null
      : policy.categories ? tier.level === 'risk' && !policy.categories[tier.category as keyof typeof policy.categories]
        ? { decision: 'held-risk' as const, reason: `CEO category disabled: ${tier.category}` } : null
      : tier.level === 'risk' ? { decision: 'held-risk' as const, reason: 'CEO must enable categories for risk approval' } : null;
    if (hold) {
      const held = { ...entry, ...hold, reason: deps.redact(hold.reason).slice(0, 160) };
      deps.log(`company: COO left the tool approval in ${conversationId} for the CEO (${held.decision}: ${held.reason})`);
      await write(held);
      deps.notify(suspect ? 'Suspicious — approve in chat' : 'COO held a tool approval for the CEO',
        `${owner.seat ?? 'Company chat'} · ${tool} · ${held.reason}`,
        `coo-hold:${conversationId}:${card.id}:${fingerprint}`,
        suspect ? undefined : { conversationId, cardId: card.id, allow: card.allow });
      decided.set(cardKey, 'held');
      if (decided.size > 500) decided.delete(decided.keys().next().value!);
      return 'held';
    }
    // The store checks the epoch under its own queue; a revocation in between refuses the row.
    deps.assertAuthorized?.();
    if (!await write(entry) || started !== generation) return 'ceo';
    deps.assertAuthorized?.();
    // A role edit or vacation starting while the async audit is written revokes the acting
    // principal for this card. Do not file an answer under the old appointment.
    const latestIdentityRevision=deps.identityRevision?.();
    const latest = await deps.company();
    deps.assertAuthorized?.();
    if (latestIdentityRevision!==undefined && deps.identityRevision?.()!==latestIdentityRevision) return 'ceo';
    const latestCard=deps.card(conversationId);
    if (!latest.cooHostApproval.enabled || latest.cooHostApproval.epoch !== policy.epoch ||
        JSON.stringify(companyApprovalOwner(latest,conversationId))!==JSON.stringify(owner) ||
        resolveCompanyRole(latest.company.roleAssignments, 'marks-coo') !== actingCoo ||
        !latestCard || latestCard.id!==card.id ||
        cooApprovalFingerprint(latestCard.lines,latestCard.allow,latestCard.raw,latestCard.complete)!==fingerprint ||
        started !== generation) return 'ceo';
    const authority=deps.authoritySnapshot();
    if (!authority || !samePersistedCooAuthority(authority.snapshot,latest)) return 'ceo';
    const revision=latestIdentityRevision;
    deps.assertAuthorized?.();
    const answer = deps.answer(conversationId, card.id,
      ()=> {
        try { deps.assertAuthorized?.(); } catch { return false; }
        const now=Date.now();
        const immediate=deps.card(conversationId);
        const authorityNow=deps.authoritySnapshot();
        const currentProjection=authorityNow ? {...authorityNow.snapshot,suggestedChatBindings:latest.suggestedChatBindings} : null;
        return !!authorityNow && authorityNow.revision===authority.revision &&
          samePersistedCooAuthority(authorityNow.snapshot,latest) && !!currentProjection &&
          (revision===undefined||deps.identityRevision?.()===revision) &&
          !authorityNow.snapshot.demo && authorityNow.snapshot.cooHostApproval.enabled &&
          authorityNow.snapshot.cooHostApproval.epoch===policy.epoch &&
          resolveCompanyRole(authorityNow.snapshot.company.roleAssignments,'marks-coo',now)===actingCoo &&
          JSON.stringify(companyApprovalOwner(currentProjection,conversationId,now))===JSON.stringify(owner) &&
          !!immediate && immediate.id===card.id && immediate.allow && cooApprovalFingerprint(immediate.lines,immediate.allow,immediate.raw,immediate.complete)===fingerprint;
      });
    if (!answer.ok) {
      await write({ ...entry, at: Date.now(), decision: 'unconfirmed', reason: `answer not filed: ${answer.error}` });
      return 'ceo';
    }
    pending.set(conversationId, { conversationId, cardId: card.id, fingerprint, token: answer.token, entry,
      ...(card.nativeRequestId ? {nativeRequestId:card.nativeRequestId} : {}),
      ...(card.surfaceKind ? {surfaceKind:card.surfaceKind} : {}),
      ...(card.structuredTool ? {structuredTool:{...card.structuredTool}} : {}),
      ...(revision!==undefined?{identityRevision:revision}:{}), authorityRevision:authority.revision });
    deps.log(`company: ${actingCoo} acting COO allowed ${tool} in ${conversationId} (${owner.seat ?? 'chief'}, epoch ${policy.epoch})`);
    deps.wake(conversationId);
    decided.set(cardKey, 'coo-auto-approve');
    if (decided.size > 500) decided.delete(decided.keys().next().value!);
    return 'coo-auto-approve';
  };

  return {
    /** One activity poll's chance to decide the card in this chat; serialized per chat. */
    consider(conversationId) {
      const next = (chains.get(conversationId) ?? Promise.resolve()).then(() => decide(conversationId))
        .catch(error => { deps.log(`company: COO host approval failed for ${conversationId}: ${(error as Error).message}`); return 'ceo' as const; });
      chains.set(conversationId, next);
      void next.finally(() => { if (chains.get(conversationId) === next) chains.delete(conversationId); });
      return next;
    },
    /** Synchronously stops new answers, then withdraws every answer no page took yet. */
    async revoke(reason) {
      generation++;
      decided.clear();
      foreign.clear();
      const filed = [...pending.values()];
      pending.clear();
      // Every withdrawal happens before the first await: none waits behind an audit write.
      const results = filed.map(row => ({ row, withdrawn: deps.withdraw(row.conversationId, row.token) }));
      for (const { row, withdrawn } of results) {
        await write({ ...row.entry, at: Date.now(), decision: withdrawn ? 'revoked' : 'unconfirmed',
          reason: withdrawn ? reason.slice(0, 160) : 'already taken by the page before revocation' });
      }
      return results.filter(result => result.withdrawn).length;
    },
    pending: () => pending.size
  };
}

/**
 * The exact local workspace of a Company chat, or null when it is unknown, remote or
 * contested.
 */
export async function cooWorkspaceRoot(conversationId: string): Promise<string | null> {
  const session = await findSessionByConversation(conversationId, { requireUnique: true });
  const learned = workspaceForChat(conversationId);
  const project = session?.projectId ? await getSessionProject(session.id) : null;
  // Different proven roots cannot be guessed away (e.g. an inherited project
  // conflicting with a managed worker's isolated checkout).
  if (learned && project && path.resolve(learned.real) !== path.resolve(project.real)) return null;
  const root = learned ?? project;
  return root && !serverRootOf(root.virtual) ? root.real : null;
}

let shared: ReturnType<typeof createCooHostApprover> | null = null;
/** The app's one approver, with the real owners wired in. */
export function cooHostApprover(): ReturnType<typeof createCooHostApprover> {
  shared ??= createCooHostApprover({
    assertAuthorized: requireMarkspanelAccess,
    company: async()=>{
      const snapshot=await getCompany();
      return {...snapshot,suggestedChatBindings:companyChatSuggestions(snapshot,await indexedSessions(),true)};
    },
    authoritySnapshot:companyAuthoritySnapshot,
    audit: entry => mutateCompany('cooHostAudit', entry),
    card: conversationId => approvalCardView(conversationId),
    answer: (conversationId, cardId, valid) => requestApprovalAnswer(conversationId, cardId, 'allow', Date.now(),valid),
    identityRevision:sessionIdentityRevision,
    status: (conversationId, cardId) => approvalDecisionStatus(conversationId, cardId),
    withdraw: withdrawApprovalAnswer,
    wake: wakeApprovalConversation,
    session: async conversationId => (await findSessionByConversation(conversationId, { requireUnique: true }))?.id ?? null,
    workspace: cooWorkspaceRoot,
    notify: (title, excerpt, dedupeKey, approval) => void queueOutboundNotice({ event: 'approval-pending', title, project: 'Chat Marks', excerpt, dedupeKey,
      ...(approval ? { approvals: [approval] } : {}) })
      .catch(() => undefined),
    redact: redactSecretText,
    log: logInfo
  });
  return shared;
}

/** Every chat whose card stands now, for a policy that was just switched on. */
export async function sweepCooHostApprovals(): Promise<void> {
  const approver = cooHostApprover();
  await Promise.all(approvalWaitingChats().map(conversationId => approver.consider(conversationId)));
}
