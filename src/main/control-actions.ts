import { z } from 'zod';
import { serveWorkerAction } from './control-workers.js';
import { resolveChatModel } from '../shared/chat-models.js';
import type { ControlApiCancelResult, ControlApiSendResult, ControlApiStopResult } from '../shared/control-api.js';
import { REASONING_EFFORTS } from '../shared/session.js';
import type { ReasoningEffort } from '../shared/session.js';
import { getChatModels } from './chat-models.js';
import { stopSessionTurn } from './bridge.js';
import type { SessionControlsView } from './bridge.js';
import { getConfig } from './config.js';
import { projectInput, projectLive, RequestError } from './control-reads.js';
import { logInfo } from './logger.js';
import { deliveryProof, dismissUnconfirmedInput, listInputs, sessionInputPolicy } from './session/input.js';
import type { InputArgs, InputEntry } from './session/input.js';
import { getProject } from './projects.js';
import { readSession } from './session/read-model.js';
import { cancelDesktopInput, sendDesktopInput } from './session/start-input.js';
import { archiveSessionLocally } from './session/local-archive.js';
import { queueWorkerArchives } from './worker-archive.js';
import { getCompany, recordLiveDelegation, updateLiveDelegation } from './company-store.js';
import { requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { companyChiefSchema, companySeatSchema, companyStateNameSchema } from '../shared/company.js';
import { getSession, renameSession } from './session/store.js';
import { AGENT_ENGINE_IDS } from '../shared/agent-engine.js';
import { engineForChat } from './agent-engine/registry.js';
import { storedChatRecord } from './agent-engine/ledger.js';
import { controlModelId, verifyControlModel } from './control-model-validation.js';
import { isProjectActionPath, serveProjectAction } from './control-project-actions.js';
import { acknowledgeNotification } from './control-notification-inbox.js';
import { isAutomationActionPath, serveAutomationAction } from './control-automation-actions.js';
import { slotConnection, slotRoutingReady } from './slot-routing.js';
import { isCompanyBindingActionPath, serveCompanyBindingAction } from './control-company-bindings.js';
import { isCompanyConfigActionPath, serveCompanyConfigAction } from './control-company-config.js';
import { apiChatEffort, apiChatSendKnown, createApiChatAndSend, isApiChat, sendToApiChat, stopApiChatTurn } from './control-api-chats.js';

/**
 * The action routes of the local control API: send a message to an existing chat or start a new
 * chat with it, cancel one that has not been handed over, stop the answer a chat is writing, or
 * delegate to the existing worker broker.
 *
 * There is no new send path. A message goes through `sendDesktopInput`, the same entry the
 * composer uses, and is cancelled through `cancelDesktopInput`. An API chat (`cosapi-*`) has
 * no outbox: its message, its creation (`engine`) and its Stop go through the agent-engine
 * registry, as its own composer's do (control-api-chats.ts). Stop goes through
 * `stopSessionTurn`, the same entry as the app's Stop button. The outbox stays the only owner
 * of what was admitted, what was delivered and what is unknown. The caller's UUID is the outbox
 * id, so repeating it returns the row that already exists instead of sending again. What a row
 * proves about delivery comes from `deliveryProof`, never from time, text or a turn range, and a
 * row that may have reached ChatGPT is reported as unconfirmed and is never resent.
 *
 * The listener decides whether actions are allowed at all and reads the request body; this
 * module only sees an authorized, size-checked, parsed request.
 */

/** Actions need both switches. The listener runs only with the first, but a save can race a request. */
export function actionsAllowed(): boolean {
  const { enabled, allowActions } = getConfig().controlApi;
  return enabled && allowActions;
}

/** A message may be shorter than the app's own ceiling; the byte envelope is checked at claim time. */
const MAX_TEXT = 64_000;

/** Ids are generated lowercase; another casing would name a second row for the same message. */
const lowerUuid = z.string().uuid().refine((value) => value === value.toLowerCase(), 'id must be lowercase');

const sendBody = z
  .object({
    id: lowerUuid,
    // Without a session the message starts a new chat (#1349), whose id is the message id.
    sessionId: z.string().regex(/^[0-9a-z-]{8,64}$/).optional(),
    // The project a new chat starts in. An existing chat keeps the one it has.
    projectId: lowerUuid.optional(),
    /** Optional company role/seat whose chat this request is intended to become. */
    projectPrincipal: companyChiefSchema.optional(),
    slot: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
    temporaryChat: z.boolean().optional(),
    text: z.string().max(MAX_TEXT).refine((value) => value.trim().length > 0, 'text is empty'),
    // Consent to a send that would stop the answer ChatGPT is writing right now.
    interrupt: z.boolean().optional(),
    /** Queue until a safe boundary; the default for any busy chat. */
    delivery: z.enum(['queue', 'immediate']).optional(),
    // A model and one of its thinking levels from GET /v1/models, always together, as the composer sends them.
    model: z.string().min(1).max(80).optional(),
    reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
    // A new API chat on this engine instead of a ChatGPT chat; `model` is then the engine's own id.
    engine: z.enum(AGENT_ENGINE_IDS).optional(),
    // Explicit name for the new local chat, independent of the first message.
    title: z.string().trim().min(1).max(160).optional()
  })
  .strict()
  .refine((body) => body.engine === undefined || body.sessionId === undefined, { path: ['engine'], message: 'an engine belongs to a new chat' })
  .refine((body) => body.sessionId === undefined || body.title === undefined, { path: ['title'], message: 'a title belongs to a new chat' })
  .refine((body) => body.engine === undefined || body.temporaryChat !== true, { path: ['temporaryChat'], message: 'an API chat cannot be temporary' })
  .refine((body) => body.sessionId === undefined || body.projectId === undefined, { path: ['projectId'], message: 'a project belongs to a new chat' })
  .refine((body) => body.sessionId === undefined || body.projectPrincipal === undefined, { path: ['projectPrincipal'], message: 'projectPrincipal belongs to a new chat' })
  .refine((body) => body.slot === undefined || body.sessionId === undefined, { path: ['slot'], message: 'a slot belongs to a new chat' })
  .refine((body) => body.sessionId === undefined || body.temporaryChat !== true, { path: ['temporaryChat'], message: 'a temporary chat must be new' })
  .refine((body) => body.engine !== undefined || (body.model === undefined) === (body.reasoningEffort === undefined), { path: ['reasoningEffort'], message: 'model and reasoningEffort go together' })
  .refine((body) => !(body.interrupt && body.delivery === 'queue'), { path: ['delivery'], message: 'queue and interrupt are mutually exclusive' });

const cancelBody = z.object({ dismissUnconfirmed: z.boolean().optional() }).strict();

// Stop names the exact answer it ends (`live.activeTurnId`), so a late request never stops a newer one.
const stopBody = z.object({ turnId: z.string().min(1).max(256) }).strict();

const CANCEL_ROUTE = /^\/v1\/inputs\/([0-9a-f-]{36})\/cancel$/;
const STOP_ROUTE = /^\/v1\/sessions\/([0-9a-z-]{8,64})\/stop$/;
const ARCHIVE_ROUTE = /^\/v1\/sessions\/([0-9a-z-]{8,64})\/archive$/;
const RENAME_ROUTE = /^\/v1\/sessions\/([0-9a-z-]{8,64})\/rename$/;
const MODEL_ROUTE = /^\/v1\/sessions\/([0-9a-z-]{8,64})\/model$/;
const NOTIFICATION_ACK_ROUTE = /^\/v1\/notifications\/([0-9a-f-]{36})\/ack$/;
const renameBody = z.object({ title: z.string().trim().min(1).max(160) }).strict();
const modelBody = z.object({ model: controlModelId.optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).nullable().optional() }).strict()
  .refine(value => value.model !== undefined || value.reasoningEffort !== undefined, 'model or reasoningEffort is required');
const COMPANY_TICKET_ROUTE = /^\/v1\/company\/requests\/([0-9a-f-]{36})$/;
const companyCreateBody=z.object({ id:lowerUuid, seat:companySeatSchema,
  title:z.string().trim().min(1).max(160), sessionId:z.string().regex(/^[0-9a-z-]{8,64}$/).nullable().optional(),
  batchId:z.string().trim().min(1).max(80).optional() }).strict();
const companyUpdateBody=z.object({status:companyStateNameSchema,
  branch:z.string().trim().min(1).max(160).optional(),sha:z.string().regex(/^[0-9a-f]{7,40}$/).optional()}).strict();

/** Every path an action can arrive on, whatever the id, so one gate can refuse them all alike. */
export function isActionPath(route: string): boolean {
  return isProjectActionPath(route) || isAutomationActionPath(route) || isCompanyBindingActionPath(route) ||
    isCompanyConfigActionPath(route) ||
    /^\/v1\/notifications\/[^/]+\/ack$/.test(route) ||
    route === '/v1/inputs' || route === '/v1/session-import/send' || route === '/v1/session-export/opencode' ||
    /^\/v1\/inputs\/[^/]+\/cancel$/.test(route) || /^\/v1\/workers\/[^/]+\/(spawn|message|ack|archive-all)$/.test(route) ||
    /^\/v1\/sessions\/[^/]+\/(stop|archive|rename|model)$/.test(route) || route==='/v1/company/requests' ||
    /^\/v1\/company\/requests\/[^/]+$/.test(route);
}

export interface ActionReply {
  status: number;
  body: unknown;
}

const find = async (id: string): Promise<InputEntry | undefined> => (await listInputs()).find((row) =>
  row.id === id || row.controlQueueParts?.some(part => part.id === id));

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join('.') : 'body';
    throw new RequestError(400, 'invalid_body', issue?.code === 'unrecognized_keys' ? 'unknown field' : where + ' is not valid');
  }
  return parsed.data;
}

/** The outbox throws plain errors; these literals are the ones a caller can act on. */
function refusal(error: unknown): RequestError | null {
  const message = error instanceof Error ? error.message : '';
  if (message === 'The app is shutting down') return new RequestError(503, 'shutting_down');
  if (message === 'Input cancelled') return new RequestError(409, 'cancelled');
  if (message.startsWith('One message is already awaiting delivery')) return new RequestError(409, 'busy', 'another message for this chat is still awaiting delivery');
  if (message === 'Message id already belongs to different input') return new RequestError(409, 'id_conflict');
  if (message === 'Unblock this conversation before sending') return new RequestError(409, 'chat_blocked');
  if (message === 'This recording has no ChatGPT conversation') return new RequestError(409, 'no_chat');
  if (message === 'The message queue is full') return new RequestError(503, 'queue_full');
  if (error instanceof z.ZodError) return new RequestError(400, 'invalid_body');
  return null;
}

/** A worker or helper chat belongs to the run that opened it; a person or the prime talks to it. */
async function controllable(sessionId: string | null): Promise<void> {
  if (!sessionId) return;
  const origin = (await readSession(sessionId))?.origin?.kind;
  if (origin === 'worker' || origin === 'helper') throw new RequestError(409, 'session_not_controllable');
}

/**
 * The catalog id and a thinking level it offers, checked against the models the app last read from
 * ChatGPT's picker, exactly as the composer only offers those. Without them ChatGPT keeps its own selection.
 */
function chosenModel(model: string | undefined, effort: ReasoningEffort | undefined): { model: string | null; reasoningEffort: ReasoningEffort | null } {
  if (model === undefined || effort === undefined) return { model: null, reasoningEffort: null };
  const catalog = getChatModels();
  if (catalog.state !== 'ready' || !catalog.models.length) {
    throw new RequestError(409, 'models_unknown', "the app has not read this account's models yet; refresh them in the app");
  }
  const choice = resolveChatModel(catalog.models, model);
  if (!choice) throw new RequestError(409, 'model_unknown', 'GET /v1/models lists the models this account offers');
  if (!choice.efforts.includes(effort)) throw new RequestError(409, 'effort_unavailable', choice.id + ' offers ' + choice.efforts.join(', '));
  return { model: choice.id, reasoningEffort: effort };
}

async function send(rawBody: unknown): Promise<ActionReply> {
  const body = parse(sendBody, rawBody);
  const projectId = body.projectId;
  const text = body.text.trim();
  const allowed = (): void => {
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  };
  if (body.engine !== undefined) {
    if (body.projectPrincipal !== undefined) throw new RequestError(400, 'invalid_body', 'projectPrincipal requires a ChatGPT chat');
    if (await find(body.id)) throw new RequestError(409, 'id_conflict', 'this id belongs to a different message');
    if (projectId !== undefined && !(await getProject(projectId))) throw new RequestError(404, 'project_not_found');
    const effort = apiChatEffort(body.reasoningEffort);
    return createApiChatAndSend({
      id: body.id, engine: body.engine, text, ...(projectId !== undefined ? { projectId } : {}),
      ...(body.model !== undefined ? { model: body.model } : {}), ...(effort ? { effort } : {}), ...(body.title !== undefined ? { title: body.title } : {})
    }, allowed);
  }
  if (body.sessionId !== undefined) {
    const target = await readSession(body.sessionId);
    if (target && isApiChat(target)) {
      if (body.delivery === 'queue') throw new RequestError(409, 'queue_unavailable', 'CLI chat queue is owned by its engine driver');
      await controllable(body.sessionId);
      if (body.model !== undefined || body.reasoningEffort !== undefined) {
        throw new RequestError(400, 'invalid_body', 'an API chat keeps its own model; change it in the app');
      }
      if (await find(body.id)) throw new RequestError(409, 'id_conflict', 'this id belongs to a different message');
      return sendToApiChat({ id: body.id, sessionId: body.sessionId, text }, target, allowed);
    }
  }
  // An id an API chat send or creation already holds is not reused for a ChatGPT message.
  if (apiChatSendKnown(body.id)) throw new RequestError(409, 'id_conflict', 'this id belongs to a different message');
  const selection = chosenModel(body.model, body.reasoningEffort);

  // A repeated id names the row that already exists. It is answered here because the outbox
  // compares the whole request, `dueAt` included, and a retry a moment later would not match.
  const existing = await find(body.id);
  if (existing) {
    const queuedPart = existing.controlQueueParts?.find(part => part.id === body.id);
    // A new chat's first message is filed under its own id.
    if (existing.purpose === 'decision' || existing.sessionId !== (body.sessionId ?? body.id) ||
        (queuedPart ? queuedPart.text !== text : existing.text !== text) ||
        existing.model !== selection.model || existing.reasoningEffort !== selection.reasoningEffort ||
        (existing.temporaryChat === true) !== (body.temporaryChat === true) ||
        (existing.openingTitle ?? undefined) !== body.title ||
        (existing.projectId ?? undefined) !== projectId ||
        (existing.slot ?? undefined) !== body.slot ||
        (existing.projectPrincipal ?? undefined) !== body.projectPrincipal) {
      throw new RequestError(409, 'id_conflict', 'this id belongs to a different message');
    }
    const replay: ControlApiSendResult = { input: projectInput(existing), replayed: true, ...(queuedPart ? { requestId: body.id } : {}) };
    return { status: 200, body: replay };
  }
  if (body.slot !== undefined && body.engine !== undefined)
    throw new RequestError(400, 'invalid_body', 'slot is only available for a ChatGPT chat');
  if (body.slot !== undefined && (!slotRoutingReady() || slotConnection(body.slot).state !== 'connected'))
    throw new RequestError(409, 'slot_not_ready', `Slot ${body.slot} is not ready; chat was not created`);
  if (body.projectPrincipal !== undefined) {
    const company = await getCompany();
    if (!company.company.seats.includes(body.projectPrincipal) && !company.company.roles.some(role => role === body.projectPrincipal))
      throw new RequestError(404, 'company_principal_not_found');
  }

  let queued = false;
  let busy = false;
  if (body.sessionId === undefined) {
    const held = await readSession(body.id);
    if (held?.conversationId) {
      if (isApiChat(held)) throw new RequestError(409, 'id_conflict', 'this id belongs to a different message');
      const delivered = held.userMessages > 0;
      logInfo('control API: message ' + body.id + (delivered ? ' refused as already delivered: its chat exists and recorded its first message'
        : ' refused: its chat exists with a ChatGPT conversation but never recorded the first message'));
      throw delivered
        ? new RequestError(409, 'already_delivered', 'the chat ' + body.id + ' already exists: this message was delivered; read it from GET /v1/sessions/' + body.id)
        : new RequestError(409, 'not_delivered', 'the chat ' + body.id + ' was opened but this message was not delivered; send it again to that chat with POST /v1/inputs {"sessionId":"' + body.id + '"} and a new id');
    }
    if (projectId !== undefined && !(await getProject(projectId))) throw new RequestError(404, 'project_not_found');
    // A desktop opening may already have reserved its session id before the first
    // browser delivery. Reusing that exact empty reservation is safe and lets the
    // caller retry the opening; any other existing session remains a conflict.
    if (held && (held.origin?.kind !== 'desktop' || held.userMessages > 0))
      throw new RequestError(409, 'id_conflict', 'this id belongs to a different chat');
  } else {
    const session = await readSession(body.sessionId);
    if (!session) throw new RequestError(404, 'session_not_found');
    await controllable(body.sessionId);
    if (!session.conversationId) throw new RequestError(409, 'no_chat', 'this session has no ChatGPT chat to send to');

    // A send into an answer being written ends that part of the turn: ChatGPT continues with the
    // message. That is a decision for the caller, not a default.
    const policy = await sessionInputPolicy(body.sessionId);
    // A tool call can still own this chat while its native turn id is momentarily
    // absent. If the browser is not allowed to send, keep control work queued.
    busy = !!session.activeTurnId || !!policy.directTurn || policy.canInject || !policy.browserAllowed;
    const pending = (await listInputs()).filter(row => row.sessionId === session.id &&
      ['queued', 'browser', 'tool'].includes(row.state));
    const existingControlQueue = pending.length > 0 && pending.every(row => row.controlQueued);
    queued = body.interrupt !== true && (body.delivery === 'queue' ||
      ((busy || existingControlQueue) && body.delivery !== 'immediate'));
    // Instructions arriving while a chat works belong after that turn, even when Goal/Loop is off.
    // This preserves every accepted request and lets the outbox concatenate control messages.
    // An idle chat with no outstanding delivery is a safe boundary. With a claimed
    // send, the next request must remain queued until its own safe boundary.
    if (!busy && pending.length === 0 && queued) queued = false;
    if (policy.directTurn && body.interrupt !== true && !queued) {
      throw new RequestError(409, 'would_interrupt', 'the chat is answering; pass interrupt:true to send into that answer');
    }
  }

  const input: InputArgs = {
    id: body.id,
    // The outbox opens a chat for a message without a session, exactly as the composer's New chat does.
    sessionId: body.sessionId ?? null,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(body.projectPrincipal !== undefined ? { projectPrincipal: body.projectPrincipal } : {}),
    ...(body.slot !== undefined ? { slot: body.slot } : {}),
    ...(body.temporaryChat === true ? { temporaryChat: true as const } : {}),
    ...(body.title !== undefined ? { openingTitle: body.title } : {}),
    text,
    // Queue preserves order even when an earlier row is pending, but only a live
    // turn gives this instruction an after-turn boundary. An idle chat must not
    // wait for a future turn that its own queued row prevents Goal/Loop from starting.
    mode: queued && busy ? 'after-turn' : 'auto',
    dueAt: Date.now(),
    ...(queued || body.delivery === 'queue' ? { controlQueued: true as const } : {}),
    ...selection,
    authoredSource: 'text'
  };
  // The switch can flip while the lookups above run; this is the last point before the outbox.
  if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  let row: InputEntry;
  try {
    row = await sendDesktopInput(input);
  } catch (error) {
    throw refusal(error) ?? error;
  }
  // The outbox decides for itself, when it admits the row, whether this send stops an answer. If
  // a turn began after the check above, the caller did not agree to that: withdraw the row.
  if (row.directTurn && body.interrupt !== true) {
    await cancelDesktopInput(row.id);
    throw new RequestError(409, 'would_interrupt', 'the chat began answering while the message was being admitted; it was withdrawn');
  }
  logInfo('control API: message ' + row.id + (body.sessionId === undefined ? ' admitted as a new chat' : ' admitted for session ' + body.sessionId));
  // Admitted, not delivered: the row is durable, and delivery is read from GET /v1/inputs.
  const reply: ControlApiSendResult = { input: projectInput(row), replayed: false,
    ...(row.controlQueueParts ? { requestId: body.id } : {}) };
  return { status: 202, body: reply };
}

const notCancellable = (row: InputEntry, detail?: string): ActionReply => ({
  status: 409,
  body: { error: 'not_cancellable', ...(detail ? { detail } : {}), input: projectInput(row) }
});

/** #2440: the caller says it looked at the chat and the message did not arrive; the record is retired, not claimed unsent. */
async function dismissUnconfirmed(row: InputEntry): Promise<ActionReply> {
  const outcome = await dismissUnconfirmedInput(row.id);
  const after = outcome === 'dismissed' ? await find(row.id) : undefined;
  if (outcome === 'dismissed' && after?.state === 'cancelled') {
    logInfo('control API: unconfirmed message ' + row.id + ' dismissed by the caller; it will not be resent');
    const done: ControlApiCancelResult = { input: projectInput(after), cancelled: false, dismissed: true };
    return { status: 200, body: done };
  }
  if (outcome === 'not_found') throw new RequestError(409, 'not_cancellable', 'the message left the outbox while it was being dismissed');
  logInfo('control API: unconfirmed message ' + row.id + ' not dismissed: a tool call of its chat is running, or it is paired with another message');
  return notCancellable(after ?? row, 'it may still be on its way: a tool call of this chat is running, or it is paired with another message');
}

async function cancel(id: string, rawBody: unknown): Promise<ActionReply> {
  const body = parse(cancelBody, rawBody);
  const row = await find(id);
  if (!row || row.purpose === 'decision') throw new RequestError(404, 'input_not_found');
  await controllable(row.sessionId);

  // The app's own rules decide what is still cancellable, and this route is narrower than they
  // are: a message whose Send was authorized may already be in ChatGPT, and withdrawing it here
  // would free its chat for a second copy. Nothing is reported as cancelled unless the row is
  // provably not sent afterwards.
  if (row.state === 'tool' && body.dismissUnconfirmed === true) return dismissUnconfirmed(row);
  if (row.state === 'sent' || row.state === 'tool') return notCancellable(row, 'already handed to ChatGPT');
  if (row.state === 'cancelled' || row.state === 'failed') {
    const already: ControlApiCancelResult = { input: projectInput(row), cancelled: false, ...(body.dismissUnconfirmed === true ? { dismissed: false } : {}) };
    return { status: 200, body: already };
  }
  if (deliveryProof(row) !== 'pending') return notCancellable(row, 'Send was authorized; it may already be in ChatGPT');
  // The opening reservation is withdrawn by the same serialized outbox owner as an app cancel.
  // Its empty local chat is retired only after the never-authorized tombstone is durable.
  if (row.companionInputId || (await listInputs()).some((other) => other.companionInputId === row.id)) {
    return notCancellable(row, 'it is paired with another message; cancel it in the app');
  }

  // A merged queue has one delivery receipt; cancelling any constituent id cancels that
  // whole unsent batch, through its owning outbox row.
  await cancelDesktopInput(row.id);
  const after = await find(row.id);
  if (!after) throw new RequestError(409, 'not_cancellable', 'the message left the outbox while it was being cancelled');
  if (after.state !== 'cancelled') return notCancellable(after);
  const proof = deliveryProof(after);
  logInfo('control API: message ' + id + ' cancelled, ' + proof);
  if (proof !== 'not_sent') {
    // Send was authorized between the check and the cancel. The row is withdrawn locally, but
    // the message may be in ChatGPT, so it is not reported as cancelled.
    return { status: 409, body: { error: 'delivery_unconfirmed', input: projectInput(after) } };
  }
  const done: ControlApiCancelResult = { input: projectInput(after), cancelled: true };
  return { status: 200, body: done };
}

async function stop(sessionId: string, rawBody: unknown): Promise<ActionReply> {
  const body = parse(stopBody, rawBody);
  const session = await readSession(sessionId);
  if (!session) throw new RequestError(404, 'session_not_found');
  await controllable(sessionId);
  if (isApiChat(session)) {
    const live = await stopApiChatTurn(session, body.turnId, () => {
      if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
    });
    const reply: ControlApiStopResult = { live };
    return { status: 202, body: reply };
  }
  if (!session.conversationId) throw new RequestError(409, 'no_chat', 'this session has no ChatGPT chat to stop');
  if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  let controls: SessionControlsView;
  try {
    controls = await stopSessionTurn(sessionId, body.turnId, { from: 'the control API' });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message === 'active_turn_changed') throw new RequestError(409, 'turn_not_running', 'the answer this turnId names is not running');
    if (message === 'conversation_superseded' || message === 'conversation_changed') throw new RequestError(409, 'no_chat', 'this session moved to another chat');
    throw error;
  }
  logInfo('control API: stop requested for session ' + sessionId + ', turn ' + body.turnId);
  // Requested, not done: the browser presses Stop, and the recorded `turn_end` is the proof.
  const reply: ControlApiStopResult = { live: projectLive(controls) };
  return { status: 202, body: reply };
}

/** Undefined when the method and path are not an action. */
export async function serveAction(method: string, route: string, body: unknown): Promise<ActionReply | undefined> {
  if (method==='POST' && route==='/v1/company/requests') {
    const data=parse(companyCreateBody,body);
    const company=await getCompany();
    if(company.demo)throw new RequestError(409,'company_demo');
    if(!company.company.seats.includes(data.seat))throw new RequestError(400,'invalid_body','seat is not configured');
    if(data.sessionId && !await getSession(data.sessionId))throw new RequestError(404,'session_not_found');
    if(!actionsAllowed())throw new RequestError(403,'actions_disabled');
    const id=data.id;
    const result=await recordLiveDelegation({id,sourceKey:`api:${id}`,
      seat:data.seat,title:data.title,sessionId:data.sessionId??null,delegatedBy:'api',
      at:Date.now(),...(data.batchId?{batchId:data.batchId}:{})}, requireMarkspanelAccess);
    return {status:201,body:{request:result.requests.find(row=>row.id===id)!}};
  }
  const companyPatch=method==='PATCH'?COMPANY_TICKET_ROUTE.exec(route):null;
  if(companyPatch){
    const data=parse(companyUpdateBody,body);
    if(!actionsAllowed())throw new RequestError(403,'actions_disabled');
    try {
      const result=await updateLiveDelegation(companyPatch[1]!,data.status,data.branch,data.sha,requireMarkspanelAccess);
      return {status:200,body:{request:result.requests.find(row=>row.id===companyPatch[1])}};
    }catch(error){if((error as Error).message.includes('not found'))throw new RequestError(404,'company_request_not_found');throw error;}
  }
  if (method !== 'POST') return undefined;
  if (route === '/v1/session-import/send' || route === '/v1/session-export/opencode') {
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
    const { importActionSchema } = await import('../shared/session-import.js');
    const input = parse(importActionSchema, body);
    if (input.action !== (route.endsWith('/send') ? 'send' : 'exportOpenCode'))
      throw new RequestError(400, 'invalid_body');
    const { runHumanApprovedSessionImport } = await import('./session-import/ipc.js');
    try {
      // The listener's initial gate does not survive an asynchronous human dialog.
      // The action owner also rechecks this guard at the actual dispatch boundary.
      return {status:200,body:await runHumanApprovedSessionImport(input, () => {
        if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
      })};
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(409, 'import_confirmation_or_source_unavailable',
        error instanceof Error ? error.message.slice(0, 160) : undefined);
    }
  }
  const worker = await serveWorkerAction(method, route, body, () => {
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  });
  if (worker) return worker;
  const projectAction = await serveProjectAction(route, body, () => {
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  });
  if (projectAction) return projectAction;
  const automation = await serveAutomationAction(route, body, () => {
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  });
  if (automation) return automation;
  const companyBinding = await serveCompanyBindingAction(route, body, () => {
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  });
  if (companyBinding) return companyBinding;
  const companyConfiguration = await serveCompanyConfigAction(route, body, () => {
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
  });
  if (companyConfiguration) return companyConfiguration;
  const notification = NOTIFICATION_ACK_ROUTE.exec(route);
  if (notification) {
    parse(cancelBody, body);
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
    const acknowledged = await acknowledgeNotification(notification[1]!);
    logInfo('control API: notification acknowledged ' + notification[1]);
    return { status: 200, body: acknowledged };
  }
  if (route === '/v1/inputs') return send(body);
  const modelMatch = MODEL_ROUTE.exec(route);
  if (modelMatch) {
    const request = parse(modelBody, body);
    const sessionId = modelMatch[1]!;
    const session = await readSession(sessionId);
    if (!session) throw new RequestError(404, 'session_not_found');
    await controllable(sessionId);
    if (!isApiChat(session)) {
      throw new RequestError(409, 'model_change_requires_browser',
        'ChatGPT model and effort can be requested on the next input; the control API cannot prove a browser selection change');
    }
    const effort = request.reasoningEffort === null ? null : apiChatEffort(request.reasoningEffort);
    const owner = await engineForChat(sessionId).catch(() => { throw new RequestError(409, 'engine_unavailable'); });
    const current = await owner.view(sessionId).catch(() => { throw new RequestError(409, 'engine_unavailable'); });
    if (current.running) throw new RequestError(409, 'busy');
    if (request.model !== undefined) {
      // An id the caller invents must never become persisted engine state. Query
      // the exact engine and route of this chat, not ChatGPT's unrelated picker.
      const record = await storedChatRecord(sessionId);
      if (!record) throw new RequestError(409, 'engine_unavailable');
      await verifyControlModel(request.model, query => owner.models(query), record.route);
    }
    if (request.model === undefined && effort === undefined ||
        (request.model === undefined || request.model === current.model) && (effort === undefined || effort === current.effort)) {
      return { status: 200, body: { sessionId, model: current.model, reasoningEffort: current.effort, replayed: true } };
    }
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
    const updated = await owner.setChatSettings(sessionId, {
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(effort !== undefined ? { effort } : {})
    }).catch(() => { throw new RequestError(409, 'model_change_refused'); });
    logInfo('control API: model settings updated for API chat ' + sessionId);
    return { status: 200, body: { sessionId, model: updated.model, reasoningEffort: updated.effort, replayed: false } };
  }
  const renameMatch = RENAME_ROUTE.exec(route);
  if (renameMatch) {
    const { title } = parse(renameBody, body);
    const sessionId = renameMatch[1]!;
    const session = await readSession(sessionId);
    if (!session) throw new RequestError(404, 'session_not_found');
    await controllable(sessionId);
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
    await renameSession(sessionId, title, 'manual');
    logInfo('control API: renamed session ' + sessionId);
    return { status: 200, body: { sessionId, title: (await readSession(sessionId))?.title } };
  }
  const match = CANCEL_ROUTE.exec(route);
  if (match) return cancel(match[1]!, body);
  const stopMatch = STOP_ROUTE.exec(route);
  if (stopMatch) return stop(stopMatch[1]!, body);
  const archiveMatch = ARCHIVE_ROUTE.exec(route);
  if (archiveMatch) {
    parse(cancelBody, body);
    if (!actionsAllowed()) throw new RequestError(403, 'actions_disabled');
    if (!await readSession(archiveMatch[1]!)) throw new RequestError(404, 'session_not_found');
    let summary;
    try {
      summary = await archiveSessionLocally(archiveMatch[1]!, true);
    } catch (error) {
      throw new RequestError(409, 'archive_blocked',
        error instanceof Error ? error.message.slice(0, 240) : 'Archive conditions changed');
    }
    if (summary.conversationId) queueWorkerArchives([summary.conversationId], Date.now(), 0, true);
    return { status: 200, body: { sessionId: summary.id, archived: Boolean(summary.archivedAt) } };
  }
  return undefined;
}
