/**
 * CEO-only migrated-source archive preflight and durable execution.
 *
 * No browser/API/MCP action reaches the mutation methods. The IPC controller
 * owns a private native proof after an isTrusted click and native confirmation.
 * The archive-family WAL remains the source of truth for workers and its
 * 30-day retention/Undo; this ledger only records the CEO's decisions.
 */
import { randomUUID } from 'node:crypto';
import { getConfig } from './config.js';
import { readDurable, writeDurableNow } from './durable.js';
import { indexedSessions } from './session/store.js';
import { activeSessionId, liveConversations } from './session/recorder.js';
import { listInputs, decideMigratedArchiveInputs, type InputEntry, type MigratedArchiveInputAction } from './session/input.js';
import { archiveSessionLocally, committedOwnerFamilyArchiveReceipt } from './session/local-archive.js';
import { agentInfoForOwnedConversation, completedIdleWorkerAssignments, hasPrimeWorkerFamily,
  previewOwnedWorkerArchive, type OwnedWorkerArchiveSnapshot } from './agents.js';
import { getCompany } from './company-store.js';
import { logInfo } from './logger.js';
import { queueWorkerArchives, workerArchiveWritten } from './worker-archive.js';
import { migratedRescueEvidence, finalizeMigratedRescueArchive, type MigratedRescueEvidence } from './resume-newchat-fallback.js';
import { MIGRATED_ARCHIVE_NATIVE_PROOF } from './resume-seat-transfer-proof.js';

const KEY = 'archive-migrated-ceo';
type Decision = { id: string; sourceSessionId: string; sourceConversationId: string;
  destinationSessionId: string | null; token: string | null; at: number;
  outbox: MigratedArchiveInputAction[]; firstAnswerProved: boolean; migrationUnproven: boolean;
  phase: 'approved' | 'archived' | 'done'; archivedAt?: number };
type Ledger = { version: 1; decisions: Decision[] };

export type MigratedArchiveOffer = {
  sourceSessionId: string; sourceConversationId: string; sourceTitle: string;
  contextTokens: number; autoTokens: number; sourceUpdatedAt: number;
  destinationSessionId: string | null; destinationConversationId: string | null;
  destinationTitle: string | null; firstAnswerMessageId: string | null;
  token: string | null; stage: string | null; projectId: string | null;
  workers: Array<Pick<OwnedWorkerArchiveSnapshot, 'id' | 'runId' | 'conversationId' | 'state' |
    'pending' | 'awaitingAck' | 'completedReportId' | 'completedReportAckedAt'>>;
  outbox: Array<{ id: string; state: string; preview: string; canMove: boolean; canDiscard: boolean }>;
  principals: string[]; blockers: Array<{
    kind: 'worker' | 'outbox-uncertain' | 'destination-missing' |
      'proof-mismatch' | 'worker-origin';
    workerId?: string;
  }>; family: boolean;
  /** A prior CEO-confirmed archive committed under the family WAL before
   * the app crashed while releasing the fallback receipt. Never rerun it. */
  recoveryPending?: boolean; archivedAt?: number;
};
export type MigratedArchiveSelection = { sourceSessionId: string;
  outbox: MigratedArchiveInputAction[] };
export type MigratedArchiveResult = { sourceSessionId: string; archived: boolean;
  error?: string; partial?: boolean };

const isPending = (row: InputEntry) =>
  !['sent', 'failed', 'cancelled'].includes(row.state) ||
  (row.state === 'sent' && row.deliveredAt === undefined) ||
  (row.state === 'cancelled' && !!row.sendAuthorizedAt && row.deliveredAt === undefined);
const inFlightArchiveSources = new Set<string>();
export function migratedArchiveSourceInFlight(sessionId: string): boolean {
  return inFlightArchiveSources.has(sessionId);
}

function safeWorker(worker: OwnedWorkerArchiveSnapshot): MigratedArchiveOffer['workers'][number] {
  return { id: worker.id, runId: worker.runId, conversationId: worker.conversationId,
    state: worker.state, pending: worker.pending, awaitingAck: worker.awaitingAck,
    completedReportId: worker.completedReportId, completedReportAckedAt: worker.completedReportAckedAt };
}

export async function listMigratedArchiveOffers(): Promise<MigratedArchiveOffer[]> {
  const config = getConfig().compaction.autoTokens;
  const current = activeSessionId();
  const live = new Set(liveConversations().filter(row => row.generating || !!row.activeTurnId)
    .map(row => row.sessionId));
  const [sessions, rescues, company, receipt, recordedInputs] = await Promise.all([
    indexedSessions(), migratedRescueEvidence(), getCompany(), readDurable<Ledger>(KEY), listInputs()
  ]);
  if (company.demo) return [];
  const bySource = new Map<string, MigratedRescueEvidence>();
  for (const row of rescues) bySource.set(row.sourceSessionId, row);
  const answers = new Set(completedIdleWorkerAssignments().map(row => row.conversationId));
  const offers: MigratedArchiveOffer[] = [];
  // No provider history fetch, no journal scan; only indexed local metadata.
  for (const source of sessions) {
    const priorArchive = receipt?.version === 1 && Array.isArray(receipt.decisions)
      ? receipt.decisions.find(row => row.sourceSessionId === source.id &&
          row.sourceConversationId === source.conversationId &&
          ((row.phase === 'archived' && row.archivedAt !== undefined &&
            row.archivedAt === source.archivedAt) ||
           (row.phase === 'approved' && source.archivedAt !== undefined &&
            committedOwnerFamilyArchiveReceipt(source.id, source.conversationId!, source.archivedAt))))
      : undefined;
    if (!source.conversationId || source.origin?.kind === 'worker' ||
        (source.archivedAt && !priorArchive) || source.activeTurnId ||
        source.id === current || live.has(source.id) ||
        Date.now() - source.updatedAt < 3 * 60_000 ||
        inFlightArchiveSources.has(source.id)) continue;
    const job = bySource.get(source.id);
    if (!job && !priorArchive && !(config > 0 && source.contextTokens >= config)) continue;
    if (job && (job.sourceConversationId !== source.conversationId ||
        (source.projectId ?? null) !== job.projectId ||
        source.lastHandoffId !== job.handoffId)) continue;
    const b = job ? sessions.find(row => row.id === job.inputId &&
      (row.projectId ?? null) === job.projectId && !row.archivedAt) : null;
    const workers = previewOwnedWorkerArchive(source.conversationId);
    const blockers: MigratedArchiveOffer['blockers'] = [];
    for (const worker of workers) {
      if (!worker.conversationId || !['sleeping', 'finished'].includes(worker.state) ||
          !worker.result?.trim() || worker.silenceParked ||
          worker.pending || worker.awaitingAck ||
          !worker.completedReportId || !worker.completedReportAckedAt ||
          !answers.has(worker.conversationId))
        blockers.push({ kind: 'worker', workerId: worker.id });
    }
    // One bounded local outbox read for the WHOLE board; calling listInputs
    // once per large migrated chat would publish/read history repeatedly.
    const inputs = recordedInputs.filter(row =>
      (row.sessionId === source.id || row.deliveredSessionId === source.id ||
        row.conversationId === source.conversationId) && isPending(row));
    const outbox = inputs.map(row => {
      const clean = row.state === 'queued' && row.owner === null &&
        row.offeredAt === undefined && !row.sendAuthorizedAt && !row.deliveredAt && !row.companionInputId &&
        !row.stages?.length && !row.deliveryText && !row.finishOwner && !row.recovery &&
        row.purpose !== 'decision';
      return { id: row.id, state: row.state, preview: row.text.slice(0, 180),
        canDiscard: clean,
        canMove: clean && !!b?.conversationId && row.state === 'queued' && row.owner === null &&
          row.offeredAt === undefined && !row.branch && !row.edit };
    });
    if (outbox.some(row => !row.canDiscard && !row.canMove))
      blockers.push({ kind: 'outbox-uncertain' });
    const confirmed = Object.entries(company.confirmedChatBindings).filter(([principal, binding]) =>
      company.company.seats.includes(principal) && binding.sessionId === source.id &&
      binding.conversationId === source.conversationId).map(([principal]) => principal).sort();
    const roles = Object.entries(company.chatBindings).filter(([role, id]) =>
      company.company.roles.some(value => value === role) && id === source.id).map(([role]) => role);
    const principals = [...new Set([...confirmed, ...roles])].sort();
    // A seat with B but without firstAnswer cannot be silently transferred.
    if (job && !b) blockers.push({ kind: 'destination-missing' });
    if (job?.firstAnswerMessageId && !b?.conversationId)
      blockers.push({ kind: 'proof-mismatch' });
    if (agentInfoForOwnedConversation(source.conversationId)?.role === 'worker')
      blockers.push({ kind: 'worker-origin' });
    offers.push({
      sourceSessionId: source.id, sourceConversationId: source.conversationId,
      sourceTitle: source.title, contextTokens: source.contextTokens, autoTokens: config,
      sourceUpdatedAt: source.updatedAt, projectId: source.projectId ?? null,
      destinationSessionId: b?.id ?? null, destinationConversationId: b?.conversationId ?? null,
      destinationTitle: b?.title ?? null, firstAnswerMessageId: job?.firstAnswerMessageId ?? null,
      token: job?.token ?? null, stage: job?.stage ?? null,
      workers: workers.map(safeWorker), outbox, principals, blockers,
      family: hasPrimeWorkerFamily(source.conversationId),
      ...(priorArchive ? { recoveryPending: true, archivedAt: source.archivedAt } : {})
    });
  }
  return offers.slice(0, 48);
}

export async function authorizeMigratedArchiveSelection(selections: MigratedArchiveSelection[],
  proof: symbol): Promise<{ offers: MigratedArchiveOffer[]; selections: MigratedArchiveSelection[] }> {
  if (proof !== MIGRATED_ARCHIVE_NATIVE_PROOF || selections.length < 1 || selections.length > 16 ||
      new Set(selections.map(row => row.sourceSessionId)).size !== selections.length)
    throw new Error('Seleção de arquivo do CEO inválida');
  const offers = await listMigratedArchiveOffers();
  const approved: MigratedArchiveOffer[] = [];
  for (const choice of selections) {
    const offer = offers.find(row => row.sourceSessionId === choice.sourceSessionId);
    if (!offer || offer.blockers.length) throw new Error('Origem não está elegível, em uso ou worker ativo: ' + choice.sourceSessionId);
    if (choice.outbox.length !== offer.outbox.length ||
        new Set(choice.outbox.map(row => row.id)).size !== choice.outbox.length)
      throw new Error('Decisão do outbox incompleta ou ambígua');
    for (const row of offer.outbox) {
      const decision = choice.outbox.find(input => input.id === row.id);
      if (!decision || (decision.action === 'discard' && !row.canDiscard) ||
          (decision.action === 'move' && !row.canMove))
        throw new Error('Mensagem do outbox alterada ou não autorizada: ' + row.id);
    }
    approved.push(offer);
  }
  return { offers: approved, selections };
}

async function appendDecision(value: Decision): Promise<void> {
  const saved = await readDurable<Ledger>(KEY);
  const entries = saved?.version === 1 && Array.isArray(saved.decisions) ? saved.decisions : [];
  const found = entries.find(row => row.id === value.id);
  const next = [...entries.filter(row => row.id !== value.id), { ...found, ...value }].slice(-128);
  await writeDurableNow(KEY, { version: 1, decisions: next });
}

export async function archiveMigratedSources(approved: MigratedArchiveOffer[],
  selections: MigratedArchiveSelection[], proof: symbol,
  assertAuthorized: () => void): Promise<MigratedArchiveResult[]> {
  if (proof !== MIGRATED_ARCHIVE_NATIVE_PROOF) throw new Error('Apenas confirmação nativa do CEO');
  const results: MigratedArchiveResult[] = [];
  for (const expected of approved) {
    if (inFlightArchiveSources.has(expected.sourceSessionId)) {
      results.push({ sourceSessionId: expected.sourceSessionId, archived: false,
        error: 'Arquivo desta origem já está em andamento' });
      continue;
    }
    let ownedLock = false;
    const choice = selections.find(row => row.sourceSessionId === expected.sourceSessionId)!;
    let altered = false;
    try {
      assertAuthorized();
      const fresh = await authorizeMigratedArchiveSelection([choice], proof);
      assertAuthorized();
      if (JSON.stringify(fresh.offers[0]) !== JSON.stringify(expected))
        throw new Error('Origem/destino/workers/outbox alterados durante o diálogo');
      if (inFlightArchiveSources.has(expected.sourceSessionId))
        throw new Error('Arquivo desta origem já está em andamento');
      inFlightArchiveSources.add(expected.sourceSessionId);
      ownedLock = true;
      if (expected.recoveryPending && expected.archivedAt !== undefined) {
        const repairedAt = expected.archivedAt;
        const saved = await readDurable<Ledger>(KEY);
        const previous = saved?.decisions.find(row =>
          row.sourceSessionId === expected.sourceSessionId &&
          row.sourceConversationId === expected.sourceConversationId &&
          row.token === expected.token &&
          ((row.phase === 'archived' && row.archivedAt === repairedAt) ||
            (row.phase === 'approved' && expected.family &&
              committedOwnerFamilyArchiveReceipt(expected.sourceSessionId,
                expected.sourceConversationId, repairedAt))));
        if (!previous) throw new Error('Recibo de arquivo durável mudou; reparo recusado');
        assertAuthorized();
        if (previous.phase === 'approved') {
          previous.archivedAt = repairedAt;
          previous.phase = 'archived';
          await appendDecision(previous);
        }
        if (expected.token && !await finalizeMigratedRescueArchive(expected.token,
          expected.sourceSessionId, repairedAt, proof))
          throw new Error('A liberação do fence ainda não tem prova');
        if (!expected.family) {
          queueWorkerArchives([expected.sourceConversationId], Date.now(), 0, true,
            `migrated:${previous.id}:archive`);
          await workerArchiveWritten();
        }
        previous.phase = 'done';
        await appendDecision(previous);
        results.push({ sourceSessionId: expected.sourceSessionId, archived: true });
        continue;
      }
      const id = randomUUID();
      const record: Decision = { id, sourceSessionId: expected.sourceSessionId,
        sourceConversationId: expected.sourceConversationId,
        destinationSessionId: expected.destinationSessionId,
        token: expected.token, at: Date.now(), outbox: choice.outbox,
        firstAnswerProved: !!expected.firstAnswerMessageId,
        migrationUnproven: !expected.firstAnswerMessageId, phase: 'approved' };
      await appendDecision(record);
      altered = true; // crash replay keeps this action in an auditable WAL
      assertAuthorized();
      if (!await decideMigratedArchiveInputs(expected.sourceSessionId, expected.sourceConversationId,
        expected.destinationSessionId, expected.destinationConversationId, choice.outbox, proof))
        throw new Error('Não foi possível registrar todas as decisões do outbox sem risco de envio duplicado');
      assertAuthorized();
      // Exact firstAnswer + Company grant require the same native Company CAS
      // as the CEO's established separate A->B seat-transfer flow.
      if (expected.token && expected.firstAnswerMessageId && expected.principals.length) {
        const { transferRescueSeatForMigratedArchive } = await import('./resume-seat-transfer.js');
        await transferRescueSeatForMigratedArchive(expected.token,
          expected.destinationSessionId!, assertAuthorized, proof);
      }
      assertAuthorized();
      const archived = await archiveSessionLocally(expected.sourceSessionId, true, assertAuthorized);
      if (!archived.archivedAt || archived.conversationId !== expected.sourceConversationId)
        throw new Error('A transação normal de arquivo não confirmou a origem exata');
      record.phase = 'archived';
      record.archivedAt = archived.archivedAt;
      await appendDecision(record);
      if (!expected.family) {
        queueWorkerArchives([expected.sourceConversationId], Date.now(), 0, true,
          `migrated:${id}:archive`);
        await workerArchiveWritten();
      }
      if (expected.token) {
        const receipt = await finalizeMigratedRescueArchive(expected.token,
          expected.sourceSessionId, archived.archivedAt, proof);
        if (!receipt) throw new Error('Arquivo confirmado, mas a liberação do fence aguarda reparo');
      }
      record.phase = 'done';
      await appendDecision(record);
      logInfo(`CEO arquivou origem migrada ${expected.sourceSessionId}: workers ${expected.workers.length}, outbox ${choice.outbox.length}, prova B ${!!expected.firstAnswerMessageId}`);
      results.push({ sourceSessionId: expected.sourceSessionId, archived: true });
    } catch (error) {
      results.push({ sourceSessionId: expected.sourceSessionId, archived: false,
        partial: altered, error: error instanceof Error ? error.message.slice(0, 250) : 'Arquivo bloqueado' });
    } finally { if (ownedLock) inFlightArchiveSources.delete(expected.sourceSessionId); }
  }
  return results;
}
