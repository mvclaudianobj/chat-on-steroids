import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getConfig } from '../config.js';
import { listProjects } from '../projects.js';
import { getSession } from '../session/store.js';
import { onSessionChange } from '../session/recorder.js';
import { RequestError } from '../control-request-error.js';
import type { ControlApiEvent, ControlApiEvents, ControlApiSessionDetail } from '../../shared/control-api.js';
import { currentCaller } from './call-context.js';
import { REASONING_EFFORTS } from '../../shared/session.js';
import { AGENT_ENGINE_IDS } from '../../shared/agent-engine.js';
import { fail, failIdentity, guard, ok, type SurfaceRegistrar, type ToolResult } from './kernel.js';

/** The CEO-designated Empresa project, shared with the Company's approval scope. */
const COMPANY_PREFIX = '436fdcf5';
const id = z.string().regex(/^[0-9a-z-]{8,64}$/);
const content = z.string().min(1).max(64_000);
const messageId = z.string().uuid().refine(value => value === value.toLowerCase());
const modelFields = { model: z.string().min(1).max(80).optional(), reasoningEffort: z.enum(REASONING_EFFORTS).optional() };
const statusSchema = z.object({ sessionId: id }).strict();
const sendSchema = z.object({ id: messageId.optional(), sessionId: id, text: content, interrupt: z.boolean().optional(),
  delivery: z.enum(['queue', 'immediate']).optional() }).strict();
const newSchema = z.object({ id: messageId.optional(), text: content, engine: z.enum(AGENT_ENGINE_IDS).optional(),
  title: z.string().trim().min(1).max(160).optional(), ...modelFields }).strict();
const waitSchema = z.object({ sessionId: id, from: z.number().int().min(0).max(10_000_000).optional(), timeoutSeconds: z.number().int().min(1).max(60).optional() }).strict();

function enabled(): boolean {
  const { enabled, allowActions, coreTools } = getConfig().controlApi;
  return enabled && allowActions && coreTools === true;
}

/** Authentication proves the calling conversation, rather than accepting an id supplied by the model. */
async function companyOwner(): Promise<string> {
  if (!enabled()) throw new RequestError(403, 'core_tools_disabled');
  const caller = currentCaller();
  if (!caller.conversationId || !caller.sessionId || !caller.requestId) throw new RequestError(403, 'caller_unverified');
  const session = await getSession(caller.sessionId);
  if (!session || session.conversationId !== caller.conversationId || !session.projectId || session.endedAt !== null) {
    throw new RequestError(403, 'caller_unverified');
  }
  const matches = (await listProjects()).filter(project => project.id.startsWith(COMPANY_PREFIX) && !project.ungrouped);
  if (matches.length !== 1 || session.projectId !== matches[0]!.id) throw new RequestError(403, 'company_project_required');
  if (!enabled()) throw new RequestError(403, 'core_tools_disabled');
  return session.projectId;
}

async function companyTarget(projectId: string, sessionId: string, callerId: string | null): Promise<void> {
  if (sessionId === callerId) throw new RequestError(409, 'self_target_forbidden');
  const session = await getSession(sessionId);
  if (!session || session.endedAt !== null || session.projectId !== projectId) {
    throw new RequestError(404, 'session_not_found');
  }
}

/** Recheck before the side effect, after the HTTP API's serialized action wait. */
async function scopedAction(body: Record<string, unknown>, sessionId?: string): Promise<ToolResult> {
  // Lazy: the control API and reads load the engine registry, which would cycle with the engines' own MCP surface.
  const { actionRateLimited, runAction } = await import('../control-api.js');
  if (actionRateLimited()) throw new RequestError(429, 'rate_limited');
  const reply = await runAction(async () => {
    if (getConfig().readOnly === true) throw new RequestError(403, 'read_only');
    const projectId = await companyOwner();
    if (sessionId) await companyTarget(projectId, sessionId, currentCaller().sessionId ?? null);
    // Lazy: control-actions pulls the engine registry, which must not load while this surface is imported.
    const { serveAction } = await import('../control-actions.js');
    const result = await serveAction('POST', '/v1/inputs', body);
    if (!result) throw new RequestError(404, 'not_found');
    return result;
  });
  if (reply.status >= 400) return fail(JSON.stringify(reply.body));
  return ok(JSON.stringify(reply.body));
}

async function detail(projectId: string, sessionId: string): Promise<ControlApiSessionDetail> {
  await companyTarget(projectId, sessionId, currentCaller().sessionId ?? null);
  const result = await (await import('../control-reads.js')).serveRead(`/v1/sessions/${sessionId}`, new URLSearchParams('live=1'));
  if (!result) throw new RequestError(404, 'session_not_found');
  return result as ControlApiSessionDetail;
}

async function events(sessionId: string, from?: number): Promise<ControlApiEvents> {
  const result = await (await import('../control-reads.js')).serveRead(`/v1/sessions/${sessionId}/events`, new URLSearchParams({
    ...(from === undefined ? {} : { from: String(from) }), limit: from === undefined ? '1' : '100'
  }));
  if (!result) throw new RequestError(404, 'session_not_found');
  return result as ControlApiEvents;
}

/** Return a witnessed turn-end, never infer completion from elapsed time or an empty queue. */
async function waitForAnswer(projectId: string, sessionId: string, from: number, timeoutMs: number): Promise<object> {
  let cursor = from;
  let final: ControlApiEvent | undefined;
  let completed: ControlApiEvent | undefined;
  let notify: (() => void) | null = null;
  const unsubscribe = onSessionChange(change => {
    if (change.allTranscripts || change.sessionIds?.includes(sessionId)) notify?.();
  });
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      await companyOwner();
      await companyTarget(projectId, sessionId, currentCaller().sessionId ?? null);
      for (let i = 0; i < 10; i++) {
        const page = await events(sessionId, cursor);
        if (!page.events.length) break;
        for (const event of [...page.events].sort((a, b) => a.seq - b.seq)) {
          if (event.seq < cursor) continue;
          if (event.kind === 'assistant_message' && event.final) final = event;
          if (event.kind === 'turn_end') { completed = event; break; }
        }
        if (completed) break;
        if (page.nextFrom <= cursor) break;
        cursor = page.nextFrom;
        if (page.events.length < 100) break;
      }
      if (completed) {
        await companyOwner();
        await companyTarget(projectId, sessionId, currentCaller().sessionId ?? null);
        return { completed: true, outcome: completed.outcome ?? null, turnId: completed.turnId ?? null,
          answer: final && (!completed.turnId || !final.turnId || final.turnId === completed.turnId) ? final.message?.text ?? null : null,
          nextFrom: Math.max(cursor, completed.seq + 1) };
      }
      const left = Math.min(1_000, deadline - Date.now());
      if (left <= 0) break;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { notify = null; resolve(); }, left);
        notify = () => { clearTimeout(timer); notify = null; resolve(); };
      });
    }
    return { completed: false, reason: 'timeout', nextFrom: cursor };
  } finally {
    unsubscribe();
  }
}

/** The Core endpoint's own authenticated model calls, without exposing the local API token. */
export function registerChatmarksControl(reg: SurfaceRegistrar): void {
  if (!(reg.ctx.exposedCoreChatTools ?? getConfig().controlApi.coreTools === true)) return;
  const execute = (name: string, run: () => Promise<ToolResult>): Promise<ToolResult> => guard(name, async () => {
    try { return await run(); }
    catch (error) {
      if (error instanceof RequestError) {
        return error.code === 'caller_unverified' ? failIdentity(`CALLER_UNVERIFIED: ${error.code}`)
          : fail(JSON.stringify({ status: error.status, error: error.code, ...(error.detail ? { detail: error.detail } : {}) }));
      }
      throw error;
    }
  });
  reg.register('chatmarks_send', {
    description: 'Submits a message to another chat in Empresa. delivery=queue stores it for a safe boundary and combines queued messages; busy Goal/Loop chats default to queue. interrupt=true joins a running answer. Optional UUID idempotency key. The result reports outbox admission, not delivery.',
    inputSchema: sendSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, args => execute('chatmarks_send', async () => {
    if (reg.ctx.readOnly) return fail('TOOL_DISABLED: chatmarks_send requires Read-only mode off.');
    const projectId = await companyOwner();
    await companyTarget(projectId, args.sessionId, currentCaller().sessionId ?? null);
    return scopedAction({ id: args.id ?? randomUUID(), sessionId: args.sessionId, text: args.text,
      ...(args.interrupt ? { interrupt: true } : {}), ...(args.delivery ? { delivery: args.delivery } : {}) }, args.sessionId);
  }));
  reg.register('chatmarks_new_chat', {
    description: 'Creates a chat in Empresa with an initial message. ChatGPT is the default engine; API agents can be selected with engine. Optional UUID idempotency key. The result contains the session id and admission receipt.',
    inputSchema: newSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, args => execute('chatmarks_new_chat', async () => {
    if (reg.ctx.readOnly) return fail('TOOL_DISABLED: chatmarks_new_chat requires Read-only mode off.');
    const projectId = await companyOwner();
    return scopedAction({ id: args.id ?? randomUUID(), projectId, text: args.text,
      ...(args.engine ? { engine: args.engine } : {}), ...(args.title ? { title: args.title } : {}),
      ...(args.model ? { model: args.model } : {}), ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}) });
  }));
  reg.register('chatmarks_status', {
    description: 'Returns the recorded state and live turn controls of another chat in the Empresa project. Secrets and control API tokens are not included.',
    inputSchema: statusSchema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, args => execute('chatmarks_status', async () => {
    if ((await import('../control-api.js')).rateLimited()) throw new RequestError(429, 'rate_limited');
    const projectId = await companyOwner();
    const result = await detail(projectId, args.sessionId);
    await companyOwner();
    await companyTarget(projectId, args.sessionId, currentCaller().sessionId ?? null);
    return ok(JSON.stringify({ sessionId: result.session.id, title: result.session.title,
      lastTurnOutcome: result.session.lastTurnOutcome, live: result.live ?? null }));
  }));
  reg.register('chatmarks_wait', {
    description: 'Waits up to 60 seconds for a recorded turn-end event on another Empresa chat. The from cursor identifies the event position; a timeout returns the next cursor.',
    inputSchema: waitSchema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, args => execute('chatmarks_wait', async () => {
    if ((await import('../control-api.js')).rateLimited()) throw new RequestError(429, 'rate_limited');
    const projectId = await companyOwner();
    await companyTarget(projectId, args.sessionId, currentCaller().sessionId ?? null);
    const from = args.from ?? (await events(args.sessionId)).nextFrom;
    const result = await waitForAnswer(projectId, args.sessionId, from, (args.timeoutSeconds ?? 30) * 1_000);
    return ok(JSON.stringify(result));
  }));
  reg.register('chatmarks_session_import', {
    description: 'Read-only discovery of bounded MarksCode/OpenCode, Claude Code and Codex CLI session imports. Actions expose source lists, paged filtered sessions and redacted untrusted previews. Importing or exporting is performed by a person in the Chat Marks window.',
    inputSchema: z.discriminatedUnion('action', [
      z.object({action:z.literal('sources')}).strict(),
      z.object({action:z.literal('sessions'),sourceId:z.string().regex(/^[a-f0-9]{24}$/),
        query:z.string().max(200).optional(),page:z.number().int().min(0).max(10000).optional()}).strict(),
      z.object({action:z.literal('preview'),sourceId:z.string().regex(/^[a-f0-9]{24}$/),
        sessionId:z.string().min(1).max(200).regex(/^[A-Za-z0-9_:.@-]+$/)}).strict()
    ]),
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false}
  }, args => execute('chatmarks_session_import', async () => {
    await companyOwner();
    const { listSessionImportDatabases, listSessionImports } = await import('../session-import/catalog.js');
    const { readSessionImportPreview } = await import('../session-import/brief.js');
    let result;
    if (args.action === 'sources') result = listSessionImportDatabases();
    else if (args.action === 'sessions') result = listSessionImports(args.sourceId,args.query ?? '',args.page ?? 0);
    else result = readSessionImportPreview(args.sourceId,args.sessionId);
    await companyOwner();
    return ok(JSON.stringify(result));
  }));
}
