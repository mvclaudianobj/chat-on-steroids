/**
 * Runs Chat Marks API chats of the `cliproxy` engine: text turns of a local session whose model
 * answers through the OpenAI-compatible endpoint instead of a ChatGPT tab. The agent-engine
 * registry routes a chat here by its ledger record (`engine` absent or `cliproxy`).
 *
 * The session store owns the history (messages and turn boundaries, written with the same
 * writers the recorder uses); the chat ledger (`agent-engine/ledger.ts`, the Marks durable
 * `marks-api-chat-sessions`) holds each chat's model and effort, and the turn it has open. A
 * turn open in that ledger at startup was cut by the restart and is closed `interrupted`:
 * nothing resumes a generation this process did not start.
 *
 * D4: the model may call the app's own Core tools (`tools.ts`) in a loop of at most
 * MAX_TOOL_STEPS completions per turn. Edits and commands follow the chat's approval mode
 * (`ask` by default): the turn pauses on a pending approval that only the app window can answer.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { logInfo, logWarn } from '../logger.js';
import { brainContextBlock } from '../brain/context.js';
import { currentCoreInstructions } from '../mcp/instructions.js';
import { getSessionProject, projectWorkspace } from '../projects.js';
import { strictChatAllowlistEnabled } from '../session/conversation-access.js';
import { setChatsTrusted } from '../session/trusted-chats.js';
import { notifyChanged } from '../session/recorder.js';
import {
  appendEvent, bindSessionProject, createSession, getSession, MAX_USER_MESSAGE_CHARS, readEvents, upsertMessageEvent
} from '../session/store.js';
import {
  API_CHAT_APPROVAL_MODES, API_CONVERSATION_PREFIX, defaultMarksAiModel, isApiConversationId, type ApiChatApprovalDecision, type ApiChatApprovalMode,
  type ApiChatEffort, type ApiChatView
} from '../../shared/api-chat.js';
import type { SessionEvent, TurnOutcome } from '../../shared/session.js';
import { ApprovalGate, type ApprovalOutcome } from '../agent-engine/approval.js';
import { chatRecords, engineOf, resetChatLedgerForTests, storedChatRecord, updateChatRecord, withoutTurn, type ChatRecord } from '../agent-engine/ledger.js';
import { assistantMessageId, MAX_ASSISTANT_CHARS, storedText, userMessageId } from '../agent-engine/transcript.js';
import { closeInterruptedTurn, recoversOwnTurns } from '../agent-engine/recovery.js';
import { ApiChatHttpError, isRejectedApiKey, serializeApiCompletionRequest, streamCompletion, type ApiChatMessage, type ApiCompletion, type ApiToolCall } from './client.js';
import { apiChatTools, approvalSummary, argsHash, needsApproval, parseToolCall, runApiChatTool, toolDefinitions } from './tools.js';
import { getBrainSettings } from '../brain/settings.js';
import { apiChatCredential, apiChatSettings, noteKeyRequired, noteModelAvailability, noteRecentModel } from './settings.js';
import { currentMarksSystemPrompt } from '../marks-system-prompt.js';
import { suspiciousApprovalAction } from '../approval-suspicious.js';
import { marksLlmApiAddress, marksLlmApiCredential } from '../marksllm-api.js';
import { MARKSAI_API_BASE, marksAiCredential, marksAiStatus, rotateMarksAiCredential } from './marksai-credentials.js';
import type { AgentEngineId } from '../../shared/agent-engine.js';
import { MARKSLLM_MAX_BODY_BYTES } from '../../shared/marksllm-http.js';

export { API_CHAT_SESSIONS_STATE } from '../agent-engine/ledger.js';
export const MAX_API_CHAT_INPUT_CHARS = 100_000;
const CONTEXT_MESSAGES = 60;
const CONTEXT_CHARS = 120_000;
const STREAM_WRITE_MS = 1_000;
const SYSTEM_PROMPT = 'You are chatting with the user through Chat Marks, a desktop app. Answer in plain text or Markdown.';
const MARKSLLM_HISTORY_LIMIT = 30; // max 32 messages including the system and the current user message
const MARKSLLM_MESSAGE_CHARS = 8_192; // local API validates UTF-16 string lengths independently
const MARKSLLM_CONTEXT_NOTICE = 'MarksLLM shortened the conversation history to meet local request limits.';

/** Drop the oldest history only; never trim the current input or the system prompt.
 * Measure the exact JSON bytes streamCompletion sends, not source string lengths.
 */
export function boundedMarksLlmMessages(model: string, history: ApiChatMessage[], current: string):
  { messages: ApiChatMessage[]; omitted: number; shortened: number } {
  if (current.length > MARKSLLM_MESSAGE_CHARS) throw Error('MarksLLM messages are limited to 8192 characters');
  let shortened = 0;
  const previous = history.flatMap(message =>
    (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string'
      ? (() => {
        let content = message.content;
        if (content.length > MARKSLLM_MESSAGE_CHARS) {
          content = content.slice(0, MARKSLLM_MESSAGE_CHARS);
          // Avoid producing an unpaired high surrogate at the character limit.
          if (/[\uD800-\uDBFF]$/.test(content)) content = content.slice(0, -1);
          shortened++;
        }
        return [{ role: message.role, content }];
      })()
      : []);
  const messages: ApiChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT }, ...previous, { role: 'user', content: current }
  ];
  let omitted = 0;
  while (messages.length > MARKSLLM_HISTORY_LIMIT + 2 ||
      Buffer.byteLength(serializeApiCompletionRequest({ model, messages }), 'utf8') > MARKSLLM_MAX_BODY_BYTES) {
    if (messages.length <= 2) throw Error('MarksLLM request exceeds the local API limit');
    messages.splice(1, 1);
    omitted++;
  }
  return { messages, omitted, shortened };
}
/** Completions per turn: each step may call tools; the turn ends with a notice at this cap. */
export const MAX_TOOL_STEPS = 40;
export const DECLINED_RESULT = 'The user declined this action. It was not run.';

const modelId = z.string().min(1).max(200);
type ApiChatEngine = 'cliproxy' | 'marksai' | 'marksllm';

interface RunningTurn {
  turnId: string;
  /** The turn's tool identity, `cosapi:<uuid>`: unforgeable over HTTP (see tools.ts). */
  requestId: string;
  abort: AbortController;
  stopped: boolean;
  /** Settles when Stop is pressed, so a turn never waits on a tool that keeps running. */
  stoppedSignal: Promise<void>;
  stop(): void;
  /** Its paused calls (D4); the shared binding every engine uses. */
  approvals: ApprovalGate;
  done: Promise<TurnOutcome>;
}

let recovery: Promise<void> | null = null;
/** Process memory: the only proof a turn is generating right now. */
const running = new Map<string, RunningTurn>();

/** The session behind an API chat id; anything else is refused by its conversation id. */
async function apiSession(sessionId: string, expected: ApiChatEngine = 'cliproxy'): Promise<{ id: string; conversationId: string }> {
  const session = await getSession(sessionId);
  if (!session || !isApiConversationId(session.conversationId)) throw new Error('This is not an API chat');
  // The registry routes by the same record; this owner never runs another engine's chat.
  if (engineOf(await storedChatRecord(session.id)) !== expected) throw new Error('This chat runs on another engine');
  return { id: session.id, conversationId: session.conversationId };
}

async function chatRecord(sessionId: string): Promise<ChatRecord> {
  const record = await storedChatRecord(sessionId);
  if (record) return record;
  const settings = await apiChatSettings();
  return { model: settings.model, effort: settings.effort };
}

export async function createApiChat(options: { projectId?: string | null; model?: string; sessionId?: string; engine?: ApiChatEngine } = {}): Promise<ApiChatView> {
  await recoverApiChats();
  if (options.projectId) await projectWorkspace(options.projectId);
  const settings = await apiChatSettings();
  const summary = await createSession({ ...(options.sessionId ? { reservedId: options.sessionId } : {}), title: 'New API chat', titleSource: 'fallback', conversationId: `${API_CONVERSATION_PREFIX}${randomUUID()}` });
  if (options.projectId) await bindSessionProject(summary.id, options.projectId);
  const marksAiDefault = options.engine === 'marksai' ? defaultMarksAiModel((await marksAiStatus()).plan) : null;
  const record: ChatRecord = { ...(options.engine && options.engine !== 'cliproxy' ? { engine: options.engine } : {}), model: options.model ?? (options.engine === 'marksllm' ? null : settings.model ?? marksAiDefault), effort: options.engine === 'marksllm' || options.engine === 'marksai' ? null : settings.effort };
  await updateChatRecord(summary.id, () => record);
  // A chat explicitly started from New chat is trusted like a composer opening, once its
  // session is durable and only while strict mode is on. A failed write leaves it untrusted:
  // its tools are then refused by the kernel's strict check, never run.
  if (strictChatAllowlistEnabled()) {
    await setChatsTrusted([summary.conversationId!], true).catch(error =>
      logWarn(`API chat ${summary.id}: not trusted: ${(error as Error).message}`));
  }
  notifyChanged(summary.id);
  return apiChatView(summary.id,options.engine ?? 'cliproxy');
}

export async function apiChatView(sessionId: string, engine: ApiChatEngine = 'cliproxy'): Promise<ApiChatView> {
  const session = await apiSession(sessionId,engine);
  const record = await chatRecord(session.id);
  const turn = running.get(session.id);
  return {
    sessionId: session.id, conversationId: session.conversationId, engine, model: record.model, effort: record.effort, running: !!turn,
    approval: record.approval ?? 'ask', pending: turn?.approvals.view() ?? null
  };
}

/** Model switch per chat: the next request uses it; a running one keeps its own. */
export async function setApiChatSettings(
  sessionId: string,
  patch: { model?: string; effort?: ApiChatEffort | null; approval?: ApiChatApprovalMode },
  engine: ApiChatEngine = 'cliproxy'
): Promise<ApiChatView> {
  const session = await apiSession(sessionId,engine);
  if((engine==='marksllm'||engine==='marksai')&&patch.effort!==undefined&&patch.effort!==null)throw Error(`${engine === 'marksai' ? 'MarksAI' : 'MarksLLM'} does not support reasoning effort`);
  const base = await chatRecord(session.id);
  await updateChatRecord(session.id, record => ({
    ...(record ?? base),
    ...(patch.model !== undefined ? { model: modelId.parse(patch.model) } : {}),
    ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
    ...(patch.approval !== undefined ? { approval: z.enum(API_CHAT_APPROVAL_MODES).parse(patch.approval) } : {})
  }));
  return apiChatView(session.id,engine);
}

/**
 * Answers the one pending approval of a chat's running turn. Only that exact id is accepted:
 * a stale, answered or different id is refused. `always` also switches the chat to `auto`.
 */
export async function approveApiChat(sessionId: string, approvalId: string, decision: ApiChatApprovalDecision, engine: ApiChatEngine = 'cliproxy'): Promise<ApiChatView> {
  const session = await apiSession(sessionId,engine);
  const gate = (): ApprovalGate | null => {
    const approvals = running.get(session.id)?.approvals;
    return approvals?.has(approvalId) ? approvals : null;
  };
  if (!gate()) throw new Error('This approval is no longer pending');
  if (gate()?.view()?.suspicious && decision !== 'deny') throw new Error('Suspicious — approve in the original chat');
  if (decision === 'always') await setApiChatSettings(session.id, { approval: 'auto' },engine);
  // The settings write awaited: Stop may have answered it meanwhile.
  if (gate()?.view()?.suspicious && decision !== 'deny') throw new Error('Suspicious request requires CEO approval in the original chat');
  if (!gate()?.answer(approvalId, decision)) throw new Error('This approval is no longer pending');
  return apiChatView(session.id,engine);
}

/**
 * The chat's own canonical history as model context: questions and settled answers only,
 * newest kept within the message and character bounds, in the order they were written. Tool
 * traffic is not replayed; a turn's several answer steps are joined into one assistant message.
 */
export async function apiChatContext(sessionId: string): Promise<ApiChatMessage[]> {
  const events = await readEvents(sessionId, { kinds: ['user_message', 'assistant_message'] });
  const order = (event: SessionEvent): number => ('origin' in event ? event.origin : undefined) ?? event.seq;
  const rows = events
    // Slash command entries (`slash-` turns, api-chat/slash-commands.ts) are the app's own notes, never model context.
    .filter(event => !('messageId' in event && typeof event.messageId === 'string' && event.messageId.includes(':slash-')))
    .filter(event => event.kind === 'user_message' || (event.kind === 'assistant_message' && (event.final === true || event.state === 'final')))
    .sort((left, right) => order(left) - order(right));
  const kept: ApiChatMessage[] = [];
  let chars = 0;
  let joinedTurn: string | undefined;
  for (let index = rows.length - 1; index >= 0 && kept.length < CONTEXT_MESSAGES; index--) {
    const event = rows[index]!;
    if (event.kind !== 'user_message' && event.kind !== 'assistant_message') continue;
    const text = event.message.text;
    if (!text.trim()) continue;
    if (chars + text.length > CONTEXT_CHARS) break;
    chars += text.length;
    const first = kept[0];
    if (event.kind === 'assistant_message' && first?.role === 'assistant' && event.turnId && event.turnId === joinedTurn) {
      first.content = `${text}\n\n${first.content ?? ''}`;
      continue;
    }
    joinedTurn = event.kind === 'assistant_message' ? event.turnId : undefined;
    kept.unshift(event.kind === 'user_message' ? { role: 'user', content: text } : { role: 'assistant', content: text });
  }
  return kept;
}

/**
 * The turn's system message: the short Chat Marks line, then (when tools are offered) the Core
 * instructions and the chat's project folder in the virtual form the tools take.
 */
async function systemPrompt(sessionId: string): Promise<string> {
  const names = [...apiChatTools().keys()];
  const marks = currentMarksSystemPrompt('cliproxy', names);
  if (!names.length) return [marks, SYSTEM_PROMPT].filter(Boolean).join('\n\n');
  const project = await getSessionProject(sessionId);
  const core = await currentCoreInstructions().catch(error => {
    logWarn(`API chat ${sessionId}: Core instructions unavailable: ${(error as Error).message}`);
    return '';
  });
  return [
    marks,
    `${SYSTEM_PROMPT} You can use this computer's local tools through function calls: ${names.join(', ')}. ` +
      'Other tools the instructions below may name are not available in this chat. Call tools one step at a time and keep going until the task is done; ' +
      'edits and commands may wait for the user\'s approval, and a declined action was not run.',
    core,
    project
      ? `Selected project directory: ${project.virtual}\nStart there and use this directory as your default working directory (the tools take paths in this form). ` +
        'Before working on a task, read the AGENTS.md at its root if there is one, and follow it. ' +
        'This project association grants no additional filesystem permissions.'
      : ''
  ].filter(Boolean).join('\n\n');
}

/** Starts one turn. Resolves once the question is recorded; `done` settles with the turn. */
export async function sendApiChat(sessionId: string, text: string, fetchImpl?: typeof fetch, engine: ApiChatEngine = 'cliproxy'): Promise<{ turnId: string; done: Promise<TurnOutcome> }> {
  await recoverApiChats();
  if (!text.trim() || text.length > MAX_API_CHAT_INPUT_CHARS) throw new Error('Write a message of up to 100,000 characters');
  const session = await apiSession(sessionId,engine);
  // Check and claim with no await between: one turn per chat.
  if (running.has(session.id)) throw new Error('This chat is still answering');
  const turnId = `api-${randomUUID()}`;
  let stop!: () => void;
  const stoppedSignal = new Promise<void>(resolve => { stop = resolve; });
  const turn: RunningTurn = {
    turnId, requestId: `cosapi:${randomUUID()}`, abort: new AbortController(), stopped: false, stoppedSignal, stop,
    approvals: new ApprovalGate(() => notifyChanged(session.id)), done: Promise.resolve('failed')
  };
  running.set(session.id, turn);
  let started = false;
  try {
    const record = await chatRecord(session.id);
    const settings = await apiChatSettings();
    const model = record.model ?? (engine === 'marksllm' ? null : settings.model);
    if (!model) throw new Error('Choose a model for this chat first');
    const localEndpoint = engine === 'marksllm' ? marksLlmApiAddress() : null;
    const endpoint = engine === 'marksllm' ? (localEndpoint ? localEndpoint + '/v1' : null) : engine === 'marksai' ? MARKSAI_API_BASE : settings.endpoint;
    if(!endpoint)throw Error('MarksLLM is not running');
    const credential = engine === 'marksllm' ? marksLlmApiCredential() : undefined;
    if(engine==='marksllm'&&!credential)throw Error('MarksLLM credential unavailable');
    // Chat Marks: optional Brain context each turn (H1c, `autoInject`), framed as data.
    const localContext = engine === 'marksllm'
      ? boundedMarksLlmMessages(model, await apiChatContext(session.id), text) : null;
    const messages: ApiChatMessage[] = localContext?.messages ??
      [{ role: 'system', content: [await systemPrompt(session.id), await brainContextBlock(text, undefined, undefined, session.id)].filter(Boolean).join('\n\n') },
        ...await apiChatContext(session.id), { role: 'user', content: text }];
    const startedAt = Date.now();
    // Open in the ledger before the boundary exists, so a crash after it is always closed.
    await updateChatRecord(session.id, current => ({ ...(current ?? record), openTurn: { turnId, startedAt } }));
    await upsertMessageEvent(session.id, {
      time: startedAt, source: 'app', kind: 'user_message', messageId: userMessageId(turnId),
      message: await storedText(session.id, text, MAX_USER_MESSAGE_CHARS)
    });
    await appendEvent(session.id, { time: Date.now(), source: 'app', kind: 'turn_start', turnId });
    started = true;
    if (localContext && (localContext.omitted || localContext.shortened)) {
      await appendEvent(session.id, { time: Date.now(), source: 'app', kind: 'note', turnId,
        message: await storedText(session.id, `${MARKSLLM_CONTEXT_NOTICE} ${localContext.omitted} oldest message(s) omitted; ${localContext.shortened} earlier message(s) shortened to 8192 characters; your current message was kept.`, 400)
      });
    }
    notifyChanged(session.id);
    turn.done = runTurn(session, turn, { endpoint, model, effort: engine === 'marksllm' || engine === 'marksai' ? null : record.effort, messages, engine, ...(credential?{credential}:{}) }, fetchImpl);
    return { turnId, done: turn.done };
  } catch (error) {
    if (started) await endTurn(session.id, turnId, 'failed').catch(() => undefined);
    else await updateChatRecord(session.id, current => withoutTurn(current)).catch(() => undefined);
    running.delete(session.id);
    throw error;
  }
}

/**
 * Stop is local and exact: it aborts this process's own request for that chat and answers a
 * pending approval as stopped. A tool already running is not killed: it finishes under the
 * kernel's own custody (an exec child keeps its session ownership) and records its row.
 */
export function stopApiChat(sessionId: string): boolean {
  const turn = running.get(sessionId);
  if (!turn) return false;
  turn.stopped = true;
  turn.abort.abort();
  turn.approvals.stop();
  turn.stop();
  return true;
}

async function writeAnswer(sessionId: string, turnId: string, step: number, text: string, final: boolean): Promise<void> {
  await upsertMessageEvent(sessionId, {
    time: Date.now(), source: 'app', kind: 'assistant_message', turnId, messageId: assistantMessageId(turnId, step),
    message: await storedText(sessionId, text, MAX_ASSISTANT_CHARS), state: final ? 'final' : 'streaming', final
  });
  notifyChanged(sessionId);
}

interface TurnRequest { endpoint: string; model: string; effort: ApiChatEffort | null; messages: ApiChatMessage[]; engine: AgentEngineId; credential?: string }

/** One completion of the turn, streamed into its own message; partial text stays, settled. */
async function streamStep(sessionId: string, turn: RunningTurn, step: number, request: TurnRequest, key: string | null, fetchImpl?: typeof fetch): Promise<ApiCompletion> {
  let latest = '';
  let written = '';
  let timer: NodeJS.Timeout | null = null;
  let writes: Promise<void> = Promise.resolve();
  const flush = (): void => {
    timer = null;
    if (latest === written) return;
    const text = latest;
    written = text;
    writes = writes.then(() => writeAnswer(sessionId, turn.turnId, step, text, false)).catch(error =>
      logWarn(`API chat ${sessionId}: streaming text not stored: ${(error as Error).message}`));
  };
  try {
    const tools = request.engine==='marksllm'?[]:toolDefinitions(apiChatTools());
    const options = {
      baseUrl: request.endpoint,
      key,
      request: { model: request.model, messages: request.messages, reasoningEffort: request.effort, ...(tools.length ? { tools } : {}) },
      signal: turn.abort.signal,
      onText: (text: string) => {
        latest = text;
        timer ??= setTimeout(flush, STREAM_WRITE_MS);
      },
      fetchImpl
    };
    let completion: ApiCompletion;
    try {
      completion = await streamCompletion(options);
    } catch (error) {
      // 401 arrives before the SSE body can expose text. A partial answer must never be replayed.
      if (request.engine !== 'marksai' || latest || turn.abort.signal.aborted) throw error;
      if (isRejectedApiKey(error)) {
        const rotated = await rotateMarksAiCredential(fetchImpl, key);
        completion = await streamCompletion({ ...options, key: rotated });
      } else if (error instanceof TypeError || error instanceof ApiChatHttpError && error.status >= 500) {
        await new Promise<void>(resolve => setTimeout(resolve, 500));
        if (turn.abort.signal.aborted) throw error;
        completion = await streamCompletion(options);
      } else throw error;
    }
    latest = completion.text;
    return completion;
  } finally {
    if (timer) clearTimeout(timer);
    await writes;
    try {
      if (latest) await writeAnswer(sessionId, turn.turnId, step, latest, true);
    } catch (error) {
      logWarn(`API chat ${sessionId}: answer not stored: ${(error as Error).message}`);
    }
  }
}

/** Waits for the user's answer to one call; Stop answers `stop`. */
function askApproval(turn: RunningTurn, call: ApiToolCall, name: string, args: Record<string, unknown>): Promise<ApprovalOutcome> {
  if (turn.stopped) return Promise.resolve('stop');
  const { summary, files } = approvalSummary(name, args);
  return turn.approvals.request({ turnId: turn.turnId, toolCallId: call.id, tool: name, summary, files, action: args });
}

/** One tool call to its result text for the model, or null when Stop ended the turn. */
async function executeCall(session: { id: string; conversationId: string }, turn: RunningTurn, call: ApiToolCall): Promise<string | null> {
  const tools = apiChatTools();
  const parsed = await parseToolCall(call, tools);
  const caller = { requestId: turn.requestId, conversationId: session.conversationId, sessionId: session.id, messageId: assistantMessageId(turn.turnId) };
  if (!parsed.ok) return parsed.error;
  // Auto mode is a convenience for routine calls, never blanket consent for
  // suspicious actions. This includes normally read-only tools (e.g. a
  // credential-file read) that otherwise skip the mutating-tool approval gate.
  const suspect = suspiciousApprovalAction(`${parsed.tool.name}\n${JSON.stringify(parsed.args)}`);
  if (suspect || needsApproval(parsed.tool.name, parsed.args) && (
    (parsed.tool.name === 'memory_save' && getBrainSettings().askBeforeSaving) ||
    ((await storedChatRecord(session.id))?.approval ?? 'ask') !== 'auto'
  )) {
    const approvedHash = argsHash(parsed.tool.name, parsed.args);
    const decision = await askApproval(turn, call, parsed.tool.name, parsed.args);
    if (decision === 'stop' || decision === 'resolved' || turn.stopped) return null;
    if (decision === 'deny') return DECLINED_RESULT;
    // An approval covers exactly the arguments it showed.
    if (approvedHash !== argsHash(parsed.tool.name, parsed.args)) return 'APPROVAL_MISMATCH: the action changed after approval and was not run.';
  }
  if (turn.stopped) return null;
  const work = runApiChatTool(caller, parsed);
  const settled = await Promise.race([work, turn.stoppedSignal.then(() => null)]);
  return settled ? settled.text : null;
}

async function runTurn(session: { id: string; conversationId: string }, turn: RunningTurn, request: TurnRequest, fetchImpl?: typeof fetch): Promise<TurnOutcome> {
  const sessionId = session.id;
  const messages = [...request.messages];
  let outcome: TurnOutcome = 'completed';
  let failure: string | null = null;
  let capped = false;
  let noted = false;
  // The turn's endpoint was frozen before execution. Never select a credential
  // from mutable global settings after the request has already captured it.
  let key: string | null = null;
  try {
    // Mesh requires its own live bearer. A rejected lookup must settle the turn
    // before any completion HTTP request; CLIProxy alone permits an absent key.
    key = request.engine === 'marksllm' ? request.credential ?? null : request.engine === 'marksai' ? await marksAiCredential(fetchImpl) : await apiChatCredential(request.endpoint);
    if(request.engine==='marksllm'&&!key)throw Error('MarksLLM credential unavailable');
    for (let step = 0; ; step++) {
      if (step >= MAX_TOOL_STEPS) { capped = true; break; }
      const completion = await streamStep(sessionId, turn, step, { ...request, messages }, key, fetchImpl);
      if (!noted) {
        noted = true;
        await noteModelAvailability(request.endpoint, request.model, { ok: true }).catch(() => undefined);
        await noteRecentModel(request.model).catch(() => undefined);
      }
      if (!completion.toolCalls.length || turn.stopped) break;
      messages.push({ role: 'assistant', content: completion.text || null, tool_calls: completion.toolCalls });
      for (const call of completion.toolCalls) {
        const content = await executeCall(session, turn, call);
        if (content === null) break;
        messages.push({ role: 'tool', tool_call_id: call.id, content });
      }
      if (turn.stopped) break;
    }
    if (turn.stopped) outcome = 'stopped';
  } catch (error) {
    if (turn.stopped) outcome = 'stopped';
    else {
      outcome = 'failed';
      failure = request.engine === 'marksai' && error instanceof ApiChatHttpError && error.code === 'usage_limit_exceeded'
        ? await (async () => {
          const quota = await marksAiStatus();
          const limit = quota.dailyLimitUsd === null ? 'daily limit' : `US$${quota.dailyLimitUsd}/day per installation`;
          const retry = error.retryAfter === undefined ? '' : ` Retry after ${Math.ceil(error.retryAfter)} seconds.`;
          const reset = error.resetAt ? ` Resets at ${error.resetAt}.` : '';
          return `MarksAI ${limit} reached.${retry}${reset}`;
        })()
        : error instanceof Error ? error.message : String(error);
      if (!key && error instanceof ApiChatHttpError && error.status === 401) noteKeyRequired(request.endpoint);
      await noteModelAvailability(request.endpoint, request.model, { ok: false, error: failure }).catch(() => undefined);
    }
  }
  try {
    if (failure) {
      await appendEvent(sessionId, {
        time: Date.now(), source: 'app', kind: 'chat_error', turnId: turn.turnId, recoverable: false,
        message: await storedText(sessionId, `The API chat request failed: ${failure}`, 2000)
      });
    }
    // The cap ends the turn cleanly (completed): nothing failed, the model just has not finished.
    if (capped) {
      await appendEvent(sessionId, {
        time: Date.now(), source: 'app', kind: 'note', turnId: turn.turnId,
        message: await storedText(sessionId, `The model used ${MAX_TOOL_STEPS} tool steps in this turn without finishing. Send a message to let it continue.`, 2000)
      });
    }
  } catch (error) {
    logWarn(`API chat ${sessionId}: turn notice not stored: ${(error as Error).message}`);
  }
  turn.approvals.stop();
  await endTurn(sessionId, turn.turnId, outcome).catch(error =>
    logWarn(`API chat ${sessionId}: turn end not stored: ${(error as Error).message}`));
  if (running.get(sessionId) === turn) running.delete(sessionId);
  notifyChanged(sessionId);
  return outcome;
}

async function endTurn(sessionId: string, turnId: string, outcome: TurnOutcome, detail?: string): Promise<void> {
  await appendEvent(sessionId, { time: Date.now(), source: 'app', kind: 'turn_end', turnId, outcome, ...(detail ? { detail } : {}) });
  await updateChatRecord(sessionId, current => withoutTurn(current));
  notifyChanged(sessionId);
}

/** Closes every turn the previous process left open. Once per process; sends wait for it. */
export function recoverApiChats(): Promise<void> {
  recovery ??= (async () => {
    // Engine-neutral: no backend session survives this process, so every engine's open turn closes
    // here, except an engine that recovers its own (Codex resumes its thread).
    for (const [sessionId, record] of Object.entries(await chatRecords())) {
      const open = record.openTurn;
      if (!open || running.has(sessionId) || recoversOwnTurns(engineOf(record))) continue;
      try {
        if (await closeInterruptedTurn(sessionId, open.turnId, 'Chat Marks closed before the API answer finished')) {
          logInfo(`API chat ${sessionId}: closed turn ${open.turnId} left open by the previous run as interrupted`);
        }
      } catch (error) {
        logWarn(`API chat ${sessionId}: open turn not recovered: ${(error as Error).message}`);
      }
    }
  })();
  return recovery;
}

export function resetApiChatExecutorForTests(): void {
  for (const turn of running.values()) { turn.stopped = true; turn.abort.abort(); turn.approvals.stop(); turn.stop(); }
  running.clear();
  resetChatLedgerForTests();
  recovery = null;
}
