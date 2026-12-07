import { beforeEach, describe, expect, it, vi } from 'vitest';

const durable = new Map<string, unknown>();
const secrets = new Map<string, string>();
let revision = 1;
let storageAvailable = true;
let unreadable = false;
let credentialGate: Promise<void> | null = null;
let onCredentialRead: (() => void) | null = null;
vi.mock('../src/main/logger.js', async importOriginal => ({ ...(await importOriginal<typeof import('../src/main/logger.js')>()), logWarn: vi.fn() }));
vi.mock('../src/main/durable.js', () => ({
  readDurable: async (name: string) => durable.get(name) ?? null,
  writeDurableNow: async (name: string, value: unknown) => { durable.set(name, structuredClone(value)); }
}));
vi.mock('../src/main/secrets.js', () => ({
  getSecret: async (key: string) => { onCredentialRead?.(); await credentialGate; return secrets.get(key) ?? null; },
  hasSecret: async (key: string) => secrets.has(key),
  secureStorageStatus: async () => ({ available: storageAvailable, detail: storageAvailable ? null : 'unavailable' }),
  storedSecretsUnreadable: () => unreadable,
  setSecret: async (key: string, value: string) => { revision++; if (value.trim()) secrets.set(key, value.trim()); else secrets.delete(key); },
  secretsRevision: () => revision
}));
vi.mock('../src/main/markspanel-auth.js', () => ({
  markspanelBrainSession: async () => ({ access: 'synthetic-panel-session', id: 'markspanel:6' }),
  markspanelAccessBlocked: () => false
}));

const { listApiChatModels, parseModelList, resetApiChatCatalogForTests } = await import('../src/main/api-chat/catalog');
const { testApiChat } = await import('../src/main/api-chat/ipc');
const { connectMarksAi, marksAiStatus, resetMarksAiCredentialsForTests, revokeMarksAi } = await import('../src/main/api-chat/marksai-credentials');
const { apiChatStatus, resetApiChatSettingsForTests, setApiChatKey, toggleFavoriteModel, noteRecentModel, updateApiChatSettings, API_CHAT_SETTINGS_STATE } = await import('../src/main/api-chat/settings');
const { logWarn } = await import('../src/main/logger.js');

const listing = { object: 'list', data: [
  { id: 'gpt-6-sol', owned_by: 'openai' },
  { id: 'gpt-image-2', owned_by: 'openai' },
  { id: 'claude-opus-5-5', owned_by: 'anthropic' },
  { id: 'claude-opus-5-5', owned_by: 'anthropic' },
  { id: 'claude-haiku-5-5', owned_by: 'anthropic' },
  { id: 42 }
] };

beforeEach(() => {
  vi.mocked(logWarn).mockClear();
  delete process.env.MARKSAI_PORTAL_BASE_URL;
  storageAvailable = true;
  unreadable = false;
  credentialGate = null;
  onCredentialRead = null;
  durable.clear();
  secrets.clear();
  resetApiChatCatalogForTests();
  resetApiChatSettingsForTests();
  resetMarksAiCredentialsForTests();
});

describe('API chat catalogue and settings', () => {
  it('keeps every listed model once, with its exact id, classified by modality', () => {
    expect(parseModelList(listing).map(model => `${model.id}:${model.modality}`)).toEqual(['claude-haiku-5-5:chat', 'claude-opus-5-5:chat', 'gpt-6-sol:chat', 'gpt-image-2:image']);
    expect(() => parseModelList({ models: [] })).toThrow('could not read');
  });

  it('searches, pages and caches per endpoint and stored key', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(listing)));
    expect(await listApiChatModels({ query: 'opus' }, fetchImpl)).toEqual({ models: [{ id: 'claude-opus-5-5', ownedBy: 'anthropic', modality: 'chat', favorite: false, recent: false, availability: null }], total: 1 });
    expect((await listApiChatModels({ modality: 'image' }, fetchImpl)).models.map(model => model.id)).toEqual(['gpt-image-2']);
    expect((await listApiChatModels({}, fetchImpl)).models.some(model => model.modality !== 'chat')).toBe(false);
    expect((await listApiChatModels({ offset: 1, limit: 1 }, fetchImpl)).models.map(model => model.id)).toEqual(['claude-opus-5-5']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:18081/v1/models');
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
    // A new key is a new scope: the listing is fetched again, now with the key.
    await setApiChatKey('sk-new');
    await listApiChatModels({}, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(((fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1].headers as Record<string, string>).authorization).toBe('Bearer sk-new');
  });

  it('keeps the captured catalogue endpoint when settings change while its key is pending', async () => {
    await setApiChatKey('synthetic-cli');
    let unblock!: () => void;
    let reached!: () => void;
    const reading = new Promise<void>(resolve => { reached = resolve; });
    onCredentialRead = reached;
    credentialGate = new Promise<void>(resolve => { unblock = resolve; });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(listing)));
    const pending = listApiChatModels({ refresh: true }, fetchImpl);
    await reading;
    await updateApiChatSettings({ endpoint: 'http://127.0.0.1:9337/v1' });
    unblock();
    await pending;
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:18081/v1/models',
      expect.objectContaining({ headers: { authorization: 'Bearer synthetic-cli' } }));
  });

  it('keeps the captured completion endpoint when settings change while its key is pending', async () => {
    await updateApiChatSettings({ model: 'gpt-6-sol' });
    await setApiChatKey('synthetic-cli');
    let unblock!: () => void;
    let reached!: () => void;
    const reading = new Promise<void>(resolve => { reached = resolve; });
    onCredentialRead = reached;
    credentialGate = new Promise<void>(resolve => { unblock = resolve; });
    const fetchImpl = vi.fn(async () => new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
    const pending = testApiChat(undefined, fetchImpl);
    await reading;
    await updateApiChatSettings({ endpoint: 'http://127.0.0.1:9337/v1' });
    unblock();
    await pending;
    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:18081/v1/chat/completions',
      expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer synthetic-cli' }) }));
  });

  it('reports whether a key is stored without ever returning it', async () => {
    expect(await apiChatStatus()).toEqual({ endpoint: 'http://127.0.0.1:18081/v1', defaultProvider: 'marksai', model: null, effort: null, favorites: [], recents: [], hasKey: false, keyPresence: 'absent', detected: null, keyRequired: false,
      marksAi: { connected: false, hostId: null, plan: null, quotaScope: null, dailyLimitUsd: null } });
    await setApiChatKey('sk-secret');
    const status = await apiChatStatus();
    expect(status.hasKey).toBe(true);
    expect(status.keyPresence).toBe('saved');
    expect(JSON.stringify(status)).not.toContain('sk-secret');
    await setApiChatKey('');
    expect((await apiChatStatus()).hasKey).toBe(false);
    expect((await apiChatStatus()).keyPresence).toBe('absent');
  });

  it('never mistakes locked or unreadable secure storage for an absent API key', async () => {
    await setApiChatKey('synthetic-token');
    storageAvailable = false;
    expect(await apiChatStatus()).toMatchObject({ hasKey: false, keyPresence: 'unavailable', keyRequired: false });
    storageAvailable = true;
    unreadable = true;
    expect(await apiChatStatus()).toMatchObject({ hasKey: false, keyPresence: 'unavailable' });
    unreadable = false;
    expect(await apiChatStatus()).toMatchObject({ hasKey: true, keyPresence: 'saved' });
  });

  it('saves a checked endpoint, model and effort, and refuses unsafe or unknown values', async () => {
    await updateApiChatSettings({ endpoint: 'http://localhost:8317/v1/', model: 'claude-opus-5-5', effort: 'high' });
    expect(durable.get(API_CHAT_SETTINGS_STATE)).toEqual({ endpoint: 'http://localhost:8317/v1', model: 'claude-opus-5-5', effort: 'high', favorites: [], recents: [] });
    await expect(updateApiChatSettings({ endpoint: 'http://10.0.0.2:8317/v1' })).rejects.toThrow('https, or http on this computer');
    await expect(updateApiChatSettings({ effort: 'max' })).rejects.toThrow();
    await expect(updateApiChatSettings({ key: 'sk' })).rejects.toThrow();
    expect((await apiChatStatus()).endpoint).toBe('http://localhost:8317/v1');
  });

  it('issues a per-install MarksAI key using mocked Portal/API calls and never returns it in status', async () => {
    const id = '123e4567-e89b-42d3-a456-426614174000';
    const key = 'sk-chatmarks-test-secret';
    durable.set('marksai-install-id', id);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/v1/chatmarks/credential')) {
        expect(url).toBe('https://novo.marks.ia.br/api/v1/chatmarks/credential');
        expect(init?.method).toBe('POST');
        expect((init?.headers as Record<string, string>).authorization).toBe('Bearer synthetic-panel-session');
        expect(JSON.parse(String(init?.body))).toEqual({ install_id: id });
        return new Response(JSON.stringify({ api_key: key, host_id: `chatmarks:${id}`, plan: 'full', quota_scope: 'per_installation', daily_limit_usd: null }), { headers: { 'content-type': 'application/json' } });
      }
      expect(url).toBe('https://api.marks.ia.br/v1/models');
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${key}`);
      return new Response(JSON.stringify(listing));
    });
    await updateApiChatSettings({ defaultProvider: 'marksai' });
    expect((await listApiChatModels({ engine: 'marksai' }, fetchImpl)).models.map(model => model.id)).toContain('gpt-6-sol');
    expect(durable.get('marksai-install-id')).toBe(id);
    expect(await marksAiStatus()).toEqual({ connected: true, hostId: `chatmarks:${id}`, plan: 'full', quotaScope: 'per_installation', dailyLimitUsd: null });
    resetMarksAiCredentialsForTests();
    expect(await marksAiStatus()).toEqual({ connected: true, hostId: `chatmarks:${id}`, plan: 'full', quotaScope: 'per_installation', dailyLimitUsd: null });
    expect(JSON.stringify(await apiChatStatus())).not.toContain(key);
    expect(JSON.stringify(await apiChatStatus())).not.toContain('synthetic-panel-session');
  });

  it.each([['default', 0.25], ['default', 0], ['full', 0.25]] as const)('accepts %s with finite limit %s and reloads metadata', async (plan, limit) => {
    const id = '123e4567-e89b-42d3-a456-426614174000';
    durable.set('marksai-install-id', id);
    const expected = { connected: true, hostId: `chatmarks:${id}`, plan, quotaScope: 'per_installation', dailyLimitUsd: limit };
    expect(await connectMarksAi(async () => Response.json({ api_key: 'synthetic-key', host_id: `chatmarks:${id}`, plan, quota_scope: 'per_installation', daily_limit_usd: limit }))).toEqual(expected);
    resetMarksAiCredentialsForTests();
    expect(await marksAiStatus()).toEqual(expected);
  });

  it.each([['default', null], ['unknown', null], ['unknown', 0.25], ['default', -1], ['default', '0.25'], ['full', undefined], ['default', undefined]] as const)('rejects invalid %s limit %s before saving a credential and rejects persisted metadata', async (plan, limit) => {
    const id = '123e4567-e89b-42d3-a456-426614174000';
    durable.set('marksai-install-id', id);
    await expect(connectMarksAi(async () => Response.json({ api_key: 'synthetic-key', host_id: `chatmarks:${id}`, plan, quota_scope: 'per_installation', daily_limit_usd: limit }))).rejects.toThrow('invalid credential metadata');
    expect(secrets.has('marks:chatMarksAiApiKey')).toBe(false);
    expect(durable.has('marksai-credential-meta')).toBe(false);
    secrets.set('marks:chatMarksAiApiKey', 'synthetic-existing-key');
    durable.set('marksai-credential-meta', { hostId: `chatmarks:${id}`, plan, quotaScope: 'per_installation', dailyLimitUsd: limit });
    resetMarksAiCredentialsForTests();
    expect(await marksAiStatus()).toEqual({ connected: true, hostId: null, plan: null, quotaScope: null, dailyLimitUsd: null });
  });

  it('defaults to MarksAI while disconnected and keeps an explicit CLIProxy choice', async () => {
    expect((await apiChatStatus()).defaultProvider).toBe('marksai');
    await updateApiChatSettings({ defaultProvider: 'cliproxy' });
    expect((await apiChatStatus()).defaultProvider).toBe('cliproxy');
  });

  it('uses only the configured trusted Portal host', async () => {
    process.env.MARKSAI_PORTAL_BASE_URL = 'https://dev.marks.ia.br';
    const id = '123e4567-e89b-42d3-a456-426614174000';
    durable.set('marksai-install-id', id);
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ api_key: 'sk-chatmarks-host-test', host_id: `chatmarks:${id}`, plan: 'default', quota_scope: 'per_installation', daily_limit_usd: 0.25 }), { headers: { 'content-type': 'application/json' } }));
    await connectMarksAi(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledWith('https://dev.marks.ia.br/api/v1/chatmarks/credential', expect.anything());
    process.env.MARKSAI_PORTAL_BASE_URL = 'https://attacker.example';
    secrets.delete('marks:chatMarksAiApiKey');
    resetMarksAiCredentialsForTests();
    await expect(connectMarksAi(vi.fn())).rejects.toThrow('host configuration is invalid');
  });

  it.each([
    [404, `<html>${'x'.repeat(32_800)}</html>`, 'text/html', 'HTTP 404'],
    [502, 'proxy failure', 'text/plain', 'HTTP 502'],
    [405, '', null, 'HTTP 405']
  ] as const)('reports HTTP %s without exposing a non-JSON response body', async (status, body, contentType, expected) => {
    let thrown: unknown;
    try { await connectMarksAi(async () => new Response(body, { status, headers: contentType ? { 'content-type': contentType } : {} })); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain(expected);
    if (body) expect(message).not.toContain(body);
  });

  it('bounds JSON Portal errors and includes the HTTP status without exposing response data', async () => {
    const body = 'x'.repeat(32_769);
    let thrown: unknown;
    try {
      await connectMarksAi(async () => new Response(body, { status: 502, headers: { 'content-type': 'application/json' } }));
    } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain('HTTP 502');
    expect((thrown as Error).message).toBe('MarksAI Portal is not available (HTTP 502).');
    expect((thrown as Error).message).not.toContain(body);
    expect(logWarn).toHaveBeenCalledWith(expect.stringContaining('JSON response exceeds 32768 bytes'));
    expect(JSON.stringify(vi.mocked(logWarn).mock.calls)).not.toContain(body);
  });

  it('rotates only through the mocked Portal and removes the local key before remote revoke', async () => {
    const id = '123e4567-e89b-42d3-a456-426614174000';
    durable.set('marksai-install-id', id);
    const firstKey = 'sk-chatmarks-first';
    const secondKey = 'sk-chatmarks-second';
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://novo.marks.ia.br/api/v1/chatmarks/credential/rotate');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ install_id: id });
      return new Response(JSON.stringify({ api_key: secondKey, host_id: `chatmarks:${id}`, plan: 'default', quota_scope: 'per_installation', daily_limit_usd: 0.25 }), { headers: { 'content-type': 'application/json' } });
    });
    await connectMarksAi(async () => new Response(JSON.stringify({ api_key: firstKey, host_id: `chatmarks:${id}`, plan: 'default', quota_scope: 'per_installation', daily_limit_usd: 0.25 }), { headers: { 'content-type': 'application/json' } }));
    const { rotateMarksAiCredential } = await import('../src/main/api-chat/marksai-credentials');
    await rotateMarksAiCredential(fetchImpl);
    expect(secrets.get('marks:chatMarksAiApiKey')).toBe(secondKey);
    expect(await rotateMarksAiCredential(fetchImpl, firstKey)).toBe(secondKey);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const revokeFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('DELETE');
      expect(secrets.has('marks:chatMarksAiApiKey')).toBe(false);
      expect(JSON.parse(String(init?.body))).toEqual({ install_id: id });
      return new Response(JSON.stringify({ revoked: false, queued: true }), { status: 202, headers: { 'content-type': 'application/json' } });
    });
    expect(await revokeMarksAi(revokeFetch)).toEqual({ queued: true });
    expect(secrets.has('marks:chatMarksAiApiKey')).toBe(false);
  });
});

describe('API chat favorites, recents, detection and availability', () => {
  const fetchList = vi.fn(async () => new Response(JSON.stringify(listing)));

  it('puts favorites first, then recents, then providers', async () => {
    await toggleFavoriteModel('gpt-6-sol');
    await noteRecentModel('claude-opus-5-5');
    const { models } = await listApiChatModels({}, fetchList);
    expect(models.map(model => [model.id, model.favorite, model.recent])).toEqual([
      ['gpt-6-sol', true, false], ['claude-opus-5-5', false, true], ['claude-haiku-5-5', false, false]
    ]);
    await toggleFavoriteModel('gpt-6-sol');
    expect((await apiChatStatus()).favorites).toEqual([]);
  });

  it('learns detection from the model list and an unanswered endpoint', async () => {
    await listApiChatModels({}, fetchList);
    expect((await apiChatStatus()).detected).toBe(true);
    resetApiChatCatalogForTests();
    await expect(listApiChatModels({}, async () => { throw new TypeError('connect ECONNREFUSED'); })).rejects.toThrow('Nothing answered at http://127.0.0.1:18081/v1');
    expect((await apiChatStatus()).detected).toBe(false);
  });

  it('records a model as available only after a real request, and asks for a key when refused without one', async () => {
    await updateApiChatSettings({ model: 'claude-opus-5-5' });
    const refused = async () => new Response(JSON.stringify({ error: { message: 'Missing API key' } }), { status: 401 });
    await expect(testApiChat(undefined, refused)).rejects.toThrow('HTTP 401: Missing API key');
    expect((await apiChatStatus()).keyRequired).toBe(true);
    let row = (await listApiChatModels({ query: 'opus' }, fetchList)).models[0]!;
    expect(row.availability).toMatchObject({ ok: false, error: 'HTTP 401: Missing API key' });
    await setApiChatKey('sk-ok');
    expect((await apiChatStatus()).keyRequired).toBe(false);
    const answered = async () => new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    expect(await testApiChat(undefined, answered)).toEqual({ model: 'claude-opus-5-5' });
    row = (await listApiChatModels({ query: 'opus', refresh: true }, fetchList)).models[0]!;
    expect(row.availability).toMatchObject({ ok: true });
  });
});
