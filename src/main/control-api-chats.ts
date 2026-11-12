import { API_CHAT_EFFORTS, isApiConversationId, type ApiChatEffort } from '../shared/api-chat.js';
import type { AgentEngineId } from '../shared/agent-engine.js';
import type { ControlApiApiChat, ControlApiApiChatSendResult, ControlApiLive, ControlApiSession } from '../shared/control-api.js';
import type { AutomationSummary } from '../shared/cli-automation.js';
import type { SessionSummary } from '../shared/session.js';
import { createAgentChat, engineForChat } from './agent-engine/registry.js';
import { engineOf, storedChatRecord } from './agent-engine/ledger.js';
import { line, RequestError } from './control-reads.js';
import { getConfig } from './config.js';
import { isCompanyProjectId } from './company-project.js';
import { logInfo } from './logger.js';
import { readSession } from './session/read-model.js';
import { renameSession } from './session/store.js';
import { automationDriver } from './api-chat/automation.js';

/**
 * API chats (`cosapi-*` conversations: CLIProxy, OpenCode, Codex, Claude Code) behind the local
 * control API. They have no outbox, browser or queue: the engine registry is their only owner,
 * exactly as for the app's API chat composer (IPC `marksApiChat:request`), and this module calls
 * the same entries it does: `createAgentChat` for New chat, the chat's engine `send` and `stop`.
 *
 * Like the composer, a message is refused while a turn runs (409 `busy`): an API chat cannot take
 * a message into a running turn and nothing queues it. Each chat keeps the approval mode set in
 * the app; a turn that waits on an approval waits for the app window, never for this API.
 *
 * Idempotency: a new chat is created under the request's `id`, so the session itself proves a
 * repeated creation, across restarts too. A message to an existing chat is remembered by its id
 * for the life of this process; the engine records no caller id, so after a restart a repeated id
 * is not recognised.
 */

const TITLE_CAP = 160;
const DETAIL_CAP = 300;
/** Sends remembered for replay; the oldest is forgotten first. */
const MAX_REMEMBERED = 1_000;

interface RememberedSend {
  sessionId: string;
  text: string;
  /** Null while the engine is still starting the turn. */
  turnId: string | null;
}

const sends = new Map<string, RememberedSend>();
/** Creations in flight, by id: a second request with the same id waits for no one and is refused. */
const creating = new Set<string>();

function remember(id: string, entry: RememberedSend): void {
  sends.delete(id);
  sends.set(id, entry);
  while (sends.size > MAX_REMEMBERED) sends.delete(sends.keys().next().value!);
}

export function isApiChat(summary: Pick<SessionSummary, 'conversationId'> | null | undefined): boolean {
  return isApiConversationId(summary?.conversationId);
}

/** Whether a message id is already in use by an API chat send or creation. */
export function apiChatSendKnown(id: string): boolean {
  return sends.has(id) || creating.has(id);
}

/** An engine refusal is the engine's own short, user-facing text; it is cut and redacted like any free text. */
const engineDetail = (error: unknown): string => line(error instanceof Error ? error.message : String(error), DETAIL_CAP);

async function chatOf(sessionId: string, conversationId: string): Promise<ControlApiApiChatSendResult['chat']> {
  const record = await storedChatRecord(sessionId);
  return {
    sessionId, conversationId, engine: engineOf(record), model: record?.model ?? null, effort: record?.effort ?? null,
    approval: record?.approval ?? 'ask'
  };
}

/** The engine's own send, after the composer's own refusal of a running chat. */
async function startTurn(sessionId: string, text: string, allowed: () => void): Promise<string> {
  let owner;
  try {
    owner = await engineForChat(sessionId);
  } catch (error) {
    throw new RequestError(409, 'engine_unavailable', engineDetail(error));
  }
  const view = await owner.view(sessionId).catch((error: unknown) => { throw new RequestError(409, 'engine_unavailable', engineDetail(error)); });
  if (view.running) throw new RequestError(409, 'busy', 'the chat is answering; an API chat takes the next message once its turn ends');
  allowed();
  try {
    return (await owner.send(sessionId, text)).turnId;
  } catch (error) {
    const detail = engineDetail(error);
    if (detail === 'This chat is still answering') throw new RequestError(409, 'busy', 'the chat is answering; an API chat takes the next message once its turn ends');
    throw new RequestError(409, 'send_refused', detail);
  }
}

/** `POST /v1/inputs` with the `sessionId` of an existing API chat. */
export async function sendToApiChat(
  body: { id: string; sessionId: string; text: string }, session: SessionSummary, allowed: () => void
): Promise<{ status: number; body: ControlApiApiChatSendResult }> {
  const known = sends.get(body.id);
  if (known) {
    if (known.sessionId !== body.sessionId || known.text !== body.text) throw new RequestError(409, 'id_conflict', 'this id belongs to a different message');
    if (!known.turnId) throw new RequestError(409, 'busy', 'this message is still being sent');
    return { status: 200, body: { chat: await chatOf(session.id, session.conversationId!), turnId: known.turnId, created: false, replayed: true } };
  }
  if (creating.has(body.id)) throw new RequestError(409, 'id_conflict', 'this id belongs to a different message');
  remember(body.id, { sessionId: body.sessionId, text: body.text, turnId: null });
  let turnId: string;
  try {
    turnId = await startTurn(session.id, body.text, allowed);
  } catch (error) {
    // Refused before a turn started: the id is free again, and nothing reached the model.
    sends.delete(body.id);
    throw error;
  }
  remember(body.id, { sessionId: body.sessionId, text: body.text, turnId });
  logInfo('control API: message ' + body.id + ' started turn ' + turnId + ' of API chat ' + session.id);
  return { status: 202, body: { chat: await chatOf(session.id, session.conversationId!), turnId, created: false, replayed: false } };
}

export interface ApiChatCreate {
  id: string;
  engine: AgentEngineId;
  text: string;
  projectId?: string;
  model?: string;
  effort?: ApiChatEffort;
  title?: string;
}

/** Only the levels an API chat stores; a ChatGPT level such as `xhigh` is refused. */
export function apiChatEffort(value: string | undefined): ApiChatEffort | undefined {
  if (value === undefined) return undefined;
  if (!(API_CHAT_EFFORTS as readonly string[]).includes(value)) throw new RequestError(400, 'invalid_body', 'reasoningEffort is not valid for an API chat: ' + API_CHAT_EFFORTS.join(', '));
  return value as ApiChatEffort;
}

/**
 * `POST /v1/inputs` without a session and with `engine`: New chat on that engine, as the app's New
 * chat menu creates it (its route defaults to `direct`, its approval to `ask`), then the first
 * message through the chat's own send. The chat's session id is the request's `id`.
 */
export async function createApiChatAndSend(body: ApiChatCreate, allowed: () => void): Promise<{ status: number; body: ControlApiApiChatSendResult }> {
  if (creating.has(body.id) || sends.has(body.id)) throw new RequestError(409, 'busy', 'this message is still being sent');
  creating.add(body.id);
  try {
    let session = await readSession(body.id);
    let created = false;
    if (session) {
      // The same request again: the chat it created is the proof.
      const record = await storedChatRecord(session.id);
      if (!isApiChat(session) || engineOf(record) !== body.engine || (body.projectId !== undefined && session.projectId !== body.projectId)) {
        throw new RequestError(409, 'id_conflict', 'this id belongs to a different chat');
      }
      if (session.userMessages > 0) {
        return { status: 200, body: { chat: await chatOf(session.id, session.conversationId!), turnId: null, created: false, replayed: true } };
      }
      // Created, but its first message never started (the app stopped in between): send it now.
    } else {
      allowed();
      try {
        await createAgentChat(body.engine, {
          projectId: body.projectId ?? null, sessionId: body.id, ...(body.model ? { model: body.model } : {})
        });
      } catch (error) {
        throw new RequestError(409, 'engine_unavailable', engineDetail(error));
      }
      created = true;
      const owner = await engineForChat(body.id);
      if (body.effort) await owner.setChatSettings(body.id, { effort: body.effort });
      // A Codex chat the COO starts in the Empresa project inherits the configured approval (default auto);
      // the app's own New chat menu and every other project keep `ask`.
      if (body.engine === 'codex' && (getConfig().controlApi.companyChatApproval ?? 'auto') === 'auto' && await isCompanyProjectId(body.projectId)) {
        await owner.setChatSettings(body.id, { approval: 'auto' });
      }
      if (body.title?.trim()) await renameSession(body.id, line(body.title.trim(), TITLE_CAP), 'manual');
      session = await readSession(body.id);
      if (!session) throw new RequestError(409, 'engine_unavailable', 'the new chat was not recorded');
      logInfo('control API: ' + body.engine + ' chat ' + body.id + ' created');
    }
    const turnId = await startTurn(body.id, body.text, allowed);
    remember(body.id, { sessionId: body.id, text: body.text, turnId });
    logInfo('control API: message ' + body.id + ' started turn ' + turnId + ' of API chat ' + body.id);
    return { status: 202, body: { chat: await chatOf(body.id, session.conversationId!), turnId, created, replayed: false } };
  } finally {
    creating.delete(body.id);
  }
}

/**
 * Stop of an API chat's running turn, through its engine's own Stop. `turnId` must be the turn the
 * session records as open, so a late request never stops a newer one.
 */
export async function stopApiChatTurn(session: SessionSummary, turnId: string, allowed: () => void): Promise<ControlApiLive> {
  if (session.activeTurnId !== turnId) throw new RequestError(409, 'turn_not_running', 'the answer this turnId names is not running');
  const owner = await engineForChat(session.id).catch((error: unknown) => { throw new RequestError(409, 'engine_unavailable', engineDetail(error)); });
  allowed();
  const stopped = await owner.stop(session.id);
  if (!stopped) throw new RequestError(409, 'turn_not_running', 'the answer this turnId names is not running');
  logInfo('control API: stop requested for API chat ' + session.id + ', turn ' + turnId);
  const view = await automationDriver().view(session.id);
  const automation = view ? { sessionId: session.id, kind: view.kind, status: view.status, nextRunAt: view.nextRunAt,
    turns: view.turns, maxTurns: view.maxTurns, running: view.running } : undefined;
  return { ...apiChatLive(session, true, automation), stopPending: true };
}

// ---------------------------------------------------------------- reads

/** The session list's projection with the engine and model an API chat's ledger record holds. */
export async function withApiChatEngine(summary: SessionSummary, session: ControlApiSession): Promise<ControlApiSession> {
  if (!isApiChat(summary)) return session;
  const record = await storedChatRecord(summary.id);
  return { ...session, engine: engineOf(record), model: record?.model ?? null, reasoningEffort: record?.effort ?? null };
}

/**
 * The live state of an API chat: its engine owns turn state and the local automation driver owns
 * Goal, Loop and Schedule. There is no browser, ChatGPT outbox or compaction state.
 */
export function apiChatLive(summary: SessionSummary, running: boolean, automation?: AutomationSummary): ControlApiLive {
  return {
    activeTurnId: running ? summary.activeTurnId ?? null : null,
    stopPending: false, automation: automation?.kind ?? 'off',
    automationStatus: automation ? automation.status === 'paused' ? 'paused' : automation.status === 'active' ? automation.running ? 'running' : 'waiting' : automation.status : 'off',
    automationNextRunAt: automation?.nextRunAt ?? null,
    blocked: '', canSendDirectly: false, canInject: false, queueAtFinish: false,
    finishHeld: false, finishWaiting: false, goalWait: null, recovery: [], job: null
  };
}

/** The engine's own view of the chat; null when its engine cannot answer now. */
export async function apiChatState(sessionId: string): Promise<ControlApiApiChat | null> {
  try {
    const view = await (await engineForChat(sessionId)).view(sessionId);
    const automation = await automationDriver().view(sessionId);
    return {
      engine: view.engine, model: view.model, effort: view.effort, approval: view.approval, running: view.running,
      ...(automation ? { automation: { sessionId, kind: automation.kind, status: automation.status, nextRunAt: automation.nextRunAt,
        turns: automation.turns, maxTurns: automation.maxTurns, running: automation.running } } : {}),
      pendingApproval: view.pending
        ? { tool: line(view.pending.tool, TITLE_CAP), summary: line(view.pending.summary, DETAIL_CAP), requestedAt: view.pending.requestedAt }
        : null
    };
  } catch {
    return null;
  }
}

export function resetControlApiChatsForTests(): void {
  sends.clear();
  creating.clear();
}
