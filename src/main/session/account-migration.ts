/**
 * Account migration (ACCOUNT-SWITCH-CONTEXT-MIGRATION, first slice).
 *
 * A history 404/403 is a hint, not evidence of which account owns a conversation. Stage 1
 * holds the migration pending manual review until the host can authenticate both the
 * historical source and the current destination at the irreversible send boundary.
 *
 * Owner of: the per-(session, source chat) migration record and its idempotency, the decision
 * (blocked for every non-worker chat until a verifiable principal exists), the durable
 * review intent, and strict correlation of any already persisted legacy continuation.
 * Not owner of: the shared session-admission fence, the continuation transaction, the brief
 * transport, authenticated account-principal bindings, or the browser.
 */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readDurable, writeDurableNow, writeDurableSoon } from '../durable.js';
import { logInfo, logWarn } from '../logger.js';
import type { ChatModelCatalog } from '../../shared/chat-models.js';
import { REASONING_EFFORTS, type SessionSummary } from '../../shared/session.js';
import {
  accountMigrationNoticeText,
  closestOfferedModel,
  isAccountMigrationCorrelation,
  sameAccountMigrationCorrelation,
  type AccountMigrationNotice,
  type AccountMigrationCorrelation,
  type MigrationModelChoice
} from '../../shared/account-migration.js';

export const ACCOUNT_MIGRATIONS_STATE = 'account-migrations';
/** Legacy retry interval, retained for compatibility; unknown principal never schedules it. */
export const MIGRATION_WAIT_RETRY_MS = 30_000;
const MAX_RECORDS = 200;
const MAX_ACCOUNTS = 500;

export type AccountMigrationState = 'offered' | 'waiting' | 'migrating' | 'committed' | 'failed' | 'skipped' | 'blocked';
/** How a chat is treated: moved by the app, offered to the user, or left to its prime (workers). */
export type AccountMigrationRole = 'automatic' | 'offer' | 'worker';

const selectionSchema = z.object({ model: z.string().max(120).nullable(), reasoningEffort: z.enum(REASONING_EFFORTS).nullable() }).strict();
const correlationSchema = z.object({
  migrationId: z.string().uuid(),
  owner: z.string().min(1).max(80),
  type: z.literal('account-migration'),
  origin: z.string().min(1).max(160),
  target: z.string().uuid(),
  epoch: z.number().int().positive()
}).strict();
const recordSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().min(1).max(80),
  from: z.string().min(1).max(160),
  to: z.string().max(160).nullable(),
  token: z.string().max(80).nullable(),
  /** Missing in legacy records; those records cannot adopt an uncorrelated continuation. */
  correlation: correlationSchema.nullable().default(null),
  state: z.enum(['offered', 'waiting', 'migrating', 'committed', 'failed', 'skipped', 'blocked']),
  /** No authenticated source principal or fresh destination attestation exists in Stage 1. */
  principalStatus: z.literal('unknown').default('unknown'),
  /** An explicit CEO review is intent only; never an authentication or send grant. */
  manualReviewRequested: z.boolean().default(false),
  automatic: z.boolean(),
  signal: z.string().max(40),
  /** Fingerprint of the account the page was signed in to; never the raw account id. */
  account: z.string().max(40).nullable(),
  requested: selectionSchema.nullable(),
  selection: selectionSchema.extend({ changed: z.boolean() }).strict().nullable(),
  shortened: z.boolean(),
  seats: z.array(z.string().max(40)).max(64),
  attempts: z.number().int().nonnegative(),
  waits: z.number().int().nonnegative(),
  createdAt: z.number(),
  updatedAt: z.number(),
  error: z.string().max(300).nullable()
}).strict();
export type AccountMigrationRecord = z.infer<typeof recordSchema>;
const snapshotSchema = z.object({
  version: z.literal(1),
  records: z.array(recordSchema).max(MAX_RECORDS),
  accounts: z.record(z.string().max(160), z.string().max(40)).default({})
}).strict();

export interface AccountMigrationEvidence {
  /** What the page saw: `not_found` (HTTP 404) or `forbidden` (HTTP 403) for the history request. */
  signal: string;
  /** A workspace-cookie hint, if any; it is not an authenticated principal or send authority. */
  account?: string | null;
}

export interface AccountMigrationContinuationRef {
  token: string;
  sessionId: string;
  from: string;
  to: string | null;
  state: 'awaiting-summary' | 'awaiting-chat' | 'claimed' | 'committing' | 'committed' | 'aborted';
  sourceSend: { state: string; messageId: string | null };
  migrationCorrelation: AccountMigrationCorrelation | null;
}

export interface AccountMigrationHooks {
  getSession(sessionId: string): Promise<SessionSummary | null>;
  findSession(conversationId: string): Promise<SessionSummary | null>;
  /** A running turn, tool call or approval card on the session's current chat. */
  busy(summary: SessionSummary): boolean;
  continuationOpen(sessionId: string): AccountMigrationContinuationRef | null;
  /** Finds only the continuation whose durable WAL carries this exact migration identity. */
  continuationForCorrelation(correlation: AccountMigrationCorrelation): AccountMigrationContinuationRef | null;
  role(summary: SessionSummary): Promise<AccountMigrationRole> | AccountMigrationRole;
  catalog(): ChatModelCatalog;
  /** Ask the current account for its model list again; the earlier list may be the old account's. */
  refreshCatalog?(): void;
  /** The app's own brief for S (objective, state, files, last exchanges, pending items, task id). */
  brief(summary: SessionSummary, compact: boolean): Promise<string>;
  /** Opens S: A → new chat through Compact & Resume and starts its resume; the continuation token. */
  open(sessionId: string, from: string, brief: string, project: string | null, correlation: AccountMigrationCorrelation): Promise<string | null>;
  notice(sessionId: string, recordId: string, text: string): Promise<void>;
  /** Moves CEO-confirmed seats of exactly (S, A) to B; the seats moved. */
  rebindSeats(sessionId: string, from: string, to: string): Promise<string[]>;
}

const records = new Map<string, AccountMigrationRecord>();
const accounts = new Map<string, string>();
let hooks: AccountMigrationHooks | null = null;

export type AccountMigrationOutcome =
  | 'ignored' | 'duplicate' | 'offered' | 'waiting' | 'migrating' | 'committed' | 'failed' | 'skipped';

const keyOf = (sessionId: string, from: string): string => `${sessionId}\u0000${from}`;
const short = (id: string | null | undefined): string => (id ?? '').slice(0, 8) || '-';

/** One-way account fingerprint: enough to tell two accounts apart, useless as an identifier. */
export function accountFingerprint(raw: string | null | undefined): string | null {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return null;
  return createHash('sha256').update(`chat-marks-account\u0000${value}`, 'utf8').digest('base64url').slice(0, 16);
}

export function configureAccountMigration(next: AccountMigrationHooks): void { hooks = next; }

function snapshot(): z.infer<typeof snapshotSchema> {
  const list = [...records.values()].sort((a, b) => a.updatedAt - b.updatedAt).slice(-MAX_RECORDS);
  return { version: 1, records: list, accounts: Object.fromEntries([...accounts].slice(-MAX_ACCOUNTS)) };
}
async function persist(): Promise<void> {
  // Block status must be durable before the caller receives an acknowledgement. An
  // uncommitted asynchronous fallback cannot be presented as a recorded CEO review.
  await writeDurableNow(ACCOUNT_MIGRATIONS_STATE, snapshot());
}

export async function restoreAccountMigrations(): Promise<void> {
  const parsed = snapshotSchema.safeParse(await readDurable(ACCOUNT_MIGRATIONS_STATE));
  if (!parsed.success) return;
  records.clear(); accounts.clear();
  for (const record of parsed.data.records) records.set(keyOf(record.sessionId, record.from), record);
  for (const [conversation, account] of Object.entries(parsed.data.accounts)) accounts.set(conversation, account);
  // Recover old pending, sent, and ambiguous WAL entries as blocked. A legacy token is
  // retained for audit, but never becomes an authorization, a brief or a retry.
  for (const record of records.values()) {
    if (record.state === 'skipped') continue;
    if (record.state === 'committed') {
      const exact = matchingContinuation(record);
      if (exact?.state === 'committed' && exact.token === record.token && exact.to === record.to) continue;
    }
    await update(record, { state: 'blocked', error: 'principal_unknown' });
    await say(record, { state: 'blocked', reason: 'principal_unknown' });
  }
}

export function accountMigrationRecords(): AccountMigrationRecord[] { return [...records.values()].map(row => ({ ...row })); }
/** Also fences legacy continuation tokens which predate the correlated migration WAL. */
export function accountMigrationPrincipalBlocked(sessionId: string, from: string): boolean {
  // All historical non-worker migration records lack a principal attestation in
  // Stage1, including snapshots whose old status was already `committed`.
  const record = records.get(keyOf(sessionId, from));
  return !!record && record.state !== 'skipped';
}
/** The account fingerprint a chat is known to belong to, when the app learnt it. */
/** True when this continuation token belongs to an account migration (any state): never a Compact & Resume. */
export function isAccountMigrationToken(token: string): boolean { return !!token && [...records.values()].some(row => row.token === token); }
export function chatAccount(conversationId: string): string | null { return accounts.get(conversationId) ?? null; }
function rememberAccount(conversationId: string, account: string | null): void {
  if (!account) return;
  accounts.delete(conversationId);
  accounts.set(conversationId, account);
  while (accounts.size > MAX_ACCOUNTS) accounts.delete(accounts.keys().next().value!);
}

function bound(): void {
  if (records.size <= MAX_RECORDS) return;
  const settled = [...records.entries()].filter(([, row]) => row.state === 'committed' || row.state === 'skipped' || row.state === 'failed')
    .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  for (const [key] of settled) { if (records.size <= MAX_RECORDS) break; records.delete(key); }
}

async function update(record: AccountMigrationRecord, patch: Partial<AccountMigrationRecord>): Promise<AccountMigrationRecord> {
  Object.assign(record, patch, { updatedAt: Date.now() });
  records.set(keyOf(record.sessionId, record.from), record);
  bound();
  await persist();
  return record;
}

function matchingContinuation(record: AccountMigrationRecord): AccountMigrationContinuationRef | null {
  if (!hooks || !isAccountMigrationCorrelation(record.correlation)) return null;
  const candidate = hooks.continuationForCorrelation(record.correlation);
  if (!candidate || candidate.sessionId !== record.sessionId || candidate.from !== record.from ||
      !sameAccountMigrationCorrelation(candidate.migrationCorrelation, record.correlation)) return null;
  return candidate;
}

async function say(record: AccountMigrationRecord, notice: AccountMigrationNotice): Promise<void> {
  try { await hooks?.notice(record.sessionId, record.id, accountMigrationNoticeText(notice)); }
  catch (err) { logWarn(`account-migration ${short(record.id)}: notice not recorded — ${err instanceof Error ? err.message : String(err)}`); }
}

function modelNotice(record: AccountMigrationRecord): AccountMigrationNotice['model'] {
  const from = record.requested?.model;
  const choice = record.selection;
  if (!from || !choice?.changed) return undefined;
  const to = choice.model ? `${choice.model}${choice.reasoningEffort ? ` · ${choice.reasoningEffort}` : ''}` : null;
  const was = `${from}${record.requested?.reasoningEffort ? ` · ${record.requested.reasoningEffort}` : ''}`;
  return was === to ? undefined : { from: was, to };
}

/**
 * ChatGPT answered "not found" (or "forbidden") for chat A's history in the signed-in account.
 * Only a session whose *current* chat is A is affected; older chats of a session already moved
 * on are history and are ignored, which also makes repeated page reports harmless.
 */
export async function noteConversationInaccessible(conversationId: string, evidence: AccountMigrationEvidence): Promise<AccountMigrationOutcome> {
  if (!hooks || !conversationId) return 'ignored';
  const session = await hooks.findSession(conversationId);
  if (!session || session.conversationId !== conversationId) {
    logInfo(`account-migration: chat ${short(conversationId)} is not found in this account but is no session's current chat; ignored`);
    return 'ignored';
  }
  const key = keyOf(session.id, conversationId);
  const account = evidence.account === undefined ? null : accountFingerprint(evidence.account);
  let record = records.get(key);
  if (record) {
    if (record.state !== 'committed' && record.state !== 'skipped') {
      if (record.state !== 'blocked' || record.error !== 'principal_unknown') {
        await update(record, { state: 'blocked', error: 'principal_unknown' });
      }
      return 'duplicate';
    }
    return 'duplicate';
  }
  const role = await hooks.role(session);
  const latest = await hooks.getSession(session.id);
  if (!latest || latest.conversationId !== conversationId) return 'ignored';
  // The role lookup is async: another report may have created this record meanwhile.
  if (records.has(key)) return 'duplicate';
  const now = Date.now();
  record = {
    id: randomUUID(), sessionId: session.id, from: conversationId, to: null, token: null,
    correlation: null,
    state: role === 'worker' ? 'skipped' : 'blocked',
    principalStatus: 'unknown', manualReviewRequested: false,
    automatic: role === 'automatic', signal: evidence.signal.slice(0, 40), account,
    requested: null, selection: null, shortened: false, seats: [], attempts: 0, waits: 0,
    createdAt: now, updatedAt: now, error: role === 'worker' ? null : 'principal_unknown'
  };
  records.set(key, record);
  bound();
  await persist();
  logInfo(`account-migration ${short(record.id)}: session ${short(session.id)} chat ${short(conversationId)} not in the signed-in account (${record.signal}, account ${account ?? 'unknown'}); ${role}`);
  if (role === 'worker') { await say(record, { state: 'worker' }); return 'skipped'; }
  await say(record, { state: 'blocked', reason: 'principal_unknown' });
  return 'waiting';
}

/** The user's "Continue in this account" for an offered (or stopped) migration. */
export async function migrateSessionAccountNow(sessionId: string): Promise<AccountMigrationOutcome> {
  if (!hooks) throw new Error('Account migration is not ready yet.');
  const session = await hooks.getSession(sessionId);
  const record = session?.conversationId ? records.get(keyOf(sessionId, session.conversationId)) : undefined;
  if (!record || record.state === 'committed' || record.state === 'skipped') throw new Error('This chat has no account move waiting.');
  await update(record, { state: 'blocked', manualReviewRequested: true, error: 'principal_unknown' });
  await say(record, { state: 'blocked', reason: 'principal_unknown' });
  return 'waiting';
}

/**
 * The model a migrated resume asks for, decided when its command is rendered (the catalog may
 * have been refreshed for the new account by then). Null for any other resume. Never fails:
 * an account without the source model gets the closest one, or ChatGPT's current selection.
 */
export function accountMigrationSelection(token: string): MigrationModelChoice | null {
  if (!token || !hooks) return null;
  const record = [...records.values()].find(row => row.token === token && row.state === 'migrating');
  if (!record) return null;
  const catalog = hooks.catalog();
  const choice = catalog.models.length ? closestOfferedModel(catalog.models, record.requested)
    : { model: null, reasoningEffort: null, changed: !!record.requested?.model };
  if (JSON.stringify(record.selection) !== JSON.stringify(choice)) {
    record.selection = choice;
    record.updatedAt = Date.now();
    writeDurableSoon(ACCOUNT_MIGRATIONS_STATE, snapshot());
    if (choice.changed) logInfo(`account-migration ${short(record.id)}: model ${record.requested?.model ?? 'unknown'} → ${choice.model ?? "ChatGPT's current selection"}`);
  }
  return choice;
}

/**
 * S: A → B landed (store `onSessionRebound`). Only a move this module opened for that same
 * session and source counts as the app's migration; only then do CEO-confirmed seats follow.
 */
export async function noteSessionRebound(sessionId: string, from: string | null, to: string): Promise<boolean> {
  if (!hooks || !from) return false;
  const record = records.get(keyOf(sessionId, from));
  if (record?.principalStatus === 'unknown') return false;
  if (!record || record.state !== 'migrating' || !record.token) return false;
  const continuation = matchingContinuation(record);
  if (!continuation || continuation.token !== record.token || continuation.sessionId !== sessionId ||
      continuation.from !== from || continuation.to !== to ||
      (continuation.state !== 'committing' && continuation.state !== 'committed')) {
    logWarn(`account-migration ${short(record.id)}: refused session rebind without the exact committed continuation correlation`);
    return false;
  }
  let seats: string[] = [];
  try { seats = await hooks.rebindSeats(sessionId, from, to); }
  catch (err) { logWarn(`account-migration ${short(record.id)}: seats not moved — ${err instanceof Error ? err.message : String(err)}`); }
  rememberAccount(to, record.account);
  await update(record, { state: 'committed', to, seats });
  logInfo(`account-migration ${short(record.id)}: session ${short(sessionId)} continues in chat ${short(to)}${seats.length ? `; seats ${seats.join(', ')} follow` : ''}`);
  const model = modelNotice(record);
  await say(record, { state: 'committed', ...(model ? { model } : {}), ...(record.shortened ? { shortened: true } : {}) });
  return true;
}

export function resetAccountMigrationsForTests(): void {
  records.clear(); accounts.clear();
  hooks = null;
}
