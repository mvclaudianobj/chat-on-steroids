import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getConfig } from '../config.js';
import { listProjects } from '../projects.js';
import { getSession, slotAuthorityOfSession } from '../session/store.js';
import { getCompany } from '../company-store.js';
import { onSessionChange } from '../session/recorder.js';
import { RequestError } from '../control-request-error.js';
import type { ControlApiEvent, ControlApiEvents, ControlApiSessionDetail, ControlApiSessionHistory } from '../../shared/control-api.js';
import { currentCaller } from './call-context.js';
import { REASONING_EFFORTS } from '../../shared/session.js';
import { AGENT_ENGINE_IDS } from '../../shared/agent-engine.js';
import { companyChiefSchema, companyRoleAssignmentSchema, companyRoleSchema, companySeatSchema } from '../../shared/company.js';
import { fail, failIdentity, guard, ok, type SurfaceRegistrar, type ToolResult } from './kernel.js';

/** The CEO-designated Empresa project, shared with the Company's approval scope. */
const COMPANY_PREFIX = '436fdcf5';
const id = z.string().regex(/^[0-9a-z-]{8,64}$/);
const content = z.string().min(1).max(64_000);
const messageId = z.string().uuid().refine(value => value === value.toLowerCase());
const modelFields = { model: z.string().min(1).max(80).optional(), reasoningEffort: z.enum(REASONING_EFFORTS).optional() };
const statusSchema = z.object({ sessionId: id }).strict();
const historySchema = z.object({ sessionId: id, from: z.number().int().min(0).max(10_000_000).default(0),
  limit: z.number().int().min(1).max(50).default(25) }).strict();
const sendSchema = z.object({ id: messageId.optional(), sessionId: id, text: content, interrupt: z.boolean().optional(),
  delivery: z.enum(['queue', 'immediate']).optional() }).strict();
const newSchema = z.object({ id: messageId.optional(), text: content, engine: z.enum(AGENT_ENGINE_IDS).optional(),
  title: z.string().trim().min(1).max(160).optional(), projectPrincipal: companyChiefSchema.optional(),
  slot: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(), ...modelFields })
  .strict().refine(args => args.engine === undefined || args.slot === undefined,
    { path: ['slot'], message: 'slot is only available for ChatGPT chats' });
const waitSchema = z.object({ sessionId: id, from: z.number().int().min(0).max(10_000_000).optional(), timeoutSeconds: z.number().int().min(1).max(60).optional() }).strict();
const companyControlSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('read') }).strict(),
  z.object({ action: z.literal('read_chat'), sessionId: id }).strict(),
  z.object({ action: z.literal('read_bindings') }).strict(),
  z.object({ action: z.literal('configure_seats'), name: z.string().trim().min(1).max(100), seatCount: z.number().int().min(1).max(10) }).strict(),
  z.object({ action: z.literal('assign_role'), role: companyRoleSchema, assignment: companyRoleAssignmentSchema }).strict(),
  z.object({ action: z.literal('set_worker_limits'), maxWorkers: z.number().int().min(1).max(8), globalMaxWorkers: z.number().int().min(0).max(64) }).strict(),
  z.object({ action: z.literal('set_goal'), sessionId: id, enabled: z.boolean(), mode: z.enum(['goal', 'loop']) }).strict(),
  z.object({ action: z.literal('set_access'), sessionId: id, mode: z.enum(['blocked', 'trusted', 'normal']) }).strict(),
  z.object({ action: z.literal('confirm_bindings'), entries: z.array(z.object({ seat: companySeatSchema,
    sessionId: id, conversationId: z.string().min(1).max(160) }).strict()).min(1).max(10) }).strict(),
  z.object({ action: z.literal('revoke_binding'), seat: companySeatSchema }).strict(),
  z.object({ action: z.literal('bind_role_chat'), principal: companyRoleSchema, sessionId: id.nullable() }).strict()
]);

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

async function companyPrincipal(value: z.infer<typeof companyChiefSchema> | undefined): Promise<void> {
  if (!value) return;
  const { company } = await getCompany();
  if (!company.seats.includes(value) && !company.roles.some(role => role === value))
    throw new RequestError(404, 'company_principal_not_found');
}

async function companyTarget(projectId: string, sessionId: string, callerId: string | null): Promise<void> {
  if (sessionId === callerId) throw new RequestError(409, 'self_target_forbidden');
  const session = await getSession(sessionId);
  if (!session || session.endedAt !== null || session.projectId !== projectId) {
    throw new RequestError(404, 'session_not_found');
  }
}

type SessionSlotAuthority = NonNullable<Awaited<ReturnType<typeof slotAuthorityOfSession>>>;

/** Slot numbers are read from the durable session owner, never from model arguments or titles. */
async function companyTargetSlot(projectId: string, sessionId: string, callerId: string | null): Promise<SessionSlotAuthority> {
  await companyTarget(projectId, sessionId, callerId);
  const authority = await slotAuthorityOfSession(sessionId);
  if (!authority) throw new RequestError(404, 'session_not_found');
  return authority;
}

async function callerSlot(sessionId: string): Promise<SessionSlotAuthority> {
  const authority = await slotAuthorityOfSession(sessionId);
  if (!authority) throw new RequestError(403, 'caller_unverified');
  return authority;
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

async function events(sessionId: string, from?: number, limit?: number, kinds?: string): Promise<ControlApiEvents> {
  const result = await (await import('../control-reads.js')).serveRead(`/v1/sessions/${sessionId}/events`, new URLSearchParams({
    ...(from === undefined ? {} : { from: String(from) }),
    limit: String(limit ?? (from === undefined ? 1 : 100)),
    ...(kinds ? { kinds } : {})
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
    description: 'Submits a message to another chat in Empresa. delivery=queue stores it for a safe boundary and combines queued messages; any busy chat defaults to queue. interrupt=true joins a running answer. Optional UUID idempotency key. The result reports outbox admission, not delivery.',
    inputSchema: sendSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, args => execute('chatmarks_send', async () => {
    if (reg.ctx.readOnly) return fail('TOOL_DISABLED: chatmarks_send requires Read-only mode off.');
    const projectId = await companyOwner();
    await companyTarget(projectId, args.sessionId, currentCaller().sessionId ?? null);
    return scopedAction({ id: args.id ?? randomUUID(), sessionId: args.sessionId, text: args.text,
      ...(args.interrupt ? { interrupt: true } : {}), ...(args.delivery ? { delivery: args.delivery } : {}) }, args.sessionId);
  }));
  reg.register('chatmarks_new_chat', {
    description: 'Creates a chat in Empresa with an initial message. ChatGPT is the default engine; API agents can be selected with engine. For ChatGPT, slot selects an exact ready account slot (1, 2 or 3); a disconnected slot is refused. Optional projectPrincipal names the configured company seat or role this chat is intended to serve. Optional UUID idempotency key.',
    inputSchema: newSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, args => execute('chatmarks_new_chat', async () => {
    if (reg.ctx.readOnly) return fail('TOOL_DISABLED: chatmarks_new_chat requires Read-only mode off.');
    const projectId = await companyOwner();
    await companyPrincipal(args.projectPrincipal);
    return scopedAction({ id: args.id ?? randomUUID(), projectId, text: args.text,
      ...(args.slot !== undefined ? { slot: args.slot } : {}),
      ...(args.projectPrincipal ? { projectPrincipal: args.projectPrincipal } : {}),
      ...(args.engine ? { engine: args.engine } : {}), ...(args.title ? { title: args.title } : {}),
      ...(args.model ? { model: args.model } : {}), ...(args.reasoningEffort ? { reasoningEffort: args.reasoningEffort } : {}) });
  }));
  reg.register('chatmarks_ask', {
    description: 'Creates a new chat in Empresa with an initial request. Optional slot selects an exact ready ChatGPT account slot (1, 2 or 3); disconnected slots are refused. API agents can be selected with engine. projectPrincipal names the configured company seat or role this chat is intended to serve.',
    inputSchema: newSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  }, args => execute('chatmarks_ask', async () => {
    if (reg.ctx.readOnly) return fail('TOOL_DISABLED: chatmarks_ask requires Read-only mode off.');
    const projectId = await companyOwner();
    await companyPrincipal(args.projectPrincipal);
    return scopedAction({ id: args.id ?? randomUUID(), projectId, text: args.text,
      ...(args.slot !== undefined ? { slot: args.slot } : {}),
      ...(args.projectPrincipal ? { projectPrincipal: args.projectPrincipal } : {}),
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
  reg.register('chatmarks_read_history', {
    description: 'Reads one bounded page of conversation messages and turn boundaries from another chat in the Empresa project, including chats owned by a different account slot. The caller and target must both remain verified Empresa sessions. Slots are reported from durable session ownership; personal and non-Empresa chats are not accessible. This tool cannot change the target chat.',
    inputSchema: historySchema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  }, args => execute('chatmarks_read_history', async () => {
    if ((await import('../control-api.js')).rateLimited()) throw new RequestError(429, 'rate_limited');
    const projectId = await companyOwner();
    const caller = currentCaller();
    if (!caller.sessionId) throw new RequestError(403, 'caller_unverified');
    const callerAuthority = await callerSlot(caller.sessionId);
    const targetAuthority = await companyTargetSlot(projectId, args.sessionId, caller.sessionId);
    const page = await events(args.sessionId, args.from, args.limit,
      'session_start,user_message,assistant_message,turn_start,turn_end');

    // A durable slot move can happen while the event page is read. Do not label or return a page
    // under the stale account ownership that admitted the request.
    if (await companyOwner() !== projectId) throw new RequestError(403, 'caller_unverified');
    const currentCallerAuthority = await callerSlot(caller.sessionId);
    const currentTargetAuthority = await companyTargetSlot(projectId, args.sessionId, caller.sessionId);
    if (currentCallerAuthority.slot !== callerAuthority.slot || currentCallerAuthority.epoch !== callerAuthority.epoch ||
        currentTargetAuthority.slot !== targetAuthority.slot || currentTargetAuthority.epoch !== targetAuthority.epoch) {
      throw new RequestError(409, 'slot_authority_changed');
    }
    const result: ControlApiSessionHistory = {
      sessionId: args.sessionId,
      callerSlot: callerAuthority.slot,
      targetSlot: targetAuthority.slot,
      crossSlot: callerAuthority.slot !== targetAuthority.slot,
      events: page.events,
      total: page.total,
      nextFrom: page.nextFrom
    };
    return ok(JSON.stringify(result));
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
  reg.register('chatmarks_company_control', {
    description: 'Reads Company configuration and chat bindings, or requests a Company change through the existing Local Control API owner. Every change still requires the CEO native confirmation; external cluster/network operations are not available here.',
    inputSchema: companyControlSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  }, args => execute('chatmarks_company_control', async () => {
    const projectId = await companyOwner();
    if (args.action === 'read' || args.action === 'read_chat' || args.action === 'read_bindings') {
      if ((await import('../control-api.js')).rateLimited()) throw new RequestError(429, 'rate_limited');
      const sessionId = args.action === 'read_chat' ? args.sessionId : undefined;
      if (sessionId) await companyTarget(projectId, sessionId, currentCaller().sessionId ?? null);
      const route = args.action === 'read_bindings' ? '/v1/company/bindings' : '/v1/company/config';
      const params = sessionId ? new URLSearchParams({ sessionId }) : new URLSearchParams();
      const result = await (await import('../control-reads.js')).serveRead(route, params);
      await companyOwner();
      if (sessionId) await companyTarget(projectId, sessionId, currentCaller().sessionId ?? null);
      if (result === undefined) throw new RequestError(404, 'not_found');
      return ok(JSON.stringify(result));
    }
    if (reg.ctx.readOnly || getConfig().readOnly === true)
      return fail('TOOL_DISABLED: Company changes require Read-only mode off.');
    const { actionRateLimited, runAction } = await import('../control-api.js');
    if (actionRateLimited()) throw new RequestError(429, 'rate_limited');
    const request = companyActionRequest(args);
    const result = await runAction(async () => {
      if (reg.ctx.readOnly || getConfig().readOnly === true) throw new RequestError(403, 'read_only');
      const liveProjectId = await companyOwner();
      if (liveProjectId !== projectId) throw new RequestError(409, 'company_project_changed');
      const targetSession = 'sessionId' in args ? args.sessionId : undefined;
      if (targetSession) await companyTarget(projectId, targetSession, currentCaller().sessionId ?? null);
      const answer = await (await import('../control-actions.js')).serveAction(request.method, request.route, request.body);
      if (!answer) throw new RequestError(404, 'not_found');
      return answer;
    });
    return result.status >= 400 ? fail(JSON.stringify(result.body)) : ok(JSON.stringify(result.body));
  }));
}

function companyActionRequest(args: z.infer<typeof companyControlSchema>): { method: string; route: string; body: unknown } {
  switch (args.action) {
    case 'configure_seats': return { method: 'POST', route: '/v1/company/config/seats', body: { name: args.name, seatCount: args.seatCount } };
    case 'assign_role': return { method: 'POST', route: '/v1/company/config/roles', body: { role: args.role, assignment: args.assignment } };
    case 'set_worker_limits': return { method: 'POST', route: '/v1/company/config/limits', body: { maxWorkers: args.maxWorkers, globalMaxWorkers: args.globalMaxWorkers } };
    case 'set_goal': return { method: 'POST', route: '/v1/company/config/goal', body: { sessionId: args.sessionId, enabled: args.enabled, mode: args.mode } };
    case 'set_access': return { method: 'POST', route: '/v1/company/config/access', body: { sessionId: args.sessionId, mode: args.mode } };
    case 'confirm_bindings': return { method: 'POST', route: '/v1/company/bindings/confirm', body: { entries: args.entries } };
    case 'revoke_binding': return { method: 'POST', route: '/v1/company/bindings/revoke', body: { seat: args.seat } };
    case 'bind_role_chat': return { method: 'POST', route: '/v1/company/bindings/role', body: { principal: args.principal, sessionId: args.sessionId } };
    default: throw new RequestError(400, 'invalid_body');
  }
}
