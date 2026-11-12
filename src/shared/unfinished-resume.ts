import type { SessionSummary } from './session.js';
import { isApiConversationId } from './api-chat.js';
import { workerReportedFinish } from './session-activity.js';

export type ResumeReason = 'interrupted' | 'pending-input' | 'recovery-stopped' | 'resume-failed' | 'resume-pending' | 'history-wait';
export interface UnfinishedResumeRow {
  id: string; title: string; task: string; stoppedAt: number; reason: ResumeReason;
  waitUntil: number | null; retry: boolean; recreate: boolean;
  pickup?: { state: 'waiting' | 'offered' | 'claimed'; route: 'extension' | 'browser-opener'; host?: 'cos' | 'browser' | 'unknown'; version?: string; build?: string | null };
}
export interface ResumeSignals {
  waiting?: ReadonlyMap<string, number>;
  pending?: ReadonlySet<string>;
  stopped?: ReadonlySet<string>;
  /** From the existing durable Compact & Resume transaction, not from chat title text. */
  jobs?: ReadonlyMap<string, { stage: string; canRetry?: boolean; canRecreate?: boolean; destinationUnsent?: boolean; pickup?: UnfinishedResumeRow['pickup'] }>;
  objectives?: ReadonlyMap<string, string>;
}

/** Only unfinished, non-archived web sessions. Never turn an old successful answer into work. */
export function unfinishedResumeRows(sessions: readonly SessionSummary[], signals: ResumeSignals = {}): UnfinishedResumeRow[] {
  const rows: UnfinishedResumeRow[] = [];
  for (const summary of sessions) {
    if (!summary.conversationId || isApiConversationId(summary.conversationId) ||
      summary.endedAt !== null || summary.archivedAt || summary.browserRecoveryDismissedAt !== undefined ||
      summary.origin?.kind === 'helper' || workerReportedFinish(summary)) continue;
    const job = signals.jobs?.get(summary.id);
    const waiting = signals.waiting?.get(summary.id);
    const pending = signals.pending?.has(summary.id);
    const stopped = signals.stopped?.has(summary.id);
    // A stored Goal objective persists even after the goal was reached. It is a
    // task label, NEVER proof that a completed turn needs to run again.
    const interrupted = summary.activeTurnId || ['interrupted', 'failed', 'stalled'].includes(summary.lastTurnOutcome ?? '');
    // A user's explicit Stop is never restarted just because the history remains on disk.
    if (!job && !pending && !stopped && !waiting && !interrupted) continue;
    const reason: ResumeReason = waiting ? 'history-wait'
      : job?.stage === 'failed' ? 'resume-failed'
      : job ? 'resume-pending'
      : stopped ? 'recovery-stopped'
      : pending ? 'pending-input' : 'interrupted';
    rows.push({
      id: summary.id,
      title: summary.title.slice(0, 160),
      task: (signals.objectives?.get(summary.id) || summary.origin?.task || summary.title).replace(/\s+/g, ' ').trim().slice(0, 220),
      stoppedAt: Math.max(summary.lastTurnEndAt ?? 0, summary.lastToolCallAt ?? 0) || summary.updatedAt,
      reason,
      waitUntil: waiting ?? null,
      retry: !!job && job.stage === 'failed' && !!job.canRetry,
      recreate: !!job && !!job.destinationUnsent && (job.canRecreate === undefined || job.canRecreate),
      ...(job?.pickup ? { pickup: job.pickup } : {})
    });
  }
  return rows.sort((a, b) => b.stoppedAt - a.stoppedAt || a.id.localeCompare(b.id)).slice(0, 200);
}

/** A bounded admission wave: other rows remain on screen for the next available tab slot. */
export async function resumeWave<T>(
  rows: readonly T[], slots: number, resume: (row: T) => Promise<void>, concurrency = 3
): Promise<{ attempted: number; succeeded: number; failures: number }> {
  const admitted = rows.slice(0, Math.max(0, Math.floor(slots)));
  let cursor = 0, succeeded = 0, failures = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor++;
      if (index >= admitted.length) return;
      try { await resume(admitted[index]!); succeeded++; } catch { failures++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), 3, admitted.length) }, worker));
  return { attempted: admitted.length, succeeded, failures };
}
