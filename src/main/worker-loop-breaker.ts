/** Process-local diagnostics and one-shot trip state for terminal worker tool loops. */
export const WORKER_LOOP_BREAKER_THRESHOLD = 3;
const MAX_TRACKED_WORKERS = 2_000;

export interface WorkerLoopIdentity {
  conversationId: string;
  workerId: string;
  runId: string;
}

export interface WorkerLoopRejection extends WorkerLoopIdentity {
  total: number;
  consecutive: number;
  tripped: boolean;
}

const counts = new Map<string, WorkerLoopRejection>();

/** Counts only exact WORKER_ENDED refusals; `tripped` is true on the threshold edge once. */
export function recordWorkerEndedRejection(identity: WorkerLoopIdentity): WorkerLoopRejection {
  const previous = counts.get(identity.conversationId);
  const total = (previous?.total ?? 0) + 1;
  const consecutive = (previous?.consecutive ?? 0) + 1;
  const tripped = !previous?.tripped && consecutive >= WORKER_LOOP_BREAKER_THRESHOLD;
  const entry = { ...identity, total, consecutive, tripped: previous?.tripped === true || consecutive >= WORKER_LOOP_BREAKER_THRESHOLD };
  counts.delete(identity.conversationId);
  counts.set(identity.conversationId, entry);
  while (counts.size > MAX_TRACKED_WORKERS) counts.delete(counts.keys().next().value!);
  return { ...entry, tripped };
}

/** Any other result breaks the refusal streak, but keeps aggregate diagnostics and a tripped latch. */
export function resetWorkerEndedRejections(conversationId: string | null | undefined): void {
  if (!conversationId) return;
  const previous = counts.get(conversationId);
  if (!previous || previous.consecutive === 0) return;
  counts.set(conversationId, { ...previous, consecutive: 0 });
}

/** Aggregate retained for the current process so Empresa can show active circuit incidents. */
export function workerLoopRejectionDiagnostics(): { total: number; tripped: number; workers: WorkerLoopRejection[] } {
  const workers = [...counts.values()].map(entry => ({ ...entry }));
  return { total: workers.reduce((sum, entry) => sum + entry.total, 0),
    tripped: workers.filter(entry => entry.tripped).length, workers };
}

export function clearWorkerLoopRejections(): void {
  counts.clear();
}
