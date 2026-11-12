/** One durable, CEO-bound periodic task-pool check per Company project. */
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { readDurable, writeDurableNow } from './durable.js';
import { getCompany, companyStoreInitialized } from './company-store.js';
import { isCompanyProjectId } from './company-project.js';
import { getProject } from './projects.js';
import { resolveCompanyRole, COMPANY_WORKERS_PREAMBLE } from '../shared/company.js';
import { getSession, readRecentEvents } from './session/store.js';
import { onSessionChange } from './session/recorder.js';
import { enqueueInput, cancelInput, deliveryProof, listInputs, onInputChange, type InputEntry } from './session/input.js';
import { sessionWorkingAt } from '../shared/session-activity.js';
import { markspanelAccessBlocked } from './markspanel-auth.js';
import { logInfo, logWarn } from './logger.js';
import type { SessionSummary } from '../shared/session.js';

const STORE = 'project-task-pool-loop';
const DAILY_LIMIT = 72;
const RESERVATION_TTL_MS = 30 * 60_000;
const STALE_QUEUED_INPUT_TTL_MS = 15 * 60_000;
const PROMPT = COMPANY_WORKERS_PREAMBLE +
  'COBRANÇA PERIÓDICA DO POOL DO PROJETO, a pedido do CEO. Responda em pt-BR, em até 8 linhas: ' +
  '(1) o que cada seat faz agora; (2) bloqueios, com o motivo e quem pode resolver; ' +
  '(3) seat ocioso com tarefa pendente no pool: atribua a tarefa agora, em lotes de até 3, e diga qual; ' +
  '(4) SHA aguardando revisão: informe o SHA exato e cobre o CTO; ' +
  '(5) item parado há mais de 15 minutos: diga o motivo e o responsável; ' +
  '(6) pedidos de aprovação pendentes: informe a quantidade e o chat de origem, a aprovação é feita pelo CEO; ' +
  '(7) previsão. ' +
  'Se não existe tarefa ativa nem pendente, responda exatamente: nada ativo e nada pendente. ' +
  'Use o estado comprovado, diga quando desconhecido e limite sua resposta a 350 tokens.';
const EXTRA_PROMPT_MAX = 1000;
const EXTRA_PROMPT_FILE_MAX = 8192;
/** CEO-written addition, read at each check from state/project-task-pool-extra.txt; plain text, bounded, never replaces PROMPT. */
async function extraPrompt(): Promise<string> {
  try {
    const { app } = await import('electron');
    const file = join(app.getPath('userData'), 'state', 'project-task-pool-extra.txt');
    const info = await lstat(file);
    if (!info.isFile() || info.size > EXTRA_PROMPT_FILE_MAX) return '';
    const text = (await readFile(file, 'utf8')).replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, ' ').trim().slice(0, EXTRA_PROMPT_MAX);
    return text ? `\n\nOrientação adicional do CEO para este projeto (complementa as regras acima):\n${text}` : '';
  } catch { return ''; }
}

const positiveTime = z.number().int().nonnegative();
const itemSchema = z.object({
  projectId: z.string().uuid(), enabled: z.boolean(), intervalMinutes: z.union([z.literal(5), z.literal(10)]),
  lastCheckAt: positiveTime.nullable(), nextCheckAt: positiveTime.nullable(),
  lastTaskSeenAt: positiveTime, lastTaskInputId: z.string().uuid().nullable(),
  pendingInputId: z.string().uuid().nullable(), pendingSince: positiveTime.nullable(),
  ownerSessionId: z.string().min(8).max(64).nullable(), ownerConversationId: z.string().nullable(),
  waitReason: z.enum(['active-turn', 'queued-input']).nullable().default(null), waitSince: positiveTime.nullable().default(null), waitDetail: z.string().max(240).nullable().default(null),
  day: z.string().max(10), checksToday: z.number().int().min(0).max(DAILY_LIMIT)
}).strict();
type RecordItem = z.infer<typeof itemSchema>;
const stateSchema = z.object({ version: z.literal(1), projects: z.array(itemSchema).max(200) }).strict();
export type ProjectTaskPoolLoopStatus = Pick<RecordItem, 'enabled' | 'intervalMinutes' | 'lastCheckAt' | 'nextCheckAt' | 'waitReason' | 'waitSince' | 'waitDetail'> & { inFlight: boolean };

let serialQueue: Promise<unknown> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const job = serialQueue.then(work);
  serialQueue = job.catch(() => undefined);
  return job;
}
async function load(): Promise<RecordItem[]> {
  const raw = await readDurable<unknown>(STORE, { strict: true });
  if (raw === null) return [];
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) throw new Error('Task pool loop state cannot be safely read');
  return parsed.data.projects;
}
async function save(rows: RecordItem[]): Promise<void> {
  await writeDurableNow(STORE, stateSchema.parse({ version: 1, projects: rows }));
}
function defaultItem(projectId: string, now: number): RecordItem {
  return { projectId, enabled: false, intervalMinutes: 5, lastCheckAt: null, nextCheckAt: null,
    lastTaskSeenAt: now, lastTaskInputId: null, pendingInputId: null, pendingSince: null,
    ownerSessionId: null, ownerConversationId: null, waitReason: null, waitSince: null, waitDetail: null,
    day: new Date(now).toISOString().slice(0, 10), checksToday: 0 };
}
function projection(row: RecordItem): ProjectTaskPoolLoopStatus {
  return { enabled: row.enabled, intervalMinutes: row.intervalMinutes,
    lastCheckAt: row.lastCheckAt, nextCheckAt: row.nextCheckAt, inFlight: !!row.pendingInputId,
    waitReason: row.waitReason, waitSince: row.waitSince, waitDetail: row.waitDetail };
}
/** Ignore only an untouched, overdue queue row for the busy projection. Never consume or cancel it. */
function staleQueuedForBusy(input: InputEntry, now: number): boolean {
  if (input.state !== 'queued' || input.owner !== null || input.offeredAt !== undefined ||
      input.sendAuthorizedAt !== undefined || input.deliveredAt !== undefined ||
      input.recovery || input.finishOwner || input.controlQueued || input.pageHold || input.slotHold?.open ||
      input.sendCheck?.answered === false || input.dueAt > now) return false;
  const latest = Math.max(input.createdAt, input.dueAt, input.slotHold?.at ?? 0, input.sendCheck?.nextAt ?? 0);
  return now - latest > STALE_QUEUED_INPUT_TTL_MS;
}
async function requireProject(projectId: string): Promise<void> {
  if (!z.string().uuid().safeParse(projectId).success || !(await getProject(projectId)))
    throw new Error('An existing project is required');
}
/** Resolve the currently appointed COO. A role link is explicit CEO state; seat links need CEO confirmation. */
async function owner(projectId: string): Promise<{ sessionId: string; conversationId: string; summary: SessionSummary } | null> {
  if (!await isCompanyProjectId(projectId)) return null;
  const company = await getCompany();
  if (company.demo) return null;
  const principal = resolveCompanyRole(company.company.roleAssignments, 'marks-coo');
  const seat = company.company.seats.includes(principal) ? company.confirmedChatBindings[principal as keyof typeof company.confirmedChatBindings] : undefined;
  const id = seat?.sessionId ?? (principal === 'marks-coo' ? company.chatBindings['marks-coo'] : null);
  if (!id) return null;
  const summary = await getSession(id);
  if (!summary || !!summary.archivedAt || summary.projectId !== projectId || !summary.conversationId) return null;
  if (seat && (seat.confirmedBy !== 'ceo' || seat.conversationId !== summary.conversationId)) return null;
  // Recheck after every awaited read; a changed COO binding never inherits another owner's work.
  const latest = await getCompany();
  if (latest.demo || resolveCompanyRole(latest.company.roleAssignments, 'marks-coo') !== principal) return null;
  const currentSeat = latest.company.seats.includes(principal) ? latest.confirmedChatBindings[principal as keyof typeof latest.confirmedChatBindings] : undefined;
  if (seat ? currentSeat?.sessionId !== id || currentSeat.conversationId !== summary.conversationId : latest.chatBindings['marks-coo'] !== id) return null;
  return { sessionId: id, conversationId: summary.conversationId, summary };
}
function eligibleTask(row: InputEntry, sessionId: string, since: number): boolean {
  return row.sessionId === sessionId && row.state === 'sent' && (row.deliveredAt ?? 0) > since &&
    !row.scheduled && !row.recovery && !row.finishOwner && !row.promisedStep &&
    !row.continuedFrom && (row.authoredSource === undefined || row.authoredSource === 'text') &&
    (row.purpose === undefined || row.purpose === 'user') &&
    !row.text.includes('COBRANÇA AUTOMÁTICA DO POOL DO PROJETO');
}
function deterministicId(projectId: string, at: number): string {
  const digest = createHash('sha256').update(`pool-check:${projectId}:${at}`).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${((parseInt(digest[16]!, 16) & 3) | 8).toString(16)}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function getProjectTaskPoolState(projectId: string, now = Date.now()): Promise<ProjectTaskPoolLoopStatus> {
  return serial(async () => {
    await requireProject(projectId);
    if (!await isCompanyProjectId(projectId)) return projection(defaultItem(projectId, now));
    return projection((await load()).find(row => row.projectId === projectId) ?? defaultItem(projectId, now));
  });
}
export function configureProjectTaskPool(projectId: string, intervalMinutes: 5 | 10, now = Date.now(), assertAuthorized: () => void = () => undefined): Promise<ProjectTaskPoolLoopStatus> {
  return serial(async () => {
    await requireProject(projectId);
    if (!await isCompanyProjectId(projectId)) throw new Error('No CEO-linked COO for this project');
    if (intervalMinutes !== 5 && intervalMinutes !== 10) throw new Error('Choose 5 or 10 minutes');
    if (!await owner(projectId)) throw new Error('Confirm and link the project COO chat before enabling');
    const rows = await load();
    const old = rows.find(row => row.projectId === projectId) ?? defaultItem(projectId, now);
    const next = { ...old, enabled: true, intervalMinutes, nextCheckAt: now + intervalMinutes * 60_000,
      waitReason: null, waitSince: null, waitDetail: null };
    // The caller's window/frame can change during project, COO and disk reads.
    // Check immediately before admitting a durable mutation.
    assertAuthorized();
    await save([...rows.filter(row => row.projectId !== projectId), next]);
    logInfo(`task pool: enabled for project ${projectId}, ${intervalMinutes} minute interval`);
    return projection(next);
  });
}
export function disableProjectTaskPool(projectId: string, now = Date.now(), assertAuthorized: () => void = () => undefined): Promise<ProjectTaskPoolLoopStatus> {
  return serial(async () => {
    await requireProject(projectId);
    const rows = await load();
    const old = rows.find(row => row.projectId === projectId) ?? defaultItem(projectId, now);
    // Withdraw the exact outbox message before retiring its reservation. A 'sent'
    // message cannot be recalled; disabled state still prevents further checks.
    assertAuthorized();
    if (old.pendingInputId) await cancelInput(old.pendingInputId);
    const next = { ...old, enabled: false, nextCheckAt: null, pendingInputId: null,
      pendingSince: null, lastTaskSeenAt: now, waitReason: null, waitSince: null, waitDetail: null };
    assertAuthorized();
    await save([...rows.filter(row => row.projectId !== projectId), next]);
    logInfo(`task pool: disabled for project ${projectId}`);
    return projection(next);
  });
}

/** Reconcile sent task receipts and completed replies before considering another check. */
export function tickProjectTaskPool(now = Date.now()): Promise<void> {
  return serial(async () => {
    if (markspanelAccessBlocked()) return;
    const rows = await load();
    const projectRows = rows.length ? rows : [];
    // This initial seed is read-only: existing historical messages cannot arm a new loop on startup.
    const inputs = await listInputs();
    let changed = false;
    for (let i = 0; i < projectRows.length; i++) {
      let row = projectRows[i]!;
      if (!await isCompanyProjectId(row.projectId)) continue;
      const current = await owner(row.projectId);
      if (!current) {
        if (row.pendingInputId) await cancelInput(row.pendingInputId);
        if (row.enabled || row.pendingInputId || row.waitReason) {
          row = { ...row, enabled: false, nextCheckAt: null, pendingInputId: null, pendingSince: null,
            ownerSessionId: null, ownerConversationId: null, waitReason: null, waitSince: null, waitDetail: null }; changed = true;
        }
        projectRows[i] = row;
        continue;
      }
      // A check reserved for a previous COO must never become the new COO's reply.
      if (row.pendingInputId && (row.ownerSessionId !== current.sessionId || row.ownerConversationId !== current.conversationId)) {
        await cancelInput(row.pendingInputId);
        row = { ...row, pendingInputId: null, pendingSince: null, ownerSessionId: null,
          ownerConversationId: null, nextCheckAt: now + row.intervalMinutes * 60_000,
          lastTaskSeenAt: now };
        changed = true;
      }
      const newTasks = inputs.filter(input => eligibleTask(input, current.sessionId, row.lastTaskSeenAt))
        .sort((a, b) => (a.deliveredAt ?? 0) - (b.deliveredAt ?? 0));
      if (newTasks.length) {
        const newest = newTasks[newTasks.length - 1]!;
        row = { ...row, enabled: true, lastTaskSeenAt: newest.deliveredAt!, lastTaskInputId: newest.id,
          nextCheckAt: row.nextCheckAt === null ? now + row.intervalMinutes * 60_000 : row.nextCheckAt };
        changed = true;
        logInfo(`task pool: auto-armed for project ${row.projectId} after task receipt`);
      }
      if (!row.enabled) { projectRows[i] = row; continue; }
      const day = new Date(now).toISOString().slice(0, 10);
      if (row.day !== day) { row = { ...row, day, checksToday: 0 }; changed = true; }
      if (row.pendingInputId) {
        const pending = inputs.find(input => input.id === row.pendingInputId);
        if (!pending || pending.state === 'queued' || pending.state === 'browser' || pending.state === 'failed' || pending.state === 'cancelled') {
          // A committed reservation may outlive a failed/crashed enqueue. Give
          // the outbox time to publish it, then withdraw by exact id on expiry.
          if ((!pending || pending.state !== 'failed' && pending.state !== 'cancelled') &&
              (!row.pendingSince || now - row.pendingSince < RESERVATION_TTL_MS)) {
            projectRows[i] = row; continue;
          }
          const needsCancel = !!pending && pending.state !== 'failed' && pending.state !== 'cancelled';
          const cancelled = needsCancel ? await cancelInput(row.pendingInputId) : true;
          // Cancellation can lose a race to an actual Send. Never decide a
          // retry from the stale listInputs snapshot taken before that await.
          const afterCancel = needsCancel
            ? (await listInputs()).find(input => input.id === row.pendingInputId)
            : pending;
          // A claimed browser delivery may already have been sent even if the
          // cancellation was recorded. Retire the reservation, but require a
          // fresh explicit task to rearm; never start a possibly duplicate check.
          const ambiguous = !!pending && (!['pending', 'not_sent'].includes(deliveryProof(pending)) ||
            (needsCancel && (!cancelled || !afterCancel ||
              !['pending', 'not_sent'].includes(deliveryProof(afterCancel)))));
          row = { ...row, pendingInputId: null, pendingSince: null,
            enabled: ambiguous ? false : row.enabled,
            nextCheckAt: ambiguous ? null : now + row.intervalMinutes * 60_000,
            ...(ambiguous ? { lastTaskSeenAt: now } : {}) };
          changed = true;
          if (ambiguous) logWarn(`task pool: ambiguous cancelled browser send for project ${row.projectId}; manual rearm required`);
        } else if (pending?.state === 'sent' && pending.deliveredAt && current.summary.lastTurnEndAt && current.summary.lastTurnEndAt > pending.deliveredAt && !current.summary.activeTurnId) {
          const events = await readRecentEvents(current.sessionId, 100, { kinds: ['user_message', 'assistant_message', 'turn_end'] });
          // Only the native user message carrying this exact outbox input ID
          // may identify the turn. Time and matching unrelated finals do not.
          const question = events.find(event => event.kind === 'user_message' && event.inputId === pending.id &&
            event.inputDelivery === 'confirmed' && event.turnId && event.time >= pending.deliveredAt!);
          const answerTurnId = question?.turnId;
          const endedTurns = new Set(events.filter(event => event.kind === 'turn_end' && event.time > pending.deliveredAt! && event.outcome === 'completed' && !!event.turnId)
            .map(event => event.turnId));
          const finals = events.filter((event): event is Extract<typeof event, { kind: 'assistant_message' }> =>
            event.kind === 'assistant_message' && event.final && event.time > pending.deliveredAt! && !!answerTurnId &&
            event.turnId === answerTurnId && endedTurns.has(answerTurnId));
          if (finals.length) {
            const answer = finals[finals.length - 1]!.message.text.trim();
            // A new human task after the check vetoes a stale empty-pool answer.
            const newerTask = row.lastTaskSeenAt > pending.deliveredAt;
            const empty = !newerTask && /^nada ativo e nada pendente[.!]?$/i.test(answer);
            row = { ...row, pendingInputId: null, pendingSince: null,
              enabled: !empty, nextCheckAt: empty ? null : now + row.intervalMinutes * 60_000 };
            changed = true;
            logInfo(`task pool: project ${row.projectId} ${empty ? 'auto-disarmed after empty pool' : 'status reply received'}`);
          }
        }
        // A delivered check whose answer cannot be proven (the page compacted or restarted instead of
        // answering, or the question was never recorded) must not hold the loop forever: retire the
        // reservation and schedule the next check. The send is proven, so a later check is not a duplicate send.
        if (row.pendingInputId && pending?.state === 'sent' && row.pendingSince && now - row.pendingSince >= RESERVATION_TTL_MS) {
          row = { ...row, pendingInputId: null, pendingSince: null, nextCheckAt: now + row.intervalMinutes * 60_000 };
          changed = true;
          logWarn(`task pool: unanswered sent check expired for project ${row.projectId}; next check scheduled`);
        }
        projectRows[i] = row;
        continue;
      }
      if (row.nextCheckAt === null || row.nextCheckAt > now) { projectRows[i] = row; continue; }
      if (row.checksToday >= DAILY_LIMIT) {
        row = { ...row, nextCheckAt: Date.parse(`${day}T00:00:00.000Z`) + 24 * 3600_000 };
        changed = true; projectRows[i] = row; continue;
      }
      const activeTurn = !!current.summary.activeTurnId || sessionWorkingAt(current.summary, now);
      const pendingInputs = inputs.filter(input => input.sessionId === current.sessionId &&
        ['queued', 'browser', 'tool'].includes(input.state) && input.id !== row.pendingInputId);
      const freshQueued = pendingInputs.filter(input => !staleQueuedForBusy(input, now));
      const queuedBlocker = freshQueued.find(input => input.state === 'queued');
      const browserOrTool = freshQueued.find(input => input.state === 'browser' || input.state === 'tool');
      const waitReason = activeTurn ? 'active-turn' : freshQueued.length ? 'queued-input' : null;
      const blocker = activeTurn ? `activeTurnId=${current.summary.activeTurnId ?? 'activity lease'}; activityExpiresAt=${current.summary.activityExpiresAt ?? 'unknown'}` :
        queuedBlocker ? `input=${queuedBlocker.id}; state=queued; ageMinutes=${Math.max(0, Math.floor((now - queuedBlocker.createdAt) / 60_000))}` :
        browserOrTool ? `input=${browserOrTool.id}; state=${browserOrTool.state}; ageMinutes=${Math.max(0, Math.floor((now - browserOrTool.createdAt) / 60_000))}` : '';
      if (waitReason) {
        const sameWait = row.waitReason === waitReason && row.waitDetail === blocker;
        row = { ...row, waitReason, waitSince: (queuedBlocker ?? browserOrTool)?.createdAt ?? (sameWait ? row.waitSince : now), waitDetail: blocker,
          nextCheckAt: now + row.intervalMinutes * 60_000 };
        changed = true; projectRows[i] = row;
        logInfo(`task pool: skipped project ${row.projectId}; reason=${blocker}`);
        continue;
      }
      if (row.waitReason || row.waitSince || row.waitDetail) {
        row = { ...row, waitReason: null, waitSince: null, waitDetail: null };
        changed = true;
      }
      // Recheck identity after any await before enqueueing for the exact recipient.
      const latest = await owner(row.projectId);
      if (!latest || latest.sessionId !== current.sessionId || latest.conversationId !== current.conversationId || latest.summary.activeTurnId) {
        projectRows[i] = row; continue;
      }
      const id = deterministicId(row.projectId, row.nextCheckAt ?? now);
      row = { ...row, pendingInputId: id, pendingSince: now, ownerSessionId: current.sessionId,
        ownerConversationId: current.conversationId, lastCheckAt: now,
        nextCheckAt: now + row.intervalMinutes * 60_000, checksToday: row.checksToday + 1 };
      projectRows[i] = row;
      // The durable reservation precedes send; a crash cannot generate another request ID.
      await save(projectRows);
      changed = false;
      try {
        // Storage publication awaited disk. COO authority, occupied state and login can
        // have changed meanwhile; never use the old preview as permission to send.
        const afterSave = await owner(row.projectId);
        const latestInputs = await listInputs();
        // A supplied tick clock may advance farther than the process clock in
        // recovery tests; never evaluate a second check earlier than the first.
        const checkAt = Math.max(now, Date.now());
        const stillActive = !!afterSave?.summary.activeTurnId || !!afterSave && sessionWorkingAt(afterSave.summary, checkAt);
        const stillQueued = latestInputs.some(input => input.sessionId === current.sessionId &&
          ['queued', 'browser', 'tool'].includes(input.state) && input.id !== id &&
          !staleQueuedForBusy(input, checkAt));
        const latestBlocker = latestInputs.find(input => input.sessionId === current.sessionId &&
          ['queued', 'browser', 'tool'].includes(input.state) && input.id !== id &&
          !staleQueuedForBusy(input, checkAt));
        const nowBusy = !afterSave || stillActive || stillQueued;
        if (markspanelAccessBlocked() || !afterSave || afterSave.sessionId !== current.sessionId ||
            afterSave.conversationId !== current.conversationId || nowBusy) {
          row = { ...row, enabled: !!afterSave && row.enabled, pendingInputId: null, pendingSince: null,
            nextCheckAt: afterSave ? now + row.intervalMinutes * 60_000 : null,
            waitReason: !afterSave ? null : stillActive ? 'active-turn' : stillQueued ? 'queued-input' : null,
            waitSince: latestBlocker?.createdAt ?? now,
            waitDetail: !afterSave ? null : stillActive ? `activeTurnId=${afterSave.summary.activeTurnId ?? 'activity lease'}; activityExpiresAt=${afterSave.summary.activityExpiresAt ?? 'unknown'}` :
              stillQueued && latestBlocker ? `input=${latestBlocker.id}; state=${latestBlocker.state}; ageMinutes=${Math.max(0, Math.floor((checkAt - latestBlocker.createdAt) / 60_000))}` : null };
          projectRows[i] = row; changed = true; continue;
        }
        await enqueueInput({ id, sessionId: current.sessionId, text: PROMPT + await extraPrompt(), mode: 'auto', dueAt: now,
          model: null, reasoningEffort: null, authoredSource: 'none' });
        logInfo(`task pool: check queued for project ${row.projectId}, COO session ${current.sessionId}`);
      } catch (error) {
        logWarn(`task pool: enqueue refused for project ${row.projectId}: ${error instanceof Error ? error.message : 'unknown'}`);
        // The outbox might have admitted the request before the error reached this
        // caller. Preserve its exact id; only a proven terminal receipt releases it.
      }
    }
    if (changed) await save(projectRows);
  });
}

/** Startup seeds only known projects; input observation uses delivered receipts, never queued intent. */
export function startProjectTaskPoolRuntime(): void {
  if (runtimeTimer) return;
  const run = () => void seedAndTick(Date.now()).catch(error => logWarn(`task pool: check unavailable (${error instanceof Error ? error.message : 'unknown'})`));
  inputUnsubscribe = onInputChange(run);
  sessionUnsubscribe = onSessionChange(run);
  runtimeTimer = setInterval(run, 30_000);
  runtimeTimer.unref();
  run();
}
let runtimeTimer: NodeJS.Timeout | null = null;
let inputUnsubscribe: (() => void) | null = null;
let sessionUnsubscribe: (() => void) | null = null;
let runtimeStartAt = Date.now();
async function seedAndTick(now: number): Promise<void> {
  // registerIpc initializes Company storage; if startup calls us first,
  // the existing 30-second pulse will retry without a misleading error log.
  if (!companyStoreInitialized()) return;
  await serial(async () => {
    const rows = await load();
    const projects = await getProjectForRuntime();
    if (!projects.length) return;
    const added = projects.filter(id => !rows.some(row => row.projectId === id)).map(id => defaultItem(id, runtimeStartAt));
    if (added.length) await save([...rows, ...added]);
  });
  await tickProjectTaskPool(now);
}
async function getProjectForRuntime(): Promise<string[]> {
  const projects = await import('./projects.js').then(module => module.listProjects());
  return projects.filter(project => !project.ungrouped && project.id.toLowerCase().startsWith('436fdcf5')).map(project => project.id);
}
export function stopProjectTaskPoolRuntime(): void {
  if (runtimeTimer) clearInterval(runtimeTimer);
  runtimeTimer = null;
  inputUnsubscribe?.(); inputUnsubscribe = null;
  sessionUnsubscribe?.(); sessionUnsubscribe = null;
}
