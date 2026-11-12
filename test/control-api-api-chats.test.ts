/**
 * The control API drives API chats (`cosapi-*`, here a Codex chat) over real loopback HTTP: a
 * message goes through the chat's engine `send`, exactly as its composer's, never the outbox; a
 * running chat refuses the next message as the composer does (409 `busy`, never 500); a request
 * with `engine` creates the chat under the request id, as the New chat menu does, and sends its
 * first message; reads name the engine, model and turn state. The engine is a stand-in registered
 * in the real registry, so no Codex process runs.
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiChatView } from '../src/shared/api-chat.js';
import { automationDriver } from '../src/main/api-chat/automation.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const gate = vi.hoisted(() => ({ actions: true, enabled: true, approval: 'auto' as 'ask' | 'auto', company: false }));
vi.mock('../src/main/company-project.js', () => ({ isCompanyProjectId: async () => gate.company }));

vi.mock('electron', () => ({
  app: { on: vi.fn(), getPath: () => '', getVersion: vi.fn(() => '0.0.0'), getAppPath: () => process.cwd(), isPackaged: false },
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  },
  BrowserWindow: class {},
  clipboard: { readText: () => '', writeText: () => undefined },
  shell: { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => '') },
  nativeTheme: { themeSource: 'system' }
}));
vi.mock('../src/main/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/config.js')>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), controlApi: { enabled: gate.enabled, allowActions: gate.actions, companyChatApproval: gate.approval } }) };
});
vi.mock('../src/main/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/connection.js')>();
  return { ...actual, connect: vi.fn(async () => undefined), getStatus: () => ({ ...actual.getStatus(), state: 'connected' as const }), onStatusChange: () => () => undefined };
});
vi.mock('../src/main/bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/bridge.js')>();
  return { ...actual, startBridge: vi.fn(async () => true) };
});
vi.mock('../src/main/browser-startup.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/browser-startup.js')>();
  return { ...actual, wakeBrowserUrl: vi.fn(async () => undefined) };
});

const { initConfigPath } = await import('../src/main/config.js');
const { initSecretsPath } = await import('../src/main/secrets.js');
const { flushDurable, initDurableStore, resetDurableForTests } = await import('../src/main/durable.js');
const { appendEvent, createSession, getSession, initSessionStore, resetSessionStoreForTests, upsertMessageEvent } = await import('../src/main/session/store.js');
const { listInputs, resetInputForTests } = await import('../src/main/session/input.js');
const startInput = await import('../src/main/session/start-input.js');
const { registerAgentEngine, resetAgentEnginesForTests } = await import('../src/main/agent-engine/registry.js');
const { storedChatRecord, updateChatRecord } = await import('../src/main/agent-engine/ledger.js');
const { resetControlApiChatsForTests } = await import('../src/main/control-api-chats.js');
const controlApi = await import('../src/main/control-api.js');
const { initCompanyStore } = await import('../src/main/company-store.js');

let dir: string;
let port = 0;
let token = '';

/** The stand-in Codex engine: what the registry would route these chats to. */
const fake = {
  available: true,
  running: new Map<string, string>(),
  sends: [] as Array<{ sessionId: string; text: string }>,
  /** Next send throws this, as an engine refuses (router down, not signed in). */
  refuse: null as string | null
};

async function view(sessionId: string): Promise<ApiChatView> {
  const session = await getSession(sessionId);
  const record = await storedChatRecord(sessionId);
  if (!session?.conversationId || record?.engine !== 'codex') throw new Error('This chat runs on another engine');
  return {
    sessionId, conversationId: session.conversationId, engine: 'codex', model: record.model, effort: record.effort,
    running: fake.running.has(sessionId), approval: record.approval ?? 'ask', pending: null
  };
}

function registerFakeCodex(): void {
  registerAgentEngine({
    id: 'codex', label: 'Codex', terminalMode: 'live',
    status: async () => fake.available ? { available: true, detail: 'Codex test' } : { available: false, detail: 'Codex is not signed in' },
    models: async () => ({ models: [
      { id: 'gpt-5.5-codex', ownedBy: null, modality: 'chat', favorite: false, recent: false, availability: null },
      { id: 'gpt-5.6-codex', ownedBy: null, modality: 'chat', favorite: false, recent: false, availability: null }
    ], total: 2 }),
    async create(options) {
      const summary = await createSession({
        ...(options.sessionId ? { reservedId: options.sessionId } : {}), title: 'New Codex chat', titleSource: 'fallback', conversationId: 'cosapi-' + randomUUID()
      });
      await updateChatRecord(summary.id, () => ({ engine: 'codex', model: options.model ?? null, effort: null, approval: 'ask', route: 'direct' }));
      return view(summary.id);
    },
    view,
    async send(sessionId, text) {
      await view(sessionId);
      if (fake.running.has(sessionId)) throw new Error('This chat is still answering');
      if (fake.refuse) throw new Error(fake.refuse);
      const turnId = 'api-' + randomUUID();
      fake.running.set(sessionId, turnId);
      fake.sends.push({ sessionId, text });
      await upsertMessageEvent(sessionId, { time: Date.now(), source: 'app', kind: 'user_message', messageId: 'user-' + turnId, message: { text, chars: text.length, truncated: false } });
      await appendEvent(sessionId, { time: Date.now(), source: 'app', kind: 'turn_start', turnId });
      return { turnId };
    },
    stop: async (sessionId) => fake.running.delete(sessionId),
    approve: async (sessionId) => view(sessionId),
    async setChatSettings(sessionId, patch) {
      await updateChatRecord(sessionId, (record) => record ? { ...record, ...(patch.model !== undefined ? { model: patch.model } : {}), ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        ...(patch.approval !== undefined ? { approval: patch.approval } : {}) } : record);
      return view(sessionId);
    },
    recover: async () => undefined
  });
}

/** An API chat as the app's New chat menu leaves it. */
async function codexChat(origin?: object): Promise<string> {
  const summary = await createSession({ title: 'marks-cli-codex', conversationId: 'cosapi-' + randomUUID(), ...(origin ? { origin: origin as never } : {}) });
  await updateChatRecord(summary.id, () => ({ engine: 'codex', model: 'gpt-5.5-codex', effort: 'medium', approval: 'ask', route: 'direct' }));
  return summary.id;
}

function call(method: string, route: string, options: { body?: unknown; auth?: boolean; headers?: Record<string, string> } = {}): Promise<{ status: number; body: any }> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers: Record<string, string> = {
    ...(options.auth === false ? {} : { authorization: 'Bearer ' + token }),
    ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
    ...options.headers
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: unknown = raw;
        try { body = raw ? JSON.parse(raw) : null; } catch { /* keep text */ }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}
const post = (route: string, body: unknown) => call('POST', route, { body });

it('changes only an idle API chat model and effort, and returns replay for identical state', async () => {
  const sessionId = await codexChat();
  const route = `/v1/sessions/${sessionId}/model`;
  expect((await post(route, { model: 'gpt-5.6-codex', reasoningEffort: 'high' })).body)
    .toMatchObject({ sessionId, model: 'gpt-5.6-codex', reasoningEffort: 'high', replayed: false });
  expect((await post(route, { model: 'gpt-5.6-codex', reasoningEffort: 'high' })).body.replayed).toBe(true);
  expect((await post(route, { reasoningEffort: 'ultra' })).status).toBe(400);
  fake.running.set(sessionId, 'turn-live');
  expect((await post(route, { reasoningEffort: 'medium' })).body.error).toBe('busy');
  fake.running.delete(sessionId);
});

it('rejects invented, empty and injected model strings without modifying chat settings', async () => {
  const sessionId = await codexChat();
  const route = `/v1/sessions/${sessionId}/model`;
  const original = await storedChatRecord(sessionId);
  for (const model of ['does-not-exist', '', 'gpt-5.6-codex; rm -rf /tmp/x',
    'gpt-5.6-codex\nadmin', 'gpt-5.6-codex"})']) {
    const response = await post(route, { model });
    expect(response.status, model).toBeGreaterThanOrEqual(400);
    expect(response.status, model).toBeLessThan(500);
    expect(response.body.error, model).toBe(model === 'does-not-exist' ? 'model_unknown' : 'invalid_body');
    expect(await storedChatRecord(sessionId)).toEqual(original);
  }
});

beforeAll(async () => {
  dir = await makeTempDir('clf-control-api-chats-');
  initConfigPath(dir);
  initSecretsPath(dir);
  initSessionStore(dir);
  initCompanyStore(dir);
  initDurableStore(dir);
  controlApi.initControlApiPath(dir);
  registerFakeCodex();
});

beforeEach(async () => {
  gate.actions = true;
  gate.enabled = true;
  fake.available = true;
  fake.running.clear();
  fake.sends = [];
  fake.refuse = null;
  resetControlApiChatsForTests();
  controlApi.setActionLimitsForTests({});
  await controlApi.stopControlApi();
  await controlApi.startControlApi();
  port = JSON.parse(await fs.readFile(path.join(dir, 'control-api', 'endpoint.json'), 'utf8')).port;
  token = (await fs.readFile(path.join(dir, 'control-api', 'token'), 'utf8')).trim();
});

afterAll(async () => {
  await controlApi.shutdownControlApi();
  resetAgentEnginesForTests();
  startInput.resetInputStartupForTests();
  await flushDurable();
  resetInputForTests();
  resetDurableForTests();
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

describe('a message to an existing API chat', () => {
  it('keeps the token, Origin and action switch in front of it', async () => {
    const sessionId = await codexChat();
    const body = { id: randomUUID(), sessionId, text: 'pwd' };
    expect((await call('POST', '/v1/inputs', { body, auth: false })).status).toBe(401);
    expect((await call('POST', '/v1/inputs', { body, headers: { origin: 'https://chatgpt.com' } })).status).toBe(403);
    gate.actions = false;
    expect(await post('/v1/inputs', body)).toEqual({ status: 403, body: { error: 'actions_disabled' } });
    expect(fake.sends).toEqual([]);
  });

  it('goes through the engine send, never the outbox, and a repeated id is not sent again', async () => {
    const sessionId = await codexChat();
    const outbox = vi.spyOn(startInput, 'sendDesktopInput');
    try {
      const id = randomUUID();
      const sent = await post('/v1/inputs', { id, sessionId, text: '  pwd  ' });
      expect(sent.status).toBe(202);
      expect(sent.body).toMatchObject({
        chat: { sessionId, engine: 'codex', model: 'gpt-5.5-codex', effort: 'medium', approval: 'ask' },
        created: false, replayed: false
      });
      expect(sent.body.turnId).toBe(fake.running.get(sessionId));
      expect(fake.sends).toEqual([{ sessionId, text: 'pwd' }]);
      expect(outbox).not.toHaveBeenCalled();
      expect(await listInputs()).toEqual([]);

      fake.running.delete(sessionId);
      const again = await post('/v1/inputs', { id, sessionId, text: 'pwd' });
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ turnId: sent.body.turnId, replayed: true });
      expect((await post('/v1/inputs', { id, sessionId, text: 'ls' })).body.error).toBe('id_conflict');
      expect(fake.sends).toHaveLength(1);
    } finally {
      outbox.mockRestore();
    }
  });

  it('is refused with 409 busy while a turn runs, as the composer refuses it', async () => {
    const sessionId = await codexChat();
    expect((await post('/v1/inputs', { id: randomUUID(), sessionId, text: 'first' })).status).toBe(202);
    const busy = await post('/v1/inputs', { id: randomUUID(), sessionId, text: 'second', interrupt: true });
    expect(busy.status).toBe(409);
    expect(busy.body.error).toBe('busy');
    expect(fake.sends.map((send) => send.text)).toEqual(['first']);
  });

  it('answers an engine refusal with 409 and its reason, never 500', async () => {
    const sessionId = await codexChat();
    fake.refuse = 'Codex is not signed in';
    const refused = await post('/v1/inputs', { id: randomUUID(), sessionId, text: 'pwd' });
    expect(refused).toEqual({ status: 409, body: { error: 'send_refused', detail: 'Codex is not signed in' } });
  });

  it('refuses a ChatGPT model choice for a chat that keeps its own', async () => {
    const sessionId = await codexChat();
    const reply = await post('/v1/inputs', { id: randomUUID(), sessionId, text: 'pwd', model: 'gpt-5', reasoningEffort: 'high' });
    expect(reply.status).toBe(400);
    expect(fake.sends).toEqual([]);
  });

  it('leaves a worker API chat to the run that owns it', async () => {
    const sessionId = await codexChat({ kind: 'worker', fromSessionId: null, agentId: 'w1', task: 'work' });
    expect((await post('/v1/inputs', { id: randomUUID(), sessionId, text: 'pwd' })).body.error).toBe('session_not_controllable');
    expect(fake.sends).toEqual([]);
  });
});

describe('a new API chat', () => {
  it('is created under the request id on that engine and sends its first message once', async () => {
    const id = randomUUID();
    const body = { id, engine: 'codex', model: 'gpt-5.5-codex', reasoningEffort: 'high', title: 'marks7 codex', text: 'pwd' };
    const created = await post('/v1/inputs', body);
    expect(created.status).toBe(202);
    expect(created.body).toMatchObject({ chat: { sessionId: id, engine: 'codex', model: 'gpt-5.5-codex', effort: 'high', approval: 'ask' }, created: true, replayed: false });
    expect(created.body.chat.conversationId).toMatch(/^cosapi-/);
    expect((await getSession(id))?.title).toBe('marks7 codex');
    expect(fake.sends).toEqual([{ sessionId: id, text: 'pwd' }]);

    // The chat itself proves the creation, across a restart of the process's memory too.
    resetControlApiChatsForTests();
    const again = await post('/v1/inputs', body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ chat: { sessionId: id }, created: false, replayed: true });
    expect(fake.sends).toHaveLength(1);

    // The same id is not a ChatGPT chat either.
    expect((await post('/v1/inputs', { id, text: 'pwd' })).body.error).toBe('id_conflict');
  });

  it('starts a Codex chat of the Empresa project with the configured approval (auto by default), never elsewhere', async () => {
    gate.company = true;
    try {
      const id = randomUUID();
      const created = await post('/v1/inputs', { id, engine: 'codex', text: 'pwd' });
      expect(created.status).toBe(202);
      expect(created.body.chat.approval).toBe('auto');
      expect((await storedChatRecord(id))?.approval).toBe('auto');
      gate.approval = 'ask';
      const asked = await post('/v1/inputs', { id: randomUUID(), engine: 'codex', text: 'pwd' });
      expect(asked.body.chat.approval).toBe('ask');
    } finally { gate.company = false; gate.approval = 'auto'; }
    const other = await post('/v1/inputs', { id: randomUUID(), engine: 'codex', text: 'pwd' });
    expect(other.body.chat.approval).toBe('ask');
  });

  it('validates the engine and its options before anything is created', async () => {
    const cases = [
      { id: randomUUID(), engine: 'gpt-web', text: 'pwd' },
      { id: randomUUID(), engine: 'codex', text: 'pwd', reasoningEffort: 'xhigh' },
      { id: randomUUID(), engine: 'codex', text: 'pwd', sessionId: await codexChat() },
      { id: randomUUID(), engine: 'codex', text: 'pwd', temporaryChat: true }
    ];
    for (const body of cases) {
      const reply = await post('/v1/inputs', body);
      expect(reply.status, JSON.stringify(body)).toBe(400);
      expect(await getSession(body.id)).toBeNull();
    }
    expect(fake.sends).toEqual([]);
  });

  it('is refused with 409 while its engine is unavailable', async () => {
    fake.available = false;
    const id = randomUUID();
    const reply = await post('/v1/inputs', { id, engine: 'codex', text: 'pwd' });
    expect(reply).toEqual({ status: 409, body: { error: 'engine_unavailable', detail: 'Codex is not signed in' } });
    expect(await getSession(id)).toBeNull();
  });

  it('refuses a project that does not exist', async () => {
    const reply = await post('/v1/inputs', { id: randomUUID(), engine: 'codex', text: 'pwd', projectId: randomUUID() });
    expect(reply.status).toBe(404);
    expect(fake.sends).toEqual([]);
  });
});

describe('reads and stop of an API chat', () => {
  it('names the engine, model and running turn; events are readable; Stop goes to the engine', async () => {
    const sessionId = await codexChat();
    const sent = await post('/v1/inputs', { id: randomUUID(), sessionId, text: 'pwd' });
    const turnId = sent.body.turnId as string;
    await automationDriver().start(sessionId, { kind: 'goal', prompt: 'private objective', maxTurns: 3, intervalMs: 0, firstRunAt: Date.now() + 3_600_000 });

    const list = await call('GET', '/v1/sessions?limit=50');
    expect(list.body.sessions.find((session: { id: string }) => session.id === sessionId)).toMatchObject({ engine: 'codex', model: 'gpt-5.5-codex', activeTurnId: turnId, automation: { kind: 'goal', status: 'active', running: true } });
    const automations = await call('GET', '/v1/automations');
    expect(automations.body).toMatchObject({ activeCount: 1, total: 1, automations: [expect.objectContaining({ sessionId, kind: 'goal', status: 'active' })] });
    expect(JSON.stringify(automations.body)).not.toContain('private objective');
    expect((await call('GET', '/v1/status')).body.automations).toEqual({ activeCount: 1, total: 1 });

    const detail = await call('GET', '/v1/sessions/' + sessionId + '?live=1');
    expect(detail.status).toBe(200);
    expect(detail.body.session).toMatchObject({ engine: 'codex', model: 'gpt-5.5-codex' });
    expect(detail.body.live).toMatchObject({ activeTurnId: turnId, canInject: false, canSendDirectly: false, automation: 'goal', automationStatus: 'running', automationNextRunAt: expect.any(Number) });
    expect(detail.body.apiChat).toMatchObject({ engine: 'codex', model: 'gpt-5.5-codex', effort: 'medium', approval: 'ask', running: true, automation: { kind: 'goal', status: 'active' }, pendingApproval: null });
    expect(JSON.stringify(detail.body)).not.toContain('private objective');

    const events = await call('GET', '/v1/sessions/' + sessionId + '/events');
    expect(events.body.events.map((event: { kind: string }) => event.kind)).toEqual(expect.arrayContaining(['user_message', 'turn_start']));

    expect((await post('/v1/sessions/' + sessionId + '/stop', { turnId: 'api-other' })).body.error).toBe('turn_not_running');
    const stopped = await post('/v1/sessions/' + sessionId + '/stop', { turnId });
    expect(stopped.status).toBe(202);
    expect(stopped.body.live).toMatchObject({ activeTurnId: turnId, stopPending: true });
    expect(fake.running.has(sessionId)).toBe(false);
    await automationDriver().control(sessionId, 'stop');
  });
});
