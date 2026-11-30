import { describe, expect, it, vi } from 'vitest';
import { defaultConfig } from '../src/main/config.js';
import { createRegistrar } from '../src/main/mcp/kernel.js';
import { runInCallContext } from '../src/main/mcp/call-context.js';
import { registerBrainTools } from '../src/main/brain/tools.js';
import { toolSchemaJson } from '../src/main/mcp/tool-declarations.js';
import { getBrainSettings } from '../src/main/brain/settings.js';

const fixtures = vi.hoisted(() => ({ owner: null as null | Record<string, unknown>, recall: vi.fn() }));
vi.mock('../src/main/session/store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/session/store.js')>(),
  findSessionByConversation: async () => fixtures.owner,
  conversationAttachment: async () => 'current',
  sessionSlotAuthorityRevision: () => 0,
  onSessionSlotAuthorityChanged: () => () => undefined
}));
vi.mock('../src/main/brain/agent-identity.js', () => ({ brainAgentForChat: async () => null, brainAgentKind: () => 'decision', assertBrainAgentOwner: () => undefined }));
vi.mock('../src/main/brain/recall.js', () => ({
  claudeMemHistorySearch: async () => [], combinedRecall: fixtures.recall,
  syncSavedMemory: async () => []
}));

vi.mock('../src/main/brain/settings.js', () => ({
  getBrainSettings: vi.fn(() => ({ chatgptTools: false, apiChatTools: false, askBeforeSaving: true }))
}));

function registrar(readOnly = false) {
  const caps = defaultConfig('linux').capabilities;
  return createRegistrar(null, { roots: [], caps, readOnly, privacyScreenshots: false,
    sessionTools: false, agentTools: false }, 'core');
}
describe('Brain model tool admission', () => {
  it('does not enable remote recall without a proven slot epoch unless history is explicit', async () => {
    vi.mocked(getBrainSettings).mockReturnValue({ chatgptTools: true, apiChatTools: false, askBeforeSaving: false } as ReturnType<typeof getBrainSettings>);
    fixtures.owner = { id: 'session-exact', conversationId: 'conversation-exact', slot: 2 };
    fixtures.recall.mockResolvedValue({ items: [], errors: [], remote: false });
    let search: ((args: unknown) => Promise<unknown>) | null = null;
    const caps = defaultConfig('linux').capabilities;
    registerBrainTools({ caps, exposedCaps: caps, ctx: { readOnly: false }, register(_name: string,
      config: { inputSchema: { parseAsync(args: unknown): Promise<unknown> } }, handler: (args: unknown) => Promise<unknown>) {
      if (_name === 'memory_search') search = async args => handler(await config.inputSchema.parseAsync(args));
    } } as never);
    const context = { caller: { transportKey: null, requestId: 'request', conversationId: 'conversation-exact', sessionId: 'session-exact' },
      startedAt: Date.now(), transportKey: null, agent: null, outcome: null } as never;
    await runInCallContext(context, () => search!({ query: 'cross slot' }));
    expect(fixtures.recall).toHaveBeenLastCalledWith('cross slot', expect.objectContaining({ remote: false, includeHistory: false }));
    await runInCallContext(context, () => search!({ query: 'cross slot', includeHistory: true }));
    expect(fixtures.recall).toHaveBeenLastCalledWith('cross slot', expect.objectContaining({ includeHistory: true }));
    expect(fixtures.recall.mock.calls.at(-1)?.[1]).not.toHaveProperty('remote', false);
    fixtures.owner = null;
    fixtures.recall.mockReset();
  });

  it('does not advertise tools until the corresponding chat kind is opted in', () => {
    const settings = vi.mocked(getBrainSettings);
    settings.mockReturnValue({ chatgptTools: false, apiChatTools: false, askBeforeSaving: true } as ReturnType<typeof getBrainSettings>);
    const core = registrar(); registerBrainTools(core);
    expect(core.registered()).toEqual([]);
    const api = registrar(); registerBrainTools(api, 'api');
    expect(api.registered()).toEqual([]);
  });
  it('exposes search only in Read-only mode and requires owner for model save', async () => {
    vi.mocked(getBrainSettings).mockReturnValue({ chatgptTools: true, apiChatTools: false, askBeforeSaving: true } as ReturnType<typeof getBrainSettings>);
    const readOnly = registrar(true); registerBrainTools(readOnly);
    expect(readOnly.registered()).toEqual(['memory_search']);
    const writer = registrar(); registerBrainTools(writer);
    expect(writer.registered()).toEqual(['memory_search', 'memory_save']);
    const response = await writer.invokeNested('memory_save', { content: 'A user fact' }, {
      caller: { transportKey: null, requestId: null, conversationId: null }, startedAt: Date.now(),
      transportKey: null, agent: null, outcome: null
    } as never);
    expect(response.isError).toBe(true);
    expect(response.content[0]).toMatchObject({ type: 'text' });
  });
  it('maintains a bounded JSON schema for the search contract', () => {
    vi.mocked(getBrainSettings).mockReturnValue({ chatgptTools: true, apiChatTools: false, askBeforeSaving: true } as ReturnType<typeof getBrainSettings>);
    const recorded: Record<string, unknown>[] = [];
    const source = registrar();
    registerBrainTools({ ...source, register(name, config, handler) {
      recorded.push({ name, schema: toolSchemaJson(config.inputSchema) });
      source.register(name, config, handler);
    } });
    expect(recorded.map(row => row.name)).toEqual(['memory_search', 'memory_save']);
    expect(JSON.stringify(recorded)).toContain('maxLength');
  });
});
