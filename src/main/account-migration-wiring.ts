/**
 * Connects session/account-migration.ts to the app: sessions, Company seats, Goal/Loop, the
 * broker, the model catalog and the bridge's resume transport. Kept apart from bridge.ts so the
 * decision module stays testable with plain hooks.
 */
import { configureAccountMigration, noteSessionRebound, restoreAccountMigrations, type AccountMigrationRole } from './session/account-migration.js';
import { accountMigrationBusy, openAccountMigrationResume } from './bridge.js';
import { findSessionByConversation, getSession, onSessionRebound } from './session/store.js';
import { recordProgress } from './session/recorder.js';
import { durableRecoveryBrief } from './session/handoff.js';
import {
  accountMigrationContinuationForCorrelation,
  accountMigrationContinuationForSession
} from './session/continuation.js';
import { mixedTransitionOpen } from './mixed-mode/runtime.js';
import { listInputs } from './session/input.js';
import { getChatModels, requestChatModels } from './chat-models.js';
import { goalObjectiveFor } from './goal.js';
import { workerPrimeOwner } from './agents.js';
import { companyAuthoritySnapshot, getCompany, mutateCompany } from './company-store.js';
import { companyBoundPrincipal } from './company-live.js';
import { logWarn } from './logger.js';
import { ACCOUNT_MIGRATION_PROGRESS_PREFIX } from '../shared/account-migration.js';
import type { SessionSummary } from '../shared/session.js';
import type { CompanySnapshot } from '../shared/company.js';

/** Company seat or role the chat is bound to by the CEO's persisted binding; its title is never consulted. */
function companyPrincipal(summary: SessionSummary, company: CompanySnapshot | null): string | null {
  return companyBoundPrincipal(company, summary.id);
}

/**
 * Every chat moves by itself (CEO, 2026-11-02): a chat ChatGPT no longer finds cannot continue,
 * and the app holds the brief. Broker workers are the one exception: they belong to their prime,
 * which moves with its fleet and starts new workers when it needs them.
 */
export function accountMigrationRole(summary: SessionSummary, _company: CompanySnapshot | null): AccountMigrationRole {
  const id = summary.conversationId ?? '';
  if (summary.origin?.kind === 'worker' || (id && workerPrimeOwner(id).owned)) return 'worker';
  return 'automatic';
}

async function companyNow(): Promise<CompanySnapshot | null> {
  const held = companyAuthoritySnapshot()?.snapshot;
  if (held) return held;
  try { return await getCompany(); } catch { return null; }
}

/** Objective, queued messages, Company task and the migration context, ahead of the evidence. */
async function migrationExtra(summary: SessionSummary): Promise<string> {
  const lines: string[] = ['## ACCOUNT MIGRATION'];
  lines.push('The earlier ChatGPT chat of this work belongs to another ChatGPT account and cannot be opened here. ' +
    'This new chat continues the SAME Chat Marks session: same project, history, queue, workers and Company seat. ' +
    'Do not restart the task; resume from the latest state below and verify it in the repository first.');
  return briefSections(summary, lines);
}

/** Shared by every app-written brief (account migration, history wait fast path, compaction fallback). */
export async function briefSections(summary: SessionSummary, lines: string[]): Promise<string> {
  const from = summary.conversationId ?? '';
  const objective = from ? goalObjectiveFor(from).trim() : '';
  if (objective) lines.push(`\n## OBJECTIVE (Goal/Loop)\n${objective.slice(0, 4000)}`);
  const company = await companyNow();
  const principal = companyPrincipal(summary, company);
  if (principal) {
    const open = (company?.requests ?? []).filter(row => row.seat === principal && row.status !== 'done').slice(0, 12);
    lines.push(`\n## COMPANY\nSeat/role: ${principal}.` + (open.length
      ? `\nOpen tasks: ${open.map(row => `${row.id} "${row.title}" (${row.status})`).join('; ')}`
      : ''));
  }
  try {
    const queued = (await listInputs()).filter(row => row.sessionId === summary.id && row.state === 'queued').slice(0, 20);
    if (queued.length) {
      lines.push(`\n## PENDING QUEUED MESSAGES (they stay queued and are delivered here later; do not do them twice)\n` +
        queued.map((row, index) => `${index + 1}. ${row.text.replace(/\s+/g, ' ').slice(0, 600)}`).join('\n'));
    }
  } catch (err) { logWarn(`account-migration: queued inputs unreadable — ${err instanceof Error ? err.message : String(err)}`); }
  return lines.join('\n');
}

export async function installAccountMigration(): Promise<void> {
  configureAccountMigration({
    getSession,
    findSession: conversationId => findSessionByConversation(conversationId, { requireUnique: true }),
    busy: summary => accountMigrationBusy(summary) || mixedTransitionOpen(summary.id),
    continuationOpen: accountMigrationContinuationForSession,
    continuationForCorrelation: accountMigrationContinuationForCorrelation,
    role: async summary => accountMigrationRole(summary, await companyNow()),
    catalog: getChatModels,
    refreshCatalog: () => { requestChatModels(false); },
    brief: async (summary, compact) => durableRecoveryBrief(summary.id, {
      heading: 'ACCOUNT MIGRATION BRIEF — assembled by Chat Marks from the durable session history.\n' +
        'The ChatGPT account changed, and the earlier chat of this session belongs to the other account. ' +
        'This is a bounded extraction of durable evidence, not a claim that all work succeeded. ' +
        'Continue the latest unfinished user request; inspect the repository and logs for anything omitted.\n\n',
      extra: await migrationExtra(summary),
      files: true,
      scale: compact ? 0.3 : 1
    }),
    open: (sessionId, from, brief, project, correlation) =>
      openAccountMigrationResume(sessionId, from, brief, project, correlation),
    notice: async (sessionId, recordId, text) => {
      await recordProgress(sessionId, `${ACCOUNT_MIGRATION_PROGRESS_PREFIX}${recordId}`, text);
    },
    rebindSeats: async (sessionId, from, to) => {
      const after = await mutateCompany('accountMigrationRebind', { sessionId, from, to });
      return Object.entries(after.confirmedChatBindings)
        .filter(([, binding]) => binding.sessionId === sessionId && binding.conversationId === to).map(([seat]) => seat);
    }
  });
  await restoreAccountMigrations();
  onSessionRebound((sessionId, from, to) => noteSessionRebound(sessionId, from, to).then(() => undefined));
}
