import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { makeTempDir, removeTempDir } from './helpers.js';

const secrets = new Map<string, string>();
vi.mock('../src/main/secrets.js', () => ({
  getSecret: async (key: string) => secrets.get(key) ?? null,
  hasSecret: async (key: string) => secrets.has(key),
  setSecret: async (key: string, value: string) => { if (value.trim()) secrets.set(key, value.trim()); else secrets.delete(key); },
  secureStorageStatus: async () => ({ available: true, detail: null }),
  storedSecretsUnreadable: () => false,
  secretsRevision: () => 1
}));
vi.mock('../src/main/marksllm-api.js',()=>({
  marksLlmApiAddress:()=> 'http://127.0.0.1:19333',
  marksLlmApiCredential:()=> 'local-rotating-key'
}));

const { defaultConfig, initConfigPath, saveConfig } = await import('../src/main/config.js');
const { flushDurable, initDurableStore, readDurable, resetDurableForTests, writeDurableNow } = await import('../src/main/durable.js');
const store = await import('../src/main/session/store.js');
const { resetRecorderForTests } = await import('../src/main/session/recorder.js');
const executor = await import('../src/main/api-chat/executor.js');
const settings = await import('../src/main/api-chat/settings.js');
const marksAi = await import('../src/main/api-chat/marksai-credentials.js');
const { enqueueInput } = await import('../src/main/session/input.js');
const { setGoalObjectiveNow, setGoalSwitchNow } = await import('../src/main/goal.js');
const { meshLlm } = await import('../src/main/mesh-llm.js');

const encoder = new TextEncoder();
const delta = (content: string) => ({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const record = (value: unknown) => encoder.encode(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`);
const sse = (records: unknown[]): Response => new Response(new ReadableStream<Uint8Array>({
  start(controller) { for (const value of [...records, '[DONE]']) controller.enqueue(record(value)); controller.close(); }
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

/** A stream the test feeds by hand; aborting the request errors it like a real fetch body. */
function liveStream(init: RequestInit) {
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { feed = controller; } }), { status: 200 });
  init.signal?.addEventListener('abort', () => feed.error(new DOMException('The operation was aborted.', 'AbortError')));
  return { response, send: (value: unknown) => feed.enqueue(record(value)), end: () => { feed.enqueue(record('[DONE]')); feed.close(); } };
}

const bodyOf = (fetchImpl: ReturnType<typeof vi.fn>, call = 0) =>
  JSON.parse(((fetchImpl.mock.calls[call] as unknown as [string, RequestInit])[1].body as string)) as { model: string; messages: Array<{ role: string; content: string }>; tools?: unknown; reasoning_effort?: string };
const transcript = async (sessionId: string) => (await store.readEvents(sessionId))
  .filter(event => ['user_message', 'assistant_message', 'turn_start', 'turn_end', 'chat_error'].includes(event.kind));

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  throw new Error('condition not reached');
}

let directory: string;
beforeAll(async () => {
  directory = await makeTempDir('cos-api-chat-');
  initConfigPath(directory);
  initDurableStore(directory);
  store.initSessionStore(directory);
  await saveConfig(defaultConfig());
});
beforeEach(async () => {
  secrets.clear();
  executor.resetApiChatExecutorForTests();
  settings.resetApiChatSettingsForTests();
  marksAi.resetMarksAiCredentialsForTests();
  resetRecorderForTests();
  store.resetSessionStoreForTests();
  await writeDurableNow(executor.API_CHAT_SESSIONS_STATE, {});
  await writeDurableNow(settings.API_CHAT_AVAILABILITY_STATE, {});
  await writeDurableNow(settings.API_CHAT_SETTINGS_STATE, {});
  await settings.updateApiChatSettings({ model: 'claude-opus-5-5', effort: 'medium', endpoint: 'http://127.0.0.1:18081/v1' });
});
afterAll(async () => {
  executor.resetApiChatExecutorForTests();
  await flushDurable();
  resetRecorderForTests();
  store.resetSessionStoreForTests();
  resetDurableForTests();
  await removeTempDir(directory);
});

describe('API chat executor', () => {
  it.each(['default', 'full'] as const)('uses the MarksAI %s plan model only when no model was selected', async plan => {
    await settings.updateApiChatSettings({ model: null, defaultProvider: 'marksai' });
    await writeDurableNow(marksAi.MARKSAI_CREDENTIAL_META_STATE, {
      hostId: 'chatmarks:123e4567-e89b-42d3-a456-426614174000', plan, quotaScope: 'per_installation', dailyLimitUsd: plan === 'full' ? null : 0.25
    });
    secrets.set('marks:chatMarksAiApiKey', 'synthetic-marksai-key');

    expect((await settings.apiChatStatus()).model).toBe('codex/gpt-6-luna');
    const chat = await executor.createApiChat({ engine: 'marksai' });
    expect(chat).toMatchObject({ engine: 'marksai', model: 'codex/gpt-6-luna', effort: null });

    await settings.updateApiChatSettings({ model: 'user-selected-model' });
    expect((await settings.apiChatStatus()).model).toBe('user-selected-model');
    expect((await executor.createApiChat({ engine: 'marksai' })).model).toBe('user-selected-model');
  });

  it('runs a MarksAI chat through the account endpoint with the full API-chat tools harness', async () => {
    const model = 'MarksAI-1.0.0';
    const chat = await executor.createApiChat({ engine: 'marksai', model });
    expect(chat).toMatchObject({ engine: 'marksai', model, effort: null });
    secrets.set('marks:chatMarksAiApiKey', 'synthetic-marksai-key');
    const fetchImpl = vi.fn(async () => sse([delta('MarksAI answer')]));
    const sent = await executor.sendApiChat(chat.sessionId, 'Use the local tools if required.', fetchImpl as unknown as typeof fetch, 'marksai');
    expect(await sent.done).toBe('completed');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.marks.ia.br/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer synthetic-marksai-key');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ model, stream: true });
    expect(body.tools.length).toBeGreaterThan(0);
  });

  it('persists a MarksLLM chat engine and sends its selected Ollama tag only to the local authenticated API',async()=>{
    const model='qwen3:8b-q4_K_M';
    const chat=await executor.createApiChat({engine:'marksllm',model});
    expect(chat).toMatchObject({engine:'marksllm',model,effort:null});
    const fetchImpl=vi.fn(async()=>sse([delta('Local reply')]));
    const sent=await executor.sendApiChat(chat.sessionId,'Olá',fetchImpl as unknown as typeof fetch,'marksllm');
    expect(await sent.done).toBe('completed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url,init]=fetchImpl.mock.calls[0] as unknown as [string,RequestInit];
    expect(url).toBe('http://127.0.0.1:19333/v1/chat/completions');
    expect((init.headers as Record<string,string>).authorization).toBe('Bearer local-rotating-key');
    const body=JSON.parse(init.body as string);
    expect(body).toMatchObject({model,stream:true,stream_options:{include_usage:true}});
    expect(body.tools).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
    expect((await store.readEvents(chat.sessionId)).some(event=>event.kind==='assistant_message'&&event.message.text==='Local reply')).toBe(true);
    expect(await readDurable(executor.API_CHAT_SESSIONS_STATE)).toEqual({[chat.sessionId]:{engine:'marksllm',model,effort:null}});
    await expect(executor.apiChatView(chat.sessionId)).rejects.toThrow('another engine');
    await expect(executor.apiChatView(chat.sessionId,'marksllm')).resolves.toMatchObject({engine:'marksllm',running:false});
  });
  it('fits long multibyte MarksLLM history into the real 64 KiB UTF-8 JSON body and warns without losing the current question', async () => {
    const model = 'qwen3:8b-q4_K_M';
    const chat = await executor.createApiChat({ engine:'marksllm', model });
    for (let index = 0; index < 42; index++) {
      const content = `old-${String(index).padStart(2, '0')}:` + '🐥'.repeat(2_500);
      const message = { text: content, truncated: false as const, chars: content.length };
      if (index % 2) {
        await store.upsertMessageEvent(chat.sessionId, {
          time: index + 1, source: 'app', kind: 'assistant_message',
          turnId: `historical-${index}`, final: true, state: 'final',
          messageId: `historic-${index}`, message
        });
      } else {
        await store.upsertMessageEvent(chat.sessionId, {
          time: index + 1, source: 'app', kind: 'user_message',
          messageId: `historic-${index}`, message
        });
      }
    }
    const original = await executor.apiChatContext(chat.sessionId);
    const current = '🐣'.repeat(4_000); // 8,000 UTF-16 units but 16,000 UTF-8 bytes
    const fetchImpl = vi.fn(async (_url:string, init:RequestInit) => {
      expect(Buffer.byteLength(init.body as string, 'utf8')).toBeLessThanOrEqual(64 * 1024);
      return sse([delta('Answer without HTTP 413')]);
    });
    const {done} = await executor.sendApiChat(chat.sessionId,current,fetchImpl as unknown as typeof fetch,'marksllm');
    expect(await done).toBe('completed');
    expect(fetchImpl).toHaveBeenCalledOnce();
    const sent = bodyOf(fetchImpl).messages;
    expect(sent.at(-1)).toEqual({role:'user', content:current});
    expect(sent[0]?.role).toBe('system');
    expect(sent.slice(1,-1)).toEqual(original.slice(-(sent.length - 2)));
    expect(sent.length).toBeLessThanOrEqual(32);
    expect(sent.length).toBeLessThan(original.length + 2);
    const notices = (await store.readEvents(chat.sessionId)).filter(event => event.kind === 'note');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.message.text).toMatch(/local request limits.*oldest message\(s\) omitted.*current message was kept/);
  });
  it('warns when an oversized historical message is shortened and does not split a surrogate pair', async () => {
    const chat = await executor.createApiChat({ engine: 'marksllm', model: 'qwen3:8b-q4_K_M' });
    const historical = 'a'.repeat(8_191) + '🐥'.repeat(500);
    await store.upsertMessageEvent(chat.sessionId, {
      time: 1, source: 'app', kind: 'user_message', messageId: 'oversized-history',
      message: { text: historical, truncated: false, chars: historical.length }
    });
    const fetchImpl = vi.fn(async () => sse([delta('done')]));
    const { done } = await executor.sendApiChat(chat.sessionId, 'Current question', fetchImpl as unknown as typeof fetch, 'marksllm');
    expect(await done).toBe('completed');
    const context = bodyOf(fetchImpl).messages;
    expect(context[1]?.content).toBe('a'.repeat(8_191));
    expect(context.at(-1)).toEqual({ role: 'user', content: 'Current question' });
    const notices = (await store.readEvents(chat.sessionId)).filter(event => event.kind === 'note');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.message.text).toMatch(/1 earlier message\(s\) shortened.*current message was kept/);
  });
  it('budgets actual serialized escaping, message role, model and streaming overhead', () => {
    const history = Array.from({length:30},(_,index) => ({
      role: index % 2 ? 'assistant' as const : 'user' as const,
      content: `${index}:\\"` + 'é\\\"'.repeat(2_000)
    }));
    const current = '🐣'.repeat(4_000);
    const model = 'local-model-🎯';
    const bounded = executor.boundedMarksLlmMessages(model,history,current);
    const serialized = JSON.stringify({
      model, messages:bounded.messages, stream:true, stream_options:{include_usage:true}
    });
    expect(Buffer.byteLength(serialized,'utf8')).toBeLessThanOrEqual(64*1024);
    expect(bounded.omitted).toBeGreaterThan(0);
    expect(bounded.messages.at(-1)).toEqual({role:'user',content:current});
    expect(bounded.messages.slice(1,-1)).toEqual(history.slice(bounded.omitted));
    const restored = [{role:'system' as const,content:bounded.messages[0]!.content},...history.slice(bounded.omitted-1),{role:'user' as const,content:current}];
    expect(Buffer.byteLength(JSON.stringify({model,messages:restored,stream:true,stream_options:{include_usage:true}}),'utf8')).toBeGreaterThan(64*1024);
  });
  it('creates a real session in the cosapi namespace with the default model', async () => {
    const chat = await executor.createApiChat();
    expect(chat.conversationId).toMatch(/^cosapi-[0-9a-f-]{36}$/);
    expect(chat).toMatchObject({ model: 'claude-opus-5-5', effort: 'medium', running: false });
    const session = await store.getSession(chat.sessionId);
    expect(session?.conversationId).toBe(chat.conversationId);
    expect(session?.origin ?? null).toBeNull();
    expect(await readDurable(executor.API_CHAT_SESSIONS_STATE)).toEqual({ [chat.sessionId]: { model: 'claude-opus-5-5', effort: 'medium' } });
    await expect(executor.createApiChat({ projectId: randomUUID() })).rejects.toThrow('Project not found');
  });

  it('records the question, the streamed answer and a completed turn', async () => {
    const chat = await executor.createApiChat();
    let stream!: ReturnType<typeof liveStream>;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => (stream = liveStream(init)).response);
    const { turnId, done } = await executor.sendApiChat(chat.sessionId, 'Hello there', fetchImpl as unknown as typeof fetch);
    expect((await executor.apiChatView(chat.sessionId)).running).toBe(true);
    await until(async () => fetchImpl.mock.calls.length === 1);
    stream.send(delta('Hi, '));
    // The throttled writer stores the partial answer as streaming before the end arrives.
    await until(async () => (await transcript(chat.sessionId)).some(event => event.kind === 'assistant_message' && event.state === 'streaming'));
    stream.send(delta('how can I help?'));
    stream.end();
    expect(await done).toBe('completed');
    const events = await transcript(chat.sessionId);
    expect(events.map(event => event.kind)).toEqual(['user_message', 'turn_start', 'assistant_message', 'turn_end']);
    expect(events[0]).toMatchObject({ source: 'app', message: { text: 'Hello there' } });
    expect(events[1]).toMatchObject({ turnId });
    expect(events[2]).toMatchObject({ turnId, state: 'final', final: true, message: { text: 'Hi, how can I help?' } });
    expect(events[3]).toMatchObject({ turnId, outcome: 'completed' });
    const body = bodyOf(fetchImpl);
    // D4: the live Core tools are offered (only the allowlisted ones), with tool_choice auto.
    const offered = (body.tools as Array<{ function: { name: string } }>).map(tool => tool.function.name);
    expect(offered.every(name => ['read', 'find', 'apply_patch', 'exec_command', 'write_stdin', 'update_plan'].includes(name))).toBe(true);
    expect(body).toMatchObject({ model: 'claude-opus-5-5', reasoning_effort: 'medium', tool_choice: 'auto' });
    expect(body.messages.map(message => message.role)).toEqual(['system', 'user']);
    expect((await executor.apiChatView(chat.sessionId)).running).toBe(false);
    expect((await store.getSession(chat.sessionId))?.title).toBe('Hello there');
    expect((await settings.apiChatStatus()).recents[0]).toBe('claude-opus-5-5');
    expect((await settings.modelAvailability('http://127.0.0.1:18081/v1')).get('claude-opus-5-5')).toMatchObject({ ok: true });
    expect(await readDurable(executor.API_CHAT_SESSIONS_STATE)).toEqual({ [chat.sessionId]: { model: 'claude-opus-5-5', effort: 'medium' } });
  });

  it('adds Brain context to the system message each turn only while auto-inject is on (H1c)', async () => {
    const brain = await import('../src/main/brain/store.js');
    const brainSettings = await import('../src/main/brain/settings.js');
    const { default: nodePath } = await import('node:path');
    brainSettings.initBrainSettings(directory);
    await brainSettings.loadBrainSettings();
    brain.configureBrainForTests(nodePath.join(directory, `brain-${randomUUID()}.sqlite`));
    await brain.brainSave({ content: 'The billing service is written in Go', title: 'billing' });
    const chat = await executor.createApiChat();
    const fetchImpl = vi.fn(async () => sse([delta('ok')]));
    try {
      await (await executor.sendApiChat(chat.sessionId, 'tell me about billing', fetchImpl as unknown as typeof fetch)).done;
      expect(bodyOf(fetchImpl, 0).messages[0]!.content).not.toContain('<memory-context>');
      await brainSettings.setBrainSettings({ autoInject: true });
      await (await executor.sendApiChat(chat.sessionId, 'and billing again', fetchImpl as unknown as typeof fetch)).done;
      const system = bodyOf(fetchImpl, 1).messages[0]!;
      expect(system.role).toBe('system');
      expect(system.content).toContain('<memory-context>');
      expect(system.content).toContain('billing: The billing service is written in Go');
    } finally { await brainSettings.setBrainSettings({ autoInject: false }); }
  });

  it('sends prior turns as context and uses a model switched for this chat', async () => {
    const chat = await executor.createApiChat();
    const fetchImpl = vi.fn(async () => sse([delta('first answer')]));
    await (await executor.sendApiChat(chat.sessionId, 'first question', fetchImpl as unknown as typeof fetch)).done;
    await executor.setApiChatSettings(chat.sessionId, { model: 'gpt-6-sol', effort: null });
    expect(await executor.apiChatView(chat.sessionId)).toMatchObject({ model: 'gpt-6-sol', effort: null });
    await (await executor.sendApiChat(chat.sessionId, 'second question', fetchImpl as unknown as typeof fetch)).done;
    const body = bodyOf(fetchImpl, 1);
    expect(body.model).toBe('gpt-6-sol');
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.messages.slice(1)).toEqual([
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second question' }
    ]);
    // The global default is untouched by a chat's own switch.
    expect((await settings.apiChatSettings()).model).toBe('claude-opus-5-5');
  });

  it('bounds the context, keeping the newest messages', async () => {
    const chat = await executor.createApiChat();
    for (let index = 0; index < 70; index++) {
      await store.upsertMessageEvent(chat.sessionId, { time: index + 1, source: 'app', kind: 'user_message', messageId: `old-${index}`,
        message: { text: `question ${index}`, truncated: false, chars: 11 } });
    }
    const context = await executor.apiChatContext(chat.sessionId);
    expect(context).toHaveLength(60);
    expect(context.at(-1)).toEqual({ role: 'user', content: 'question 69' });
    const big = 'x'.repeat(70_000);
    await store.upsertMessageEvent(chat.sessionId, { time: 200, source: 'app', kind: 'user_message', messageId: 'big-1', message: { text: big, truncated: false, chars: big.length } });
    await store.upsertMessageEvent(chat.sessionId, { time: 201, source: 'app', kind: 'user_message', messageId: 'big-2', message: { text: big, truncated: false, chars: big.length } });
    expect(await executor.apiChatContext(chat.sessionId)).toEqual([{ role: 'user', content: big }]);
  });

  it('refuses a second send while a turn runs, and Stop keeps the partial answer', async () => {
    const chat = await executor.createApiChat();
    let stream!: ReturnType<typeof liveStream>;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => (stream = liveStream(init)).response);
    const { done } = await executor.sendApiChat(chat.sessionId, 'Write a lot', fetchImpl as unknown as typeof fetch);
    await expect(executor.sendApiChat(chat.sessionId, 'Again', fetchImpl as unknown as typeof fetch)).rejects.toThrow('still answering');
    await until(async () => fetchImpl.mock.calls.length === 1);
    stream.send(delta('Half of it'));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(executor.stopApiChat(chat.sessionId)).toBe(true);
    expect(await done).toBe('stopped');
    const events = await transcript(chat.sessionId);
    expect(events.find(event => event.kind === 'assistant_message')).toMatchObject({ state: 'final', message: { text: 'Half of it' } });
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', outcome: 'stopped' });
    expect(events.some(event => event.kind === 'chat_error')).toBe(false);
    expect(executor.stopApiChat(chat.sessionId)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('fails a 401 without a stored key, asks for the key and records the model unavailable', async () => {
    const chat = await executor.createApiChat();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Missing API key' } }), { status: 401 }));
    expect(await (await executor.sendApiChat(chat.sessionId, 'Hi', fetchImpl as unknown as typeof fetch)).done).toBe('failed');
    const events = await transcript(chat.sessionId);
    expect(events.map(event => event.kind)).toEqual(['user_message', 'turn_start', 'chat_error', 'turn_end']);
    expect(events[2]).toMatchObject({ kind: 'chat_error', message: { text: expect.stringContaining('HTTP 401: Missing API key') } });
    expect(events[3]).toMatchObject({ outcome: 'failed' });
    expect((await settings.apiChatStatus()).keyRequired).toBe(true);
    expect((await settings.modelAvailability('http://127.0.0.1:18081/v1')).get('claude-opus-5-5')).toMatchObject({ ok: false, error: 'HTTP 401: Missing API key' });
    expect((await settings.apiChatStatus()).recents).toEqual([]);
  });

  it('fails closed before fetch for Mesh without a token on canonical, loopback and IPv6 aliases', async () => {
    const token = vi.spyOn(meshLlm, 'apiToken').mockReturnValue(null);
    const fetchImpl = vi.fn(async () => sse([delta('MUST NOT BE REACHED')]));
    secrets.set(settings.API_CHAT_KEY, 'cli-proxy-only-key');
    try {
      for (const endpoint of [
        'http://127.0.0.1:9337/v1', 'http://localhost:9337/v1',
        'http://127.1:9337/v1', 'http://2130706433:9337/v1',
        'http://[::1]:9337/v1', 'http://[::ffff:127.0.0.1]:9337/v1',
        'http://mesh.localhost:9337/v1'
      ]) {
        await settings.updateApiChatSettings({ endpoint });
        const chat = await executor.createApiChat();
        const { turnId, done } = await executor.sendApiChat(chat.sessionId, `No Mesh token for ${endpoint}`, fetchImpl as unknown as typeof fetch);
        expect(await done, endpoint).toBe('failed');
        expect(fetchImpl, endpoint).not.toHaveBeenCalled();
        const events = await transcript(chat.sessionId);
        expect(events.map(event => event.kind), endpoint).toEqual(['user_message', 'turn_start', 'chat_error', 'turn_end']);
        expect(events[2], endpoint).toMatchObject({ turnId, kind: 'chat_error', message: { text: expect.stringContaining('Local Mesh-LLM is not running') } });
        expect(events[3], endpoint).toMatchObject({ turnId, kind: 'turn_end', outcome: 'failed' });
        expect((await executor.apiChatView(chat.sessionId)).running, endpoint).toBe(false);
        expect((await store.getSession(chat.sessionId))?.activeTurnId, endpoint).toBeNull();
      }
    } finally { token.mockRestore(); }
  });

  it('does not turn a rejected Mesh credential lookup into an anonymous fetch', async () => {
    const token = vi.spyOn(meshLlm, 'apiToken').mockImplementation(() => { throw new Error('Mesh credential unavailable'); });
    const fetchImpl = vi.fn(async () => sse([delta('MUST NOT BE REACHED')]));
    try {
      await settings.updateApiChatSettings({ endpoint: 'http://[::1]:9337/v1' });
      const chat = await executor.createApiChat();
      const { done } = await executor.sendApiChat(chat.sessionId, 'Do not send without a Mesh token', fetchImpl as unknown as typeof fetch);
      expect(await done).toBe('failed');
      expect(fetchImpl).not.toHaveBeenCalled();
      expect((await transcript(chat.sessionId)).map(event => event.kind)).toEqual(['user_message', 'turn_start', 'chat_error', 'turn_end']);
      expect((await transcript(chat.sessionId))[2]).toMatchObject({ message: { text: expect.stringContaining('Mesh credential unavailable') } });
    } finally { token.mockRestore(); }
  });

  it('sends only the Mesh bearer to port 9337 and only the CLIProxy key to port 8317', async () => {
    const token = vi.spyOn(meshLlm, 'apiToken').mockReturnValue('isolated-mesh-token');
    const fetchImpl = vi.fn(async () => sse([delta('ok')]));
    secrets.set(settings.API_CHAT_KEY, 'isolated-cliproxy-key');
    try {
      for (const [endpoint, expectedKey] of [
        ['http://[::1]:9337/v1', 'isolated-mesh-token'],
        ['http://127.0.0.1:8317/v1', 'isolated-cliproxy-key']
      ]) {
        await settings.updateApiChatSettings({ endpoint });
        const chat = await executor.createApiChat();
        const { done } = await executor.sendApiChat(chat.sessionId, `Answer using ${endpoint}`, fetchImpl as unknown as typeof fetch);
        expect(await done).toBe('completed');
        const [url, init] = fetchImpl.mock.lastCall as unknown as [string, RequestInit];
        expect(url).toBe(`${new URL((await settings.apiChatSettings()).endpoint).toString().replace(/\/$/, '')}/chat/completions`);
        expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${expectedKey}`);
        expect((await transcript(chat.sessionId)).at(-1)).toMatchObject({ kind: 'turn_end', outcome: 'completed' });
      }
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally { token.mockRestore(); }
  });

  it('fails on an error inside the stream, keeping what was written', async () => {
    const chat = await executor.createApiChat();
    const fetchImpl = vi.fn(async () => sse([delta('Partial'), { error: { message: 'upstream overloaded' } }]));
    expect(await (await executor.sendApiChat(chat.sessionId, 'Hi', fetchImpl as unknown as typeof fetch)).done).toBe('failed');
    const events = await transcript(chat.sessionId);
    expect(events.find(event => event.kind === 'assistant_message')).toMatchObject({ state: 'final', message: { text: 'Partial' } });
    expect(events.find(event => event.kind === 'chat_error')).toMatchObject({ message: { text: expect.stringContaining('upstream overloaded') } });
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', outcome: 'failed' });
    expect((await executor.apiChatView(chat.sessionId)).running).toBe(false);
  });

  it('refuses sessions that are not API chats and chats without a model', async () => {
    const plain = await store.createSession({ title: 'ChatGPT', conversationId: 'abcdef12-3456-7890-abcd-ef1234567890' });
    await expect(executor.sendApiChat(plain.id, 'Hi')).rejects.toThrow('not an API chat');
    await expect(executor.apiChatView(plain.id)).rejects.toThrow('not an API chat');
    await settings.updateApiChatSettings({ model: null });
    const chat = await executor.createApiChat();
    await expect(executor.sendApiChat(chat.sessionId, 'Hi')).rejects.toThrow('Choose a model');
    expect((await executor.apiChatView(chat.sessionId)).running).toBe(false);
    expect(await transcript(chat.sessionId)).toEqual([]);
  });

  it('closes a turn the previous run left open as interrupted, settling its partial answer', async () => {
    const chat = await executor.createApiChat();
    const turnId = 'api-left-open';
    await writeDurableNow(executor.API_CHAT_SESSIONS_STATE, { [chat.sessionId]: { model: 'claude-opus-5-5', effort: null, openTurn: { turnId, startedAt: 1 } } });
    await store.upsertMessageEvent(chat.sessionId, { time: 1, source: 'app', kind: 'user_message', messageId: `api-user:${turnId}`, message: { text: 'Q', truncated: false, chars: 1 } });
    await store.appendEvent(chat.sessionId, { time: 2, source: 'app', kind: 'turn_start', turnId });
    await store.upsertMessageEvent(chat.sessionId, { time: 3, source: 'app', kind: 'assistant_message', turnId, messageId: `api-assistant:${turnId}`,
      message: { text: 'Partly', truncated: false, chars: 6 }, state: 'streaming', final: false });
    await store.flushSessions();
    executor.resetApiChatExecutorForTests();
    store.resetSessionStoreForTests();
    await executor.recoverApiChats();
    const events = await transcript(chat.sessionId);
    expect(events.find(event => event.kind === 'assistant_message')).toMatchObject({ state: 'final', message: { text: 'Partly' } });
    expect(events.at(-1)).toMatchObject({ kind: 'turn_end', turnId, outcome: 'interrupted' });
    expect((await store.getSession(chat.sessionId))?.activeTurnId).toBeNull();
    expect(await readDurable(executor.API_CHAT_SESSIONS_STATE)).toEqual({ [chat.sessionId]: { model: 'claude-opus-5-5', effort: null } });
    // A second recovery in the same run is the same promise: nothing is closed twice.
    await executor.recoverApiChats();
    expect((await transcript(chat.sessionId)).filter(event => event.kind === 'turn_end')).toHaveLength(1);
  });
});

describe('ChatGPT-only owners refuse API chats', () => {
  it('keeps the desktop outbox and Goal/Loop off an API chat', async () => {
    const chat = await executor.createApiChat();
    await expect(enqueueInput({ id: randomUUID(), sessionId: chat.sessionId, text: 'Hi', mode: 'auto', dueAt: Date.now(),
      model: null, reasoningEffort: null, automation: 'off' })).rejects.toThrow('API chats send through their own composer');
    await expect(setGoalSwitchNow(chat.conversationId, 'goal', true)).rejects.toThrow('api_chat_session');
    await expect(setGoalObjectiveNow(chat.conversationId, 'Ship it')).rejects.toThrow('api_chat_session');
  });

  it('never attaches browser observations or request proof to an API chat', async () => {
    const chat = await executor.createApiChat();
    const { recordRequestEvidence, sessionForConversation } = await import('../src/main/session/recorder.js');
    const { requestCorrelation } = await import('../src/main/session/correlation.js');
    expect(await sessionForConversation(chat.conversationId, 'Page title')).toBeNull();
    const requestId = `req-${randomUUID()}`;
    expect(await recordRequestEvidence(chat.conversationId, [
      { kind: 'tool_evidence', calls: [{ requestId, tool: 'read' }] } as never
    ])).toBeNull();
    expect(requestCorrelation(requestId)).toBeNull();
  });
});
