/** Commit-only cleanup for a single recreated Compact & Resume successor. */
import { onSessionRebound, getSession } from './session/store.js';
import { continuationByToken, continuationForSession, recreationSourceQuiet, snapshotContinuations } from './session/continuation.js';
import { mutateCompany } from './company-store.js';
import { queueWorkerArchives, workerArchiveWritten } from './worker-archive.js';
import { liveConversations, recordNote } from './session/recorder.js';
import { logWarn } from './logger.js';

let unsubscribe: (() => void) | null = null;
const pending = new Set<string>();

type RecreatedTicket = NonNullable<ReturnType<typeof continuationByToken>>;

async function finishRecreation(ticket: RecreatedTicket): Promise<void> {
  const { sessionId, from, to } = ticket;
  if (!ticket.recreatedFrom || !to || (ticket.state !== 'committing' && ticket.state !== 'committed')) return;
  const session = await getSession(sessionId);
  // Only the exact durable A -> B handoff may grant this cleanup. A later B -> C
  // rebind must not inherit an old pending provider archive authorization.
  if (session?.conversationId !== to || session.archivedAt ||
      session.lastCommittedResumeHandoffId !== ticket.handoffId) return;
  const original = continuationByToken(ticket.recreatedFrom);
  if (!original?.handoffId || original.sessionId !== sessionId || original.from !== from) return;
  try {
    await mutateCompany('resumeRebind', { sessionId, from, to });
  } catch (error) {
    logWarn(`resume recreation: Company chair binding requires repair for ${sessionId}: ${String(error)}`);
    await recordNote(sessionId, '[PENDENTE] Vínculo da cadeira requer revisão após recriação.');
  }
  try {
    await recordNote(sessionId, `[ARQUIVO ANTERIOR PENDENTE] Chat ${from}: confira eventuais mensagens não entregues.`);
    const safe = await recreationSourceQuiet(
      sessionId, from, original.handoffId, true, original.handoffId, ticket.destinationSend.messageId
    );
    const sourceLive = liveConversations().some(row =>
      row.conversationId === from && (row.generating || !!row.activeTurnId));
    if (!safe || sourceLive) {
      await recordNote(sessionId, '[ARQUIVO PENDENTE] O chat anterior teve atividade após o briefing; arquivamento automático recusado.');
      return;
    }
    // The fenced sourceKey is stable over replays and crashes: the provider
    // ledger refuses a duplicate PATCH for the same generation.
    queueWorkerArchives([from], Date.now(), 0, true, `resume:${ticket.token}:archive`);
    await workerArchiveWritten();
  } catch (error) {
    logWarn(`resume recreation: provider archive remains pending for ${from}: ${String(error)}`);
    await recordNote(sessionId, `[ARQUIVO PENDENTE] Não foi possível registrar o arquivamento remoto de ${from}.`);
  }
}

function queueRecreatedCleanup(ticket: RecreatedTicket): Promise<void> {
  if (pending.has(ticket.token)) return Promise.resolve();
  pending.add(ticket.token);
  return finishRecreation(ticket).catch(error =>
    logWarn(`resume recreation: post-commit cleanup ${ticket.sessionId}: ${String(error)}`)
  ).finally(() => { pending.delete(ticket.token); });
}

/** Reconcile a rebind committed before a crash interrupted its asynchronous cleanup. */
export async function reconcileResumeRecreationLifecycle(): Promise<void> {
  for (const entry of snapshotContinuations().entries) {
    if (entry.state !== 'committed' || !entry.recreatedFrom) continue;
    const ticket = continuationByToken(entry.token);
    if (ticket) await queueRecreatedCleanup(ticket);
  }
}

export function installResumeRecreationLifecycle(): void {
  unsubscribe?.();
  unsubscribe = onSessionRebound((sessionId, from, to) => {
    if (!from) return;
    const ticket = continuationForSession(sessionId);
    if (!ticket?.recreatedFrom || ticket.from !== from || ticket.to !== to) return;
    // Rebind holds the session's serialized metadata writer. Never await a
    // session note from inside its rebound observer: that would deadlock it.
    void Promise.resolve().then(() => queueRecreatedCleanup(ticket));
  });
}
