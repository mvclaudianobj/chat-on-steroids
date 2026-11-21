/**
 * Connects the wait manager, the app-written brief and the compaction watchdog to the app:
 * sessions, the bridge's browser actions, Company seats, the timeline. Kept apart from bridge.ts
 * (like account-migration-wiring.ts) so the decision modules stay testable with plain hooks.
 */
import { waitManager, type ProbeResult, type WaitNotice } from './wait-manager.js';
import type { RecoveryPriority } from './history-governor.js';
import { compactionWatchdog } from './compaction-guard.js';
import {
  accountMigrationBusy, adoptLocalBriefResume, chatTabObserved, historyLimitSeenSince, openLocalBriefResume,
  openWaitingChatInBackground
} from './bridge.js';
import { briefSections } from './account-migration-wiring.js';
import { durableRecoveryBrief } from './session/handoff.js';
import { continuationForSession, pendingContinuations } from './session/continuation.js';
import { findSessionByConversation, getSession } from './session/store.js';
import { recordProgress } from './session/recorder.js';
import { companyBoundPrincipal } from './company-live.js';
import { companyAuthoritySnapshot } from './company-store.js';
import type { CompanySnapshot } from '../shared/company.js';
import { agentInfoForOwnedConversation, workerPrimeOwner } from './agents.js';
import { wakeBrowserWork } from './browser-wake.js';
import { logInfo, logWarn } from './logger.js';
import { HISTORY_WAIT_PROGRESS_PREFIX, historyWaitClock, historyWaitText, type HistoryWaitNotice } from '../shared/history-wait.js';
import type { SessionSummary } from '../shared/session.js';
import { owningSlot, slotRoutingReady, slotConnection, getSlotRoutingConfig } from './slot-routing.js';

/** COO > CTO > employees > workers. A chat nobody named counts as an employee. */
export function recoveryPriorityFor(input: { principal: string | null; worker: boolean; company?: CompanySnapshot | null }): RecoveryPriority {
  if (input.worker) return 'worker';
  const held = (role: 'marks-coo' | 'marks-cto'): boolean =>
    input.principal === role || (!!input.principal && input.company?.company.roleAssignments[role]?.primary === input.principal);
  if (held('marks-coo')) return 'coo';
  if (held('marks-cto')) return 'cto';
  return 'employee';
}

function priorityOf(summary: SessionSummary): RecoveryPriority {
  const id = summary.conversationId ?? '';
  const worker = summary.origin?.kind === 'worker' || (!!id && (workerPrimeOwner(id).owned || agentInfoForOwnedConversation(id)?.role === 'worker'));
  const company = companyAuthoritySnapshot()?.snapshot ?? null;
  return recoveryPriorityFor({ principal: companyBoundPrincipal(company, summary.id), worker, company });
}

/** The app's own brief: objective, Company task, queued messages, files and the recorded evidence. */
export async function localRecoveryBrief(sessionId: string, why: string, compact = false): Promise<string> {
  const summary = await getSession(sessionId);
  if (!summary) throw new Error('The recorded session is unavailable for recovery');
  const reason = why === 'compaction-timeout'
    ? 'The model-written summary of the earlier chat did not arrive in time.'
    : why === 'manual-recreate'
      ? 'The previous continuation did not open its replacement chat. This is a fresh attempt from durable local evidence; verify what really completed.'
    : 'ChatGPT limited access to the history of the earlier chat, so it cannot be asked for a summary.';
  const lines = ['## CONTINUATION IN A NEW CHAT',
    `${reason} This new chat continues the SAME Chat Marks session: same project, history, queue, workers and Company seat. ` +
    'Do not restart the task; resume from the latest state below and verify it in the repository first.'];
  return durableRecoveryBrief(sessionId, {
    heading: 'RECOVERY BRIEF — assembled by Chat Marks from the durable session history.\n' +
      'This is a bounded extraction of durable evidence, not a claim that all work succeeded. ' +
      'Continue the latest unfinished user request; inspect the repository and logs for anything omitted.\n\n',
    extra: await briefSections(summary, lines),
    files: true,
    scale: compact ? 0.3 : 1
  });
}

/** One progress row per wait episode, updated in place as the wait moves on. */
const progressIds = new Map<string, string>();
async function say(sessionId: string, notice: WaitNotice): Promise<void> {
  let state: HistoryWaitNotice | null = null;
  if (notice.kind === 'waiting') state = { state: 'waiting', time: historyWaitClock(notice.until) };
  else if (notice.kind === 'resumed') state = { state: 'resumed' };
  else if (notice.kind === 'fast-path') state = { state: 'fast-path' };
  else if (notice.kind === 'fast-path-failed') state = { state: 'fast-path-failed' };
  if (!state) return;
  let id = progressIds.get(sessionId);
  if (!id || notice.kind === 'waiting') { id = `${HISTORY_WAIT_PROGRESS_PREFIX}${Date.now()}`; progressIds.set(sessionId, id); }
  await recordProgress(sessionId, id, historyWaitText(state));
  if (notice.kind !== 'waiting' && notice.kind !== 'fast-path-failed') progressIds.delete(sessionId);
}

export interface ProbeDeps {
  tabOpen(conversationId: string): boolean;
  limitSeen(conversationId: string, since: number): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
  openTimeoutMs?: number;
  settleMs?: number;
  stepMs?: number;
}

/**
 * Cheap probe: no extra request of ours. The page opened in the background does its one normal
 * history read; we only watch whether the tab appeared and whether a fresh limit notice follows.
 */
export async function probeByObservation(deps: ProbeDeps, conversationId: string, since: number): Promise<ProbeResult> {
  const step = deps.stepMs ?? 2_000;
  const openBy = deps.now() + (deps.openTimeoutMs ?? 60_000);
  while (!deps.tabOpen(conversationId)) {
    if (deps.limitSeen(conversationId, since)) return 'limited';
    if (deps.now() >= openBy) return 'missing';
    await deps.sleep(step);
  }
  const settleBy = deps.now() + (deps.settleMs ?? 20_000);
  while (deps.now() < settleBy) {
    if (deps.limitSeen(conversationId, since)) return 'limited';
    await deps.sleep(step);
  }
  return deps.limitSeen(conversationId, since) ? 'limited' : 'ok';
}

/** The fast path's one decision, with the app's hooks injected. */
export interface FastPathDeps {
  getSession(sessionId: string): Promise<SessionSummary | null>;
  busy(summary: SessionSummary): boolean;
  open(sessionId: string): ReturnType<typeof continuationForSession>;
  brief(sessionId: string, why: string): Promise<string>;
  openNew(sessionId: string, from: string, brief: string, project: string | null): Promise<string | null>;
  adopt(sessionId: string, token: string, brief: string): Promise<boolean>;
}

export async function continueInNewChat(deps: FastPathDeps, sessionId: string, from: string, why: string): Promise<boolean | 'busy'> {
  const summary = await deps.getSession(sessionId);
  if (!summary || summary.conversationId !== from) return false;
  if (deps.busy(summary)) return 'busy';
  // One logical entry: a continuation already open for the session (Compact & Resume, the
  // community's "continue from the last summary") owns it. It takes the app's brief if it still
  // waits for one, otherwise it is already moving and nothing more is opened.
  const open = deps.open(sessionId);
  if (open) {
    if (open.from !== from) return false;
    if (open.state === 'awaiting-summary' && !open.handoffId) return deps.adopt(sessionId, open.token, await deps.brief(sessionId, why));
    return true;
  }
  const brief = await deps.brief(sessionId, why);
  return !!await deps.openNew(sessionId, from, brief, summary.projectId ?? null);
}

let watchdogTimer: ReturnType<typeof setInterval> | null = null;
const WATCHDOG_EVERY_MS = 30_000;

export async function installRecovery(): Promise<void> {
  if (process.env['CHAT_MARKS_NO_HISTORY_WAIT'] === '1') return;
  const fast: FastPathDeps = {
    getSession, busy: accountMigrationBusy, open: continuationForSession,
    brief: (id, why) => localRecoveryBrief(id, why),
    openNew: openLocalBriefResume, adopt: adoptLocalBriefResume
  };
  waitManager.configure({
    current: async (sessionId, conversationId) => (await getSession(sessionId))?.conversationId === conversationId,
    slotAvailable: async (sessionId, slot) => (await owningSlot(sessionId)) === slot &&
      (!slotRoutingReady() || slotConnection(slot).state === 'connected'),
    slotHistoryBudgetPerMinute: slot => slotRoutingReady()
      ? getSlotRoutingConfig(slot)?.historyReadBudgetPerMinute ?? null
      : undefined,
    // The tab policy releases the tab of every waiting chat on the browser's next status poll.
    closeTab: async () => undefined,
    openBackground: async (conversationId, entry) =>
      openWaitingChatInBackground(conversationId, entry.sessionId, entry.wakeAt, entry.slot),
    probe: (conversationId, since) => probeByObservation({
      tabOpen: chatTabObserved, limitSeen: historyLimitSeenSince, now: Date.now,
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms))
    }, conversationId, since),
    resume: async () => { wakeBrowserWork(); },
    fastPath: (sessionId, from, why) => continueInNewChat(fast, sessionId, from, why),
    notice: say
  });
  waitManager.onLimit((conversationId, until) => {
    void (async () => {
      const summary = await findSessionByConversation(conversationId, { requireUnique: true });
      if (!summary || summary.conversationId !== conversationId || summary.endedAt !== null || summary.archivedAt) return;
      const slot = await owningSlot(summary.id);
      if (!slot) return;
      await waitManager.enterWait({ sessionId: summary.id, slot, conversationId, retryAfter: until, reason: 'history-limit', priority: priorityOf(summary) });
    })().catch(err => logWarn(`recovery: could not start the wait of ${conversationId} — ${err instanceof Error ? err.message : String(err)}`));
  });
  await waitManager.restore();
  if (!watchdogTimer) {
    watchdogTimer = setInterval(() => {
      void compactionWatchdog({
        pending: () => pendingContinuations().map(entry => ({
          token: entry.token, sessionId: entry.sessionId, from: entry.from, state: entry.state, handoffId: entry.handoffId,
          askedAt: entry.askedAt, openedAt: entry.openedAt, pro: entry.requestedModel?.reasoningEffort === 'pro'
        })),
        brief: sessionId => localRecoveryBrief(sessionId, 'compaction-timeout'),
        adopt: adoptLocalBriefResume,
        log: logInfo
      });
    }, WATCHDOG_EVERY_MS);
    watchdogTimer.unref?.();
  }
}

export function stopRecovery(): void {
  waitManager.stop();
  if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
}

/** The "continue now in a new chat" button. */
export async function continueWaitingChatNow(sessionId: string): Promise<boolean> {
  return waitManager.continueNow(sessionId);
}
