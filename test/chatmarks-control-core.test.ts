import { beforeEach, describe, expect, it, vi } from 'vitest';

const project = '436fdcf5-1234-4234-8234-123456789abc';
const callerSession = 'session-coo';
const otherSession = 'session-marks2';
const state = vi.hoisted(() => ({
  config: { enabled: true, allowActions: true, coreTools: true },
  caller: { requestId: 'wfr_verified', conversationId: 'chat-coo', sessionId: 'session-coo' },
  projectId: '436fdcf5-1234-4234-8234-123456789abc',
  targetProject: '436fdcf5-1234-4234-8234-123456789abc',
  callerSlot: 1 as 1 | 2 | 3,
  targetSlot: 2 as 1 | 2 | 3,
  callerEpoch: 'caller-epoch-1',
  targetEpoch: 'target-epoch-1',
  changeTargetSlotAfterRead: false,
  changeCallerSlotAfterRead: false,
  actionCalls: [] as Array<{ route: string; body: unknown }>,
  readCalls: [] as Array<{ route: string; query: string }>,
  rateLimited: false,
  actionLimited: false,
  interrupt: false,
  events: [] as Array<Record<string, unknown>>
}));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ controlApi: state.config }) }));
vi.mock('../src/main/projects.js', () => ({ listProjects: async () => [{ id: project, name: 'Empresa', ungrouped: false }] }));
vi.mock('../src/main/company-store.js', () => ({ getCompany: async () => ({ company: { seats: ['marks1', 'marks2'], roles: ['marks-coo', 'marks-cto'] } }) }));
vi.mock('../src/main/session/store.js', () => ({
  getSession: async (id: string) => id === callerSession
    ? { id, conversationId: 'chat-coo', projectId: state.projectId, endedAt: null }
    : id === otherSession
      ? { id, conversationId: 'chat-marks2', projectId: state.targetProject, endedAt: null }
      : null,
  slotAuthorityOfSession: async (id: string) => id === callerSession
    ? { slot: state.callerSlot, epoch: state.callerEpoch }
    : id === otherSession
      ? { slot: state.targetSlot, epoch: state.targetEpoch }
      : null
}));
vi.mock('../src/main/session/recorder.js', () => ({ onSessionChange: () => () => undefined }));
vi.mock('../src/main/slot-routing.js', () => ({
  slotRoutingReady: () => true,
  slotConnection: (slot: number) => ({ slot, state: 'connected', browserId: `browser-${slot}`, seenAt: Date.now() })
}));
vi.mock('../src/main/mcp/call-context.js', () => ({ currentCaller: () => state.caller }));
vi.mock('../src/main/control-api.js', () => ({
  actionRateLimited: () => state.actionLimited,
  rateLimited: () => state.rateLimited,
  runAction: (work: () => Promise<unknown>) => work()
}));
vi.mock('../src/main/control-actions.js', () => ({
  serveAction: async (_method: string, route: string, body: Record<string, unknown>) => {
    state.actionCalls.push({ route, body });
    if (state.interrupt) {
      const { RequestError } = await import('../src/main/control-request-error.js');
      throw new RequestError(409, 'would_interrupt');
    }
    return { status: 202, body: { input: { id: body.id, sessionId: body.sessionId ?? body.id, state: 'queued' } } };
  }
}));
vi.mock('../src/main/control-reads.js', () => {
  return {
    serveRead: async (route: string, params: URLSearchParams) => {
      state.readCalls.push({ route, query: params.toString() });
      if (route.endsWith('/events')) {
        const result = {
          events: params.has('from') ? state.events.filter(e => Number(e.seq) >= Number(params.get('from')) &&
          (!params.has('kinds') || params.get('kinds')!.split(',').includes(String(e.kind))))
          .slice(0, Number(params.get('limit'))) : [],
          nextFrom: params.has('from') ? (state.events.length ? Math.max(...state.events.map(e => Number(e.seq))) + 1 : Number(params.get('from'))) : 16,
          total: state.events.length
        };
        if (state.changeTargetSlotAfterRead) {
          state.targetSlot = 3;
          state.targetEpoch = 'target-epoch-2';
          state.changeTargetSlotAfterRead = false;
        }
        if (state.changeCallerSlotAfterRead) {
          state.callerSlot = 3;
          state.callerEpoch = 'caller-epoch-2';
          state.changeCallerSlotAfterRead = false;
        }
        return result;
      }
      return { session: { id: otherSession, title: 'marks2', lastTurnOutcome: null }, live: { activeTurnId: 'turn-1' } };
    }
  };
});
vi.mock('../src/main/mcp/kernel.js', () => ({
  guard: (_name: string, run: () => Promise<unknown>) => run(),
  ok: (text: string) => ({ content: [{ type: 'text', text }] }),
  fail: (text: string) => ({ content: [{ type: 'text', text }], isError: true }),
  failIdentity: (text: string) => ({ content: [{ type: 'text', text }], isError: true })
}));

const { registerChatmarksControl } = await import('../src/main/mcp/chatmarks-control.js');
type Result = { content: Array<{ text: string }>; isError?: boolean };
function handlers(exposedCoreChatTools?: boolean) {
  const handlers = new Map<string, (args: never) => Promise<Result>>();
  const reg = {
    ctx: { exposedCoreChatTools, readOnly: false },
    register: (name: string, _options: unknown, handler: (args: never) => Promise<Result>) => { handlers.set(name, handler); }
  };
  registerChatmarksControl(reg as never);
  return handlers;
}
const parse = (result: Result) => JSON.parse(result.content[0]!.text) as Record<string, unknown>;
const run = (map: ReturnType<typeof handlers>, name: string, args: object = {}) => map.get(name)!(args as never);

beforeEach(() => {
  state.config = { enabled: true, allowActions: true, coreTools: true };
  state.caller = { requestId: 'wfr_verified', conversationId: 'chat-coo', sessionId: callerSession };
  state.projectId = project;
  state.targetProject = project;
  state.callerSlot = 1;
  state.targetSlot = 2;
  state.callerEpoch = 'caller-epoch-1';
  state.targetEpoch = 'target-epoch-1';
  state.changeTargetSlotAfterRead = false;
  state.changeCallerSlotAfterRead = false;
  state.actionCalls.length = 0;
  state.readCalls.length = 0;
  state.rateLimited = false;
  state.actionLimited = false;
  state.interrupt = false;
  state.events = [];
});

describe('Core control tools for the Empresa project', () => {
  it('publishes Company and chat control schemas only after the explicit third switch and revokes them live', async () => {
    expect([...handlers(false).keys()]).toEqual([]);
    state.config.coreTools = false;
    expect([...handlers().keys()]).toEqual([]);
    state.config.coreTools = true;
    const tools = handlers();
    expect([...tools.keys()]).toEqual(['chatmarks_send', 'chatmarks_new_chat', 'chatmarks_ask', 'chatmarks_status', 'chatmarks_read_history', 'chatmarks_wait', 'chatmarks_session_import', 'chatmarks_company_control']);
    state.config.coreTools = false;
    const refused = await run(tools, 'chatmarks_send', { sessionId: otherSession, text: 'Job' });
    expect(parse(refused)).toMatchObject({ status: 403, error: 'core_tools_disabled' });
    const refusedCompany = await run(tools, 'chatmarks_company_control', { action: 'read' });
    expect(parse(refusedCompany)).toMatchObject({ status: 403, error: 'core_tools_disabled' });
    expect(state.readCalls).toEqual([]);
    expect(state.actionCalls).toEqual([]);
    state.config = { enabled: true, allowActions: false, coreTools: true };
    expect((await run(tools, 'chatmarks_status', { sessionId: otherSession })).isError).toBe(true);
    const revokedCompany = await run(tools, 'chatmarks_company_control', { action: 'read' });
    expect(parse(revokedCompany)).toMatchObject({ status: 403, error: 'core_tools_disabled' });
    expect(state.readCalls).toEqual([]);
  });

  it('refuses an unproven caller and every cross-project target before any action or read', async () => {
    const tools = handlers(true);
    state.caller.requestId = '';
    expect((await run(tools, 'chatmarks_send', { sessionId: otherSession, text: 'Job' })).isError).toBe(true);
    state.caller.requestId = 'wfr_verified';
    state.projectId = 'outside-project';
    expect(parse(await run(tools, 'chatmarks_new_chat', { text: 'Job' }))).toMatchObject({ error: 'company_project_required' });
    state.projectId = project;
    state.targetProject = 'outside-project';
    expect(parse(await run(tools, 'chatmarks_status', { sessionId: otherSession }))).toMatchObject({ status: 404 });
    expect(parse(await run(tools, 'chatmarks_wait', { sessionId: otherSession, timeoutSeconds: 1 }))).toMatchObject({ status: 404 });
    expect(parse(await run(tools, 'chatmarks_read_history', { sessionId: otherSession, from: 0, limit: 25 })))
      .toMatchObject({ status: 404, error: 'session_not_found' });
    expect(state.readCalls).toEqual([]);
    expect(state.actionCalls).toEqual([]);
  });

  it('pins new chats to Empresa and reuses the existing action owner', async () => {
    const tools = handlers(true);
    const messageId = '80000000-0000-4000-8000-000000000008';
    const created = await run(tools, 'chatmarks_new_chat', { id: messageId, text: 'Start review', engine: 'codex', title: 'Code review' });
    expect(created.isError).not.toBe(true);
    expect(state.actionCalls[0]!.route).toBe('/v1/inputs');
    expect(state.actionCalls[0]!.body).toMatchObject({ id: messageId, projectId: project, text: 'Start review', engine: 'codex', title: 'Code review' });
    const sent = await run(tools, 'chatmarks_send', { id: messageId, sessionId: otherSession, text: 'Progress?' });
    expect(sent.isError).not.toBe(true);
    expect(state.actionCalls[1]!.body).toMatchObject({ id: messageId, sessionId: otherSession, text: 'Progress?' });
    const queued = await run(tools, 'chatmarks_send', { sessionId: otherSession, text: 'Next task', delivery: 'queue' });
    expect(queued.isError).not.toBe(true);
    expect(state.actionCalls[2]!.body).toMatchObject({ sessionId: otherSession, text: 'Next task', delivery: 'queue' });
    state.interrupt = true;
    expect(parse(await run(tools, 'chatmarks_send', { sessionId: otherSession, text: 'Wait' }))).toMatchObject({ status: 409, error: 'would_interrupt' });
    state.actionLimited = true;
    expect(parse(await run(tools, 'chatmarks_send', { sessionId: otherSession, text: 'Wait' }))).toMatchObject({ status: 429 });
  });

  it('routes chatmarks_ask to the selected slot and rejects an unconfigured Empresa principal', async () => {
    const tools = handlers(true);
    const result = await run(tools, 'chatmarks_ask', { text: 'Open in slot two', slot: 2, projectPrincipal: 'marks-coo' });
    expect(result.isError).not.toBe(true);
    expect(state.actionCalls[0]!.body).toMatchObject({ projectId: project, slot: 2, projectPrincipal: 'marks-coo', text: 'Open in slot two' });
    const refused = await run(tools, 'chatmarks_ask', { text: 'Unknown role', projectPrincipal: 'marks99' });
    expect(refused.isError).toBe(true);
    expect(state.actionCalls).toHaveLength(1);
  });

  it('routes Company reads and CEO-confirmed changes through the existing control owners', async () => {
    const tools = handlers(true);
    expect((await run(tools, 'chatmarks_company_control', { action: 'read' })).isError).not.toBe(true);
    expect(state.readCalls[0]).toEqual({ route: '/v1/company/config', query: '' });
    expect((await run(tools, 'chatmarks_company_control', { action: 'read_bindings' })).isError).not.toBe(true);
    expect(state.readCalls[1]).toEqual({ route: '/v1/company/bindings', query: '' });

    const changed = await run(tools, 'chatmarks_company_control', { action: 'configure_seats', name: 'Empresa', seatCount: 3 });
    expect(changed.isError).not.toBe(true);
    expect(state.actionCalls[0]).toEqual({ route: '/v1/company/config/seats', body: { name: 'Empresa', seatCount: 3 } });
  });

  it('refuses writes in Read-only mode and refuses targeting the calling chat', async () => {
    const tools = handlers(true);
    const handlersByName = new Map<string, (args: never) => Promise<Result>>();
    registerChatmarksControl({
      ctx: { exposedCoreChatTools: true, readOnly: true },
      register: (name: string, _options: unknown, handler: (args: never) => Promise<Result>) => handlersByName.set(name, handler)
    } as never);
    expect((await run(handlersByName, 'chatmarks_send', { sessionId: otherSession, text: 'No' })).isError).toBe(true);
    expect((await run(handlersByName, 'chatmarks_new_chat', { text: 'No' })).isError).toBe(true);
    expect(state.actionCalls).toEqual([]);
    const same = await run(tools, 'chatmarks_send', { sessionId: callerSession, text: 'No' });
    expect(parse(same)).toMatchObject({ error: 'self_target_forbidden' });
  });

  it('reads only the target projection and waits for a real turn_end after the cursor', async () => {
    const tools = handlers(true);
    expect(parse(await run(tools, 'chatmarks_status', { sessionId: otherSession }))).toMatchObject({
      sessionId: otherSession, live: { activeTurnId: 'turn-1' }
    });
    state.events = [
      { seq: 17, kind: 'assistant_message', final: true, message: { text: 'Reviewed' }, turnId: 'turn-1' },
      { seq: 18, kind: 'turn_end', outcome: 'completed', turnId: 'turn-1' }
    ];
    const result = parse(await run(tools, 'chatmarks_wait', { sessionId: otherSession, from: 17, timeoutSeconds: 1 }));
    expect(result).toMatchObject({ completed: true, answer: 'Reviewed', outcome: 'completed', nextFrom: 19 });
    expect(state.readCalls.at(-1)!.query).toContain('from=17');
  });

  it('reads a bounded message-only history page across Empresa slots from durable ownership', async () => {
    const tools = handlers(true);
    state.events = [
      { seq: 3, kind: 'user_message', message: { text: 'Continue the lesson' } },
      { seq: 4, kind: 'assistant_message', final: true, message: { text: 'The next topic is...' } },
      { seq: 5, kind: 'tool_call', call: { tool: 'read_file' } },
      { seq: 6, kind: 'turn_end', outcome: 'completed' }
    ];

    const result = parse(await run(tools, 'chatmarks_read_history', { sessionId: otherSession, from: 3, limit: 2 }));
    expect(result).toMatchObject({ sessionId: otherSession, callerSlot: 1, targetSlot: 2, crossSlot: true,
      events: [{ kind: 'user_message' }, { kind: 'assistant_message' }] });
    expect((result.events as unknown[])).toHaveLength(2);
    expect(state.readCalls).toEqual([{
      route: `/v1/sessions/${otherSession}/events`,
      query: 'from=3&limit=2&kinds=session_start%2Cuser_message%2Cassistant_message%2Cturn_start%2Cturn_end'
    }]);
    expect(state.actionCalls).toEqual([]);
  });

  it('rejects self or personal targets and withholds the page if either slot authority moves mid-read', async () => {
    const tools = handlers(true);
    expect(parse(await run(tools, 'chatmarks_read_history', { sessionId: callerSession, from: 0, limit: 25 })))
      .toMatchObject({ status: 409, error: 'self_target_forbidden' });
    state.targetProject = 'personal-project';
    expect(parse(await run(tools, 'chatmarks_read_history', { sessionId: otherSession, from: 0, limit: 25 })))
      .toMatchObject({ status: 404, error: 'session_not_found' });
    expect(state.readCalls).toEqual([]);

    state.targetProject = project;
    state.events = [{ seq: 0, kind: 'user_message', message: { text: 'Not returned after move' } }];
    state.changeTargetSlotAfterRead = true;
    expect(parse(await run(tools, 'chatmarks_read_history', { sessionId: otherSession, from: 0, limit: 25 })))
      .toMatchObject({ status: 409, error: 'slot_authority_changed' });
    state.targetSlot = 2;
    state.targetEpoch = 'target-epoch-1';
    state.events = [{ seq: 0, kind: 'user_message', message: { text: 'Also withheld after caller move' } }];
    state.changeCallerSlotAfterRead = true;
    expect(parse(await run(tools, 'chatmarks_read_history', { sessionId: otherSession, from: 0, limit: 25 })))
      .toMatchObject({ status: 409, error: 'slot_authority_changed' });
    expect(state.actionCalls).toEqual([]);
  });
});
