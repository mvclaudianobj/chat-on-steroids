/**
 * Reconciles finished worker sessions even after a restart. The broker's finish event is a
 * useful fast path, but not an enduring clock: workers that finished before startup or while
 * their owner tab was absent otherwise never appear in the local archived list.
 */
import { completedIdleWorkerAssignments } from './agents.js';
import { getConfig } from './config.js';
import { logInfo, logWarn } from './logger.js';
import { archiveSessionLocally } from './session/local-archive.js';
import { findSessionByConversation } from './session/store.js';
import { queueWorkerArchives, workerArchiveFinishDelayMs } from './worker-archive.js';

type Worker = { conversationId: string; completedAt: number };
type Session = { id: string; archivedAt?: number; activeTurnId?: string | null; origin?: { kind?: string } | null };
export type FinishedWorkerArchiveReport = { eligible: number; archived: number; pending: number };
type Sweep = {
  now: number;
  delayMs: number;
  candidates: readonly Worker[];
  find: (conversationId: string) => Promise<Session | null>;
  archive: (sessionId: string) => Promise<unknown>;
  queue: (conversationId: string, explicit: boolean) => void;
  log: (message: string) => void;
  warn: (message: string) => void;
  manual?: boolean;
};

/** One safe, finite pass; archiving itself rechecks ownership, activity and pending approvals. */
export async function sweepCompletedWorkerChats(options: Sweep): Promise<FinishedWorkerArchiveReport> {
  const report: FinishedWorkerArchiveReport = { eligible: 0, archived: 0, pending: 0 };
  const seen = new Set<string>();
  for (const worker of options.candidates) {
    if (seen.has(worker.conversationId)) continue;
    seen.add(worker.conversationId);
    if (!Number.isFinite(worker.completedAt) || worker.completedAt <= 0 ||
        worker.completedAt + (options.manual ? 0 : options.delayMs) > options.now) continue;
    try {
      const session = await options.find(worker.conversationId);
      if (!session || session.origin?.kind !== 'worker' || session.archivedAt || session.activeTurnId) continue;
      report.eligible++;
      await options.archive(session.id); // Authoritative guard handles changes during await.
      options.queue(worker.conversationId, options.manual === true);
      options.log(`worker archive: locally archived ${worker.conversationId}`);
      report.archived++;
    } catch (error) {
      report.pending++;
      options.warn(`worker archive: could not archive ${worker.conversationId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return report;
}

let sweeping: Promise<FinishedWorkerArchiveReport> | null = null;
const loggedFailures = new Map<string, number>();
const FAILURE_LOG_COOLDOWN_MS = 5 * 60_000;

/** Automatic from startup and a periodic timer, or explicitly requested in Company. */
export function runCompletedWorkerArchiveSweep(manual = false): Promise<FinishedWorkerArchiveReport> {
  // Do not claim "zero archived" for a manual request while the automatic sweep is still
  // running. Wait and retry the manual action using fresh broker/session state.
  if (sweeping) return manual ? sweeping.then(() => runCompletedWorkerArchiveSweep(true)) : sweeping;
  if (!manual && getConfig().multiAgent.archiveWorkerChats !== true)
    return Promise.resolve({ eligible: 0, archived: 0, pending: 0 });
  const work = performCompletedWorkerArchiveSweep(manual);
  const tracked = work.finally(() => { if (sweeping === tracked) sweeping = null; });
  sweeping = tracked;
  return tracked;
}

async function performCompletedWorkerArchiveSweep(manual: boolean): Promise<FinishedWorkerArchiveReport> {
  const now = Date.now();
  return sweepCompletedWorkerChats({
      now, manual, delayMs: workerArchiveFinishDelayMs(),
      candidates: completedIdleWorkerAssignments(),
      find: conversationId => findSessionByConversation(conversationId, { requireUnique: true }),
      archive: id => archiveSessionLocally(id, true),
      queue: (id, explicit) => queueWorkerArchives([id], Date.now(), 0, explicit),
      log: logInfo,
      warn: message => {
        const id = message.match(/[0-9a-f]{8}-[0-9a-f-]{27,}/)?.[0] ?? message;
        if (manual || now - (loggedFailures.get(id) ?? 0) >= FAILURE_LOG_COOLDOWN_MS) {
          loggedFailures.set(id, now);
          logWarn(message);
        }
      }
  });
}
