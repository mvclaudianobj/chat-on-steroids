/**
 * Account migration: one local session whose ChatGPT chat belongs to another signed-in account.
 *
 * ChatGPT conversations never move between accounts. When the browser is signed in to another
 * account, the session's current chat answers its history request with "not found", and every
 * queued message, worker family and Company seat bound to it stops. The app then continues the
 * same local session in a new chat of the current account through Compact & Resume, with a brief
 * it assembles from its own durable history (the old chat cannot be asked to write one).
 *
 * Pure helpers shared by main (decisions, model choice, brief size) and the renderer (notice text).
 */
import type { ChatModelOption } from './chat-models.js';
import { resolveChatModel } from './chat-models.js';
import type { ReasoningEffort } from './session.js';

/** Timeline rows the migration writes carry this progress id prefix, followed by the record id. */
export const ACCOUNT_MIGRATION_PROGRESS_PREFIX = 'account-migration:';

/** Brief budget (characters) when the destination account offers the source model. */
export const MIGRATION_BRIEF_FULL_CHARS = 90_000;
/** Brief budget when the account offers less (another model, or a catalog not read yet). */
export const MIGRATION_BRIEF_COMPACT_CHARS = 32_000;

export type MigrationSelection = { model: string | null; reasoningEffort: ReasoningEffort | null };
export type MigrationModelChoice = MigrationSelection & { changed: boolean };

/**
 * Durable identity shared by one account-migration record and its continuation WAL entry.
 * `owner` is the logical session id; `target` is a fresh destination-attempt id allocated
 * before the continuation is opened. The actual destination conversation id is the
 * continuation's `to` field and is checked separately at commit/recovery.
 */
export interface AccountMigrationCorrelation {
  migrationId: string;
  owner: string;
  type: 'account-migration';
  origin: string;
  target: string;
  epoch: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isAccountMigrationCorrelation(value: unknown): value is AccountMigrationCorrelation {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.migrationId === 'string' && UUID_PATTERN.test(row.migrationId) &&
    typeof row.owner === 'string' && row.owner.length > 0 && row.owner.length <= 80 &&
    row.type === 'account-migration' &&
    typeof row.origin === 'string' && row.origin.length > 0 && row.origin.length <= 160 &&
    typeof row.target === 'string' && UUID_PATTERN.test(row.target) &&
    Number.isSafeInteger(row.epoch) && Number(row.epoch) > 0;
}

export function sameAccountMigrationCorrelation(
  left: AccountMigrationCorrelation | null | undefined,
  right: AccountMigrationCorrelation | null | undefined
): boolean {
  return !!left && !!right &&
    left.migrationId === right.migrationId &&
    left.owner === right.owner &&
    left.type === right.type &&
    left.origin === right.origin &&
    left.target === right.target &&
    left.epoch === right.epoch;
}

const EFFORT_RANK: Record<ReasoningEffort, number> = {
  none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6, ultra: 7, pro: 8
};

/** The offered effort nearest to the requested one, preferring the next lower level. */
export function closestEffort(offered: readonly ReasoningEffort[], requested: ReasoningEffort | null): ReasoningEffort | null {
  if (!requested || !offered.length) return null;
  if (offered.includes(requested)) return requested;
  const want = EFFORT_RANK[requested];
  const lower = offered.filter(effort => EFFORT_RANK[effort] < want).sort((a, b) => EFFORT_RANK[b] - EFFORT_RANK[a]);
  if (lower.length) return lower[0]!;
  return [...offered].sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b])[0] ?? null;
}

function modelVersion(value: string): number | null {
  const match = /(\d+)(?:[.-](\d+))?/.exec(value.toLowerCase().replace(/^gpt-?/, ''));
  if (!match) return null;
  return Number(match[2] !== undefined ? `${match[1]}.${match[2]}` : match[1]);
}
function modelLane(value: string): string {
  const lane = /\b(pro|thinking|instant|mini|sol|astra)\b/.exec(value.toLowerCase().replace(/[-_.]/g, ' '));
  return lane?.[1] ?? '';
}

/**
 * The model a migrated chat asks the current account for: the source's when offered, otherwise
 * the closest offered one (same generation first, then the nearest older, then the nearest newer,
 * same lane breaking ties). An empty catalog yields ChatGPT's current selection. Never refuses:
 * a model the account lacks must not fail the migration.
 */
export function closestOfferedModel(models: readonly ChatModelOption[], requested: MigrationSelection | null | undefined): MigrationModelChoice {
  if (!requested?.model) return { model: null, reasoningEffort: null, changed: false };
  if (!models.length) return { model: null, reasoningEffort: null, changed: true };
  const exact = resolveChatModel([...models], requested.model);
  if (exact) {
    const effort = closestEffort(exact.efforts, requested.reasoningEffort);
    return { model: requested.model, reasoningEffort: effort, changed: effort !== requested.reasoningEffort };
  }
  const want = modelVersion(requested.model);
  const lane = modelLane(requested.model);
  let best: { option: ChatModelOption; score: number } | null = null;
  for (const option of models) {
    const version = modelVersion(option.label) ?? modelVersion(option.id);
    let score = 1000;
    if (want !== null && version !== null) score = version <= want ? want - version : 100 + (version - want);
    if (lane && modelLane(`${option.id} ${option.label}`) !== lane) score += 0.5;
    if (!best || score < best.score) best = { option, score };
  }
  const chosen = best!.option;
  return { model: chosen.id, reasoningEffort: closestEffort(chosen.efforts, requested.reasoningEffort), changed: true };
}

/** Bounded brief: keep the beginning (original task) and the end (latest state). */
export function fitBrief(text: string, limit: number): { text: string; shortened: boolean } {
  if (text.length <= limit) return { text, shortened: false };
  const marker = '\n\n[Middle of the brief cut to fit the current ChatGPT account; the full history stays in Chat Marks.]\n\n';
  const room = Math.max(0, limit - marker.length);
  const head = Math.floor(room * 0.45);
  return { text: `${text.slice(0, head)}${marker}${text.slice(text.length - (room - head))}`, shortened: true };
}

export type AccountMigrationNoticeState = 'offered' | 'waiting' | 'migrating' | 'committed' | 'failed' | 'worker' | 'blocked';
export interface AccountMigrationNotice {
  state: AccountMigrationNoticeState;
  model?: { from: string; to: string | null };
  shortened?: boolean;
  reason?: string;
}

/** English source sentences; the renderer translates each one (src/renderer/account-migration-text.ts). */
export const ACCOUNT_MIGRATION_SENTENCES: Readonly<Record<AccountMigrationNoticeState, string>> = {
  offered: 'This chat belongs to another ChatGPT account, so it cannot continue here. Continue in this account moves its work to a new chat.',
  waiting: 'This chat belongs to another ChatGPT account. Its work moves to a new chat in this account once the running work stops.',
  migrating: 'This chat belongs to another ChatGPT account. Chat Marks is moving its work to a new chat in this account.',
  committed: 'Continued in a new chat of the current ChatGPT account. Carried over: a summary of the history, the project, queued messages and the Company seat. Not carried over: files attached in the earlier chat and ChatGPT’s own memory of it.',
  failed: 'Moving this chat to the current ChatGPT account did not finish.',
  blocked: 'This chat is pending manual review. Chat Marks cannot verify the original and destination accounts, so continuing here is blocked.',
  worker: 'This worker chat belongs to another ChatGPT account. Its main chat starts a new worker when it needs one.'
};
export const ACCOUNT_MIGRATION_CURRENT_SELECTION = 'ChatGPT’s current selection';
const MODEL_PART = / Model changed: (.{1,80}?) → (.{1,80}?)\.(?= |$)/;
const SHORTENED_PART = ' The summary was shortened to fit this account.';
const REASON_PART = / Reason: (.{1,300})$/;

export function accountMigrationNoticeText(notice: AccountMigrationNotice): string {
  let text = ACCOUNT_MIGRATION_SENTENCES[notice.state];
  if (notice.model) text += ` Model changed: ${notice.model.from} → ${notice.model.to ?? ACCOUNT_MIGRATION_CURRENT_SELECTION}.`;
  if (notice.shortened) text += SHORTENED_PART;
  if (notice.reason) text += ` Reason: ${notice.reason.replace(/\s+/g, ' ').trim().slice(0, 300)}`;
  return text;
}

export function parseAccountMigrationNotice(text: string): AccountMigrationNotice | null {
  const state = (Object.keys(ACCOUNT_MIGRATION_SENTENCES) as AccountMigrationNoticeState[])
    .find(key => text.startsWith(ACCOUNT_MIGRATION_SENTENCES[key]));
  if (!state) return null;
  const rest = text.slice(ACCOUNT_MIGRATION_SENTENCES[state].length);
  const notice: AccountMigrationNotice = { state };
  const model = MODEL_PART.exec(rest);
  if (model) notice.model = { from: model[1]!, to: model[2] === ACCOUNT_MIGRATION_CURRENT_SELECTION ? null : model[2]! };
  if (rest.includes(SHORTENED_PART)) notice.shortened = true;
  const reason = REASON_PART.exec(rest);
  if (reason) notice.reason = reason[1]!;
  return notice;
}
