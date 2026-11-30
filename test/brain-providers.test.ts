import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { removeTempDir } from './helpers.js';
import { brainSettingsSchema, type BrainSettings } from '../src/shared/brain.js';

let settings: BrainSettings = brainSettingsSchema.parse({});
const sessionOwners = vi.hoisted(() => new Map<string, any>());
vi.mock('../src/main/brain/settings.js', () => ({ getBrainSettings: () => settings }));
vi.mock('../src/main/session/store.js', () => ({ getSession: async (id: string) => sessionOwners.get(id) ?? null }));
vi.mock('../src/main/markspanel-auth.js', () => ({ markspanelBrainSession: async () => ({ access: 'panel-bearer-value', id: 'panel-user-1' }) }));
// These provider transport fixtures test remote API behavior, not the separate
// MarksPanel authorization boundary. Keep that boundary explicit and synthetic.
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({ requireMarkspanelAccess: () => undefined }));

const { configureVaultForTests, createVault, putVault, listVault } = await import('../src/main/marks-vault.js');
const brainStore = await import('../src/main/brain/store.js');
const { configureBrainForTests, brainSave, brainGet } = brainStore;
const { combinedRecall, configureClaudeMemRecall, mergeRecall, providerStatuses, syncSavedMemory, retryClaudeMemSavedMemorySync, deleteRemoteCopy, formatRecall } = await import('../src/main/brain/recall.js');
const { findMarksCodeCredential } = await import('../src/main/brain/provider-keys.js');

const MASTER = 'correct horse battery staple';
const folders: string[] = [];
const temp = () => { const dir = mkdtempSync(path.join(tmpdir(), 'brain-providers-')); folders.push(dir); return dir; };
type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: any };
const seen: Record<string, Seen[]> = { ai: [], ov: [], marks: [] };
const servers: Server[] = [];
const base: Record<string, string> = {};
async function readBody(request: IncomingMessage): Promise<any> {
  let text = ''; for await (const chunk of request) text += chunk;
  try { return text ? JSON.parse(text) : undefined; } catch { return text; }
}
async function serve(name: string, handler: (seen: Seen) => { status?: number; body?: unknown; headers?: Record<string, string | undefined>; raw?: string } | null): Promise<void> {
  const server = createServer(async (request, response) => {
    const entry: Seen = { method: request.method!, url: request.url!, headers: request.headers, body: await readBody(request) };
    seen[name]!.push(entry);
    const reply = handler(entry);
    if (!reply) return; // never answers: exercises the provider timeout
    response.writeHead(reply.status ?? 200, Object.fromEntries(Object.entries({ 'content-type': 'application/json', ...reply.headers }).filter(([, v]) => v !== undefined)) as Record<string, string>);
    response.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  base[name] = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const aiWrites: any[] = [];
let marksHang = false;

beforeAll(async () => {
  await serve('ai', ({ headers, body }) => {
    if (headers.authorization !== 'Bearer ai-token-value') return { status: 401 };
    if (!body?.id) return { status: 202, raw: '' };
    const result = body.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
      : body.method === 'tools/list' ? { tools: [{ name: 'memory_query', inputSchema: { properties: { query: {}, project: {} } } }, { name: 'memory_write_page', inputSchema: { properties: { path: {}, body: {} } } }] }
      : body.params.name === 'memory_query' ? { content: [{ type: 'text', text: JSON.stringify({ hits: [{ id: 'p1', path: 'decisions/pnpm.md', title: 'Package manager', snippet: 'The project uses pnpm' }, { id: 'p2', path: 'notes/dup.md', snippet: 'Shared fact about Brain' }] }) }] }
      : (aiWrites.push(body.params.arguments), { content: [{ type: 'text', text: '{"ok":true}' }] });
    // Exercise the event-stream answer the streamable HTTP transport may choose.
    return body.method === 'tools/call' ? { headers: { 'content-type': 'text/event-stream' }, raw: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n` }
      : { body: { jsonrpc: '2.0', id: body.id, result }, headers: { 'mcp-session-id': 'fake-session' } };
  });
  await serve('ov', ({ url }) => url === '/api/v1/system/status' ? { body: { status: 'ok', result: { user: 'marcos' } } }
    : { body: { status: 'ok', result: { memories: [{ uri: 'viking://user/marcos/memories/editor.md', abstract: 'Editor is neovim', score: 0.8 }], resources: [], skills: [] } } });
  await serve('marks', ({ url, headers }) => {
    if (marksHang && url !== '/health') return null;
    if (url === '/health') return { body: { ok: true } };
    if (headers['x-api-key'] !== 'marks-api-key-value') return { status: 401 };
    if (url === '/memories/human/recall') return { body: { memories: [{ id: 'm1', content: 'Deploys go through MarksPanel' }, { id: 'm2', content: 'shared fact about brain' }], scores: [0.9, 0.5] } };
    if (url === '/memories/human') return { body: { id: 'remote-77' } };
    return { status: 404 };
  });
  const dir = temp();
  configureVaultForTests(path.join(dir, 'vault.json'), { getKey: async () => localKey, setKey: async value => { localKey = value; } });
  await createVault(MASTER);
  await putVault({ name: 'brain.ai-memory', value: 'ai-token-value', origin: base.ai!, header: 'Authorization', insecureHttp: true }, MASTER);
  await putVault({ name: 'brain.marks-memories', value: 'marks-api-key-value', origin: base.marks!, header: 'X-API-Key', insecureHttp: true }, MASTER);
  configureBrainForTests(path.join(dir, 'brain.sqlite'));
  await brainSave({ content: 'Shared fact about Brain' });
  await brainSave({ content: 'Local note: the project uses pnpm workspaces' });
});
let localKey: string | null = null;
afterEach(() => { configureClaudeMemRecall(null); sessionOwners.clear(); for (const list of Object.values(seen)) list.length = 0; aiWrites.length = 0; marksHang = false; });
afterAll(async () => {
  for (const server of servers) await new Promise(resolve => server.close(resolve));
  // Releasing the SQLite connection is essential on Windows; unlinking an
  // open database fails with EBUSY there even though POSIX permits it.
  configureBrainForTests(path.join(tmpdir(), 'brain-providers-unused.sqlite'));
  for (const dir of folders) await removeTempDir(dir);
});
function configure(overrides: { remoteRecall?: boolean; remoteSync?: boolean; ai?: object; ov?: object; marks?: object } = {}): void {
  settings = brainSettingsSchema.parse({
    remoteRecall: overrides.remoteRecall ?? true, remoteSync: overrides.remoteSync ?? false,
    providers: {
      aiMemory: { enabled: true, url: `${base.ai}/mcp`, timeoutMs: 2000, ...overrides.ai },
      openviking: { enabled: true, url: base.ov, timeoutMs: 2000, ...overrides.ov },
      marksApi: { enabled: true, url: base.marks, timeoutMs: 2000, ...overrides.marks }
    }
  });
}

describe('Brain H1b providers', () => {
  it('uses claude-mem first only for the explicit slot, then falls back to Brain SQLite', async () => {
    configure({ remoteRecall: false });
    const searched: number[] = [];
    let historyCalls = 0;
    configureClaudeMemRecall({
      save: async () => undefined,
      deleteObservation: async () => undefined,
      discoverSessionObservations: async () => [],
      recall: async (slot: 1 | 2 | 3, _query, _limit, options) => {
        searched.push(slot);
        const slotHit = { id: `claude-mem:slot:${slot}:row`, namespace: `slot:${slot}` as const, content: 'Native dynamic memory' };
        if (!options?.includeHistory) return [slotHit];
        historyCalls++;
        return [slotHit, { id: 'claude-mem:history:row', namespace: 'history' as const, content: 'Legacy memory' }];
      },
      searchHistory: async () => { historyCalls++; return [{ id: 'claude-mem:history:row', namespace: 'history', content: 'Legacy memory' }]; }
    });
    const scoped = await combinedRecall('pnpm', { slot: 2, slotAuthorityEpoch: 'epoch-two' });
    expect(searched).toEqual([2]);
    expect(scoped.items.map(item => item.id)).toEqual(['claude-mem:slot:2:row', expect.stringMatching(/^[0-9a-f-]+$/)]);
    const unscoped = await combinedRecall('pnpm');
    expect(searched).toEqual([2]);
    expect(unscoped.items.every(item => item.id !== 'claude-mem:slot:2:row')).toBe(true);
    expect(historyCalls).toBe(0);
    const explicit = await combinedRecall('pnpm', { slot: 2, slotAuthorityEpoch: 'epoch-two', includeHistory: true });
    expect(historyCalls).toBe(1);
    expect(explicit.items.some(item => item.id === 'claude-mem:history:row')).toBe(true);
    const unboundExplicit = await combinedRecall('pnpm', { includeHistory: true });
    expect(historyCalls).toBe(2);
    expect(unboundExplicit.items.some(item => item.id === 'claude-mem:history:row')).toBe(true);
    configureClaudeMemRecall(null);
  });

  it('keeps another slot chat memory out of ordinary recall while retaining shared and explicit history', async () => {
    configure({ remoteRecall: true });
    await brainSave({ content: 'Slot one secret BluePex course memo', provenance: {
      source: 'chat', sessionId: 'slot-one-session', slot: 1, slotAuthorityEpoch: 'epoch-one'
    } });
    await brainSave({ content: 'Shared BluePex course account preference', provenance: { source: 'user' } });
    configureClaudeMemRecall({ save: async () => undefined, deleteObservation: async () => undefined, discoverSessionObservations: async () => [],
      searchHistory: async () => [], recall: async (_slot, _query, _limit, options) =>
      options?.includeHistory ? [{ id: 'claude-mem:history:explicit', content: 'legacy BluePex history', namespace: 'history' }] : [] });

    const ordinary = await combinedRecall('BluePex course', { slot: 2, slotAuthorityEpoch: 'epoch-two' });
    expect(ordinary.remote).toBe(false);
    expect(ordinary.items.map(item => item.content)).toContain('Shared BluePex course account preference');
    expect(ordinary.items.map(item => item.content)).not.toContain('Slot one secret BluePex course memo');
    expect(ordinary.items.some(item => item.id === 'claude-mem:history:explicit')).toBe(false);

    const explicit = await combinedRecall('BluePex history', { slot: 2, slotAuthorityEpoch: 'epoch-two', includeHistory: true });
    expect(explicit.remote).toBe(true);
    expect(explicit.items.map(item => item.content)).toContain('legacy BluePex history');
    expect(explicit.items.map(item => item.content)).not.toContain('Slot one secret BluePex course memo');
    configureClaudeMemRecall(null);
  });

  it('never queries a slot namespace without a valid authority epoch', async () => {
    configure({ remoteRecall: true });
    const slotCalls: number[] = [];
    let historyCalls = 0;
    configureClaudeMemRecall({ save: async () => undefined, deleteObservation: async () => undefined, discoverSessionObservations: async () => [], recall: async slot => {
      slotCalls.push(slot);
      return [{ id: `claude-mem:slot:${slot}:row`, content: 'slot memory', namespace: `slot:${slot}` }];
    }, searchHistory: async () => {
      historyCalls++;
      return [{ id: 'claude-mem:history:explicit', content: 'legacy history', namespace: 'history' }];
    } });

    const missingEpoch = await combinedRecall('legacy', { slot: 2 });
    expect(missingEpoch.remote).toBe(false);
    expect(missingEpoch.items.some(item => item.id.startsWith('claude-mem:slot:'))).toBe(false);
    expect(slotCalls).toEqual([]);
    expect(historyCalls).toBe(0);

    const explicitHistory = await combinedRecall('legacy', { slot: 2, slotAuthorityEpoch: '', includeHistory: true });
    expect(explicitHistory.items.some(item => item.id === 'claude-mem:history:explicit')).toBe(true);
    expect(explicitHistory.remote).toBe(true);
    expect(slotCalls).toEqual([]);
    expect(historyCalls).toBe(1);
    configureClaudeMemRecall(null);
  });

  it('waits for the slot memory worker before querying durable SQLite, and falls back after worker failure', async () => {
    configure({ remoteRecall: false });
    const order: string[] = [];
    let finishWorker!: () => void;
    const workerGate = new Promise<void>(resolve => { finishWorker = resolve; });
    const originalSearch = brainStore.brainSearch.bind(brainStore);
    const searchSpy = vi.spyOn(brainStore, 'brainSearch').mockImplementation(async (...args) => {
      order.push('sqlite');
      return originalSearch(...args);
    });
    try {
      configureClaudeMemRecall({
        save: async () => undefined,
        deleteObservation: async () => undefined,
        discoverSessionObservations: async () => [],
        recall: async () => {
          order.push('claude-mem');
          await workerGate;
          return [{ id: 'claude-mem:first', namespace: 'slot:1', content: 'Worker memory' }];
        },
        searchHistory: async () => []
      });
      const pending = combinedRecall('pnpm', { slot: 1, slotAuthorityEpoch: 'epoch-one' });
      expect(order).toEqual(['claude-mem']);
      finishWorker();
      const result = await pending;
      expect(order).toEqual(['claude-mem', 'sqlite']);
      expect(result.items.map(item => item.content)).toContain('Worker memory');
      expect(result.items.some(item => item.content.includes('project uses pnpm'))).toBe(true);

      order.length = 0;
      configureClaudeMemRecall({ save: async () => undefined, deleteObservation: async () => undefined, discoverSessionObservations: async () => [],
        recall: async () => { order.push('claude-mem'); throw new Error('offline'); }, searchHistory: async () => [] });
      const fallback = await combinedRecall('pnpm', { slot: 1, slotAuthorityEpoch: 'epoch-one' });
      expect(order).toEqual(['claude-mem', 'sqlite']);
      expect(fallback.items.some(item => item.content.includes('project uses pnpm'))).toBe(true);
    } finally {
      configureClaudeMemRecall(null);
      searchSpy.mockRestore();
    }
  });

  it('keeps recall local, with no request, until remote recall is on', async () => {
    configure({ remoteRecall: false });
    const result = await combinedRecall('pnpm');
    expect(result.remote).toBe(false);
    expect(result.items.every(item => item.source === 'local')).toBe(true);
    expect(seen.ai!.length + seen.ov!.length + seen.marks!.length).toBe(0);
  });

  it('merges every enabled source, labels and de-duplicates results', async () => {
    configure();
    const result = await combinedRecall('brain pnpm', { limit: 12 });
    expect(result.errors).toEqual([]);
    const sources = new Set(result.items.map(item => item.source));
    expect([...sources].sort()).toEqual(['aiMemory', 'local', 'marksApi', 'openviking']);
    // "Shared fact about Brain" exists locally, on ai-memory and (case-folded) on the Marks API: once.
    expect(result.items.filter(item => item.content.toLowerCase() === 'shared fact about brain')).toHaveLength(1);
    expect(formatRecall(result.items)).toContain('[OpenViking] editor.md: Editor is neovim');
    // ai-memory: discovered tools and called the search tool with the vault bearer; MCP session kept.
    expect(seen.ai!.map(row => row.body?.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
    expect(seen.ai!.at(-1)!.headers['mcp-session-id']).toBe('fake-session');
    expect(seen.ai!.at(-1)!.body.params).toMatchObject({ name: 'memory_query', arguments: { query: 'brain pnpm', limit: 12 } });
    // OpenViking: find against the memories target, no credential needed on loopback.
    expect(seen.ov!.at(-1)).toMatchObject({ url: '/api/v1/search/find', body: { query: 'brain pnpm', target_uri: 'viking://~/memories', score_threshold: 0 } });
    expect(seen.ov!.at(-1)!.headers.authorization).toBeUndefined();
    // Marks API: X-API-Key from the vault; Markspanel bearer is not sent in apiKey mode.
    const marks = seen.marks!.at(-1)!;
    expect(marks).toMatchObject({ url: '/memories/human/recall', body: { cue: 'brain pnpm', limit: 12, user_id: 'marks-local' } });
    expect(marks.headers.authorization).toBeUndefined();
  });

  it('sends the Markspanel bearer and org headers only when that auth is chosen', async () => {
    configure({ ai: { enabled: false }, ov: { enabled: false }, marks: { auth: 'both', orgId: 'org-1', customerId: 'cust-1' } });
    await combinedRecall('deploy');
    const headers = seen.marks!.at(-1)!.headers;
    expect(headers).toMatchObject({ 'x-api-key': 'marks-api-key-value', authorization: 'Bearer panel-bearer-value', 'x-org-id': 'org-1', 'x-customer-id': 'cust-1' });
    expect(seen.marks!.at(-1)!.body.user_id).toBe('panel-user-1');
  });

  it('reports each provider error separately: stopped, timeout, missing key, insecure', async () => {
    configure({ ai: { secret: 'brain.missing' }, ov: { url: 'http://127.0.0.1:9' }, marks: { timeoutMs: 1000 } });
    marksHang = true;
    const result = await combinedRecall('brain');
    // Local results survive every remote failure.
    expect(result.items.map(item => item.source)).toEqual(['local']);
    const errors = Object.fromEntries(result.errors.map(row => [row.source, row.error]));
    expect(errors.aiMemory).toMatch(/Add vault entry brain\.missing/);
    expect(seen.ai!).toHaveLength(0); // no key: nothing was sent
    expect(errors.openviking).toMatch(/not running.*openviking-server --config/);
    expect(errors.marksApi).toMatch(/Timed out/);
    configure({ ai: { enabled: false }, ov: { enabled: false }, marks: { url: 'http://memories.example.invalid:8689' } });
    const insecure = await combinedRecall('anything');
    expect(insecure.errors).toEqual([{ source: 'marksApi', error: expect.stringMatching(/insecure HTTP is acknowledged/) }]);
  });

  it('refuses a vault entry bound to another origin', async () => {
    configure({ ov: { enabled: false }, marks: { enabled: false }, ai: { secret: 'brain.marks-memories' } });
    const result = await combinedRecall('pnpm');
    expect(result.errors).toEqual([{ source: 'aiMemory', error: expect.stringMatching(/bound to another origin/) }]);
    expect(seen.ai!).toHaveLength(0);
  });

  it('redacts vault values from the query before it leaves the machine', async () => {
    configure({ ai: { enabled: false }, ov: { enabled: false } });
    await combinedRecall('my key is marks-api-key-value ok');
    expect(JSON.stringify(seen.marks!.at(-1)!.body)).not.toContain('marks-api-key-value');
    expect(seen.marks!.at(-1)!.body.cue).toContain('[secret:brain.marks-memories]');
  });

  it('syncs a saved memory only with remote sync on, and records the remote id', async () => {
    configure({ remoteSync: false });
    const memory = await brainSave({ content: 'Sync candidate memory' });
    expect(await syncSavedMemory(memory)).toEqual([{ source: 'claudeMem', ok: false, error: 'Exact slot identity unavailable; kept local' }]);
    expect(aiWrites).toHaveLength(0);
    configure({ remoteSync: true });
    const results = await syncSavedMemory(memory);
    expect(results).toEqual([{ source: 'aiMemory', ok: true }, { source: 'marksApi', ok: true },
      { source: 'claudeMem', ok: false, error: 'Exact slot identity unavailable; kept local' }]);
    expect(aiWrites[0]).toMatchObject({ path: `notes/chat-marks-${memory.contentHash.slice(0, 16)}.md`, body: '# Sync candidate memory\n\nSync candidate memory\n' });
    expect(seen.marks!.find(row => row.url === '/memories/human')!.body).toMatchObject({ content: 'Sync candidate memory', source_name: 'chat-marks', type: 'semantic' });
    expect((await brainGet(memory.id))!.remote).toMatchObject({ provider: 'marksApi', remoteId: 'remote-77' });
    // Imported memories never leave the machine.
    const imported = await brainSave({ content: 'Imported memory', provenance: { source: 'import' } });
    expect(await syncSavedMemory(imported)).toEqual([]);
  });

  it('queues slot-proven /remember saves while claude-mem is down, retries idempotently, and cascades deletion', async () => {
    configure({ remoteSync: false });
    const memory = await brainSave({ content: 'Slot two saved note', provenance: {
      source: 'chat', sessionId: 'slot-two-session', slot: 2, slotAuthorityEpoch: 'epoch-two'
    } });
    sessionOwners.set('slot-two-session', { id: 'slot-two-session', slot: 2, slotAuthorityEpoch: 'epoch-two' });
    expect(await syncSavedMemory(memory)).toEqual([{ source: 'claudeMem', ok: false, pending: true, error: 'Worker unavailable; queued for retry' }]);
    expect(await brainStore.brainListClaudeMemSavedPending()).toHaveLength(1);
    await brainStore.brainSetRemote(memory.id, { provider: 'marksApi', remoteId: 'marks-remote-keep', syncedAt: 1 });
    const saves: any[] = [], deletes: string[] = [];
    let nextRemoteId = 12345;
    configureClaudeMemRecall({
      save: async record => { saves.push(record); return String(nextRemoteId++); },
      deleteObservation: async id => { deletes.push(id); },
      discoverSessionObservations: async () => [], recall: async () => [], searchHistory: async () => []
    });
    await retryClaudeMemSavedMemorySync();
    await retryClaudeMemSavedMemorySync();
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ namespace: 'slot:2', sessionId: 'slot-two-session', role: 'user' });
    expect(await brainStore.brainListClaudeMemSavedPending()).toHaveLength(0);
    expect((await brainGet(memory.id))!.remote).toMatchObject({ provider: 'claudeMem', links: [
      { provider: 'marksApi', remoteId: 'marks-remote-keep' }, { provider: 'claudeMem', remoteId: '12345' }
    ] });
    const updated = await brainStore.brainUpdate(memory.id, { content: 'Edited slot two saved note' });
    expect(updated).not.toBeNull();
    expect(await syncSavedMemory(updated!)).toEqual([{ source: 'claudeMem', ok: true }]);
    expect(saves).toHaveLength(2);
    expect(deletes).toEqual(['12345']);
    expect(await brainStore.brainListClaudeMemSavedDeletes()).toEqual([]);
    configureClaudeMemRecall(null);
    await deleteRemoteCopy(updated!);
    expect(await brainStore.brainListClaudeMemSavedDeletes()).toEqual(['12346']);
    configureClaudeMemRecall({
      save: async () => undefined, deleteObservation: async id => { deletes.push(id); },
      discoverSessionObservations: async () => [], recall: async () => [], searchHistory: async () => []
    });
    await retryClaudeMemSavedMemorySync();
    expect(deletes).toEqual(['12345', '12346']);
    expect(await brainStore.brainListClaudeMemSavedDeletes()).toEqual([]);
  });

  it('drops stale claude-mem retries after the session moves to another slot epoch', async () => {
    configure({ remoteSync: false });
    const memory = await brainSave({ content: 'Must stay local after reassignment', provenance: {
      source: 'chat', sessionId: 'slot-two-session', slot: 2, slotAuthorityEpoch: 'old-epoch'
    } });
    await brainStore.brainQueueClaudeMemSaved(memory.id, { memoryId: memory.id, sessionId: 'slot-two-session', slot: 2, slotEpoch: 'old-epoch' });
    sessionOwners.set('slot-two-session', { id: 'slot-two-session', slot: 1, slotAuthorityEpoch: 'new-epoch' });
    const saves: unknown[] = [];
    configureClaudeMemRecall({ save: async row => { saves.push(row); return '12345'; }, deleteObservation: async () => undefined,
      discoverSessionObservations: async () => [], recall: async () => [], searchHistory: async () => [] });
    await retryClaudeMemSavedMemorySync();
    expect(saves).toEqual([]);
    expect(await brainStore.brainListClaudeMemSavedPending()).toEqual([]);
    expect(await brainGet(memory.id)).toMatchObject({ content: 'Must stay local after reassignment' });
  });

  it('drops a stale claude-mem retry on the idempotent-link fast path after an epoch change', async () => {
    configure({ remoteSync: false });
    const memory = await brainSave({ content: 'Stale idempotent save', provenance: {
      source: 'chat', sessionId: 'slot-two-session', slot: 2, slotAuthorityEpoch: 'old-epoch'
    } });
    const owner = { memoryId: memory.id, sessionId: 'slot-two-session', slot: 2 as const, slotEpoch: 'old-epoch' };
    const fingerprint = createHash('sha256').update(JSON.stringify([memory.id, memory.contentHash, 2, 'old-epoch'])).digest('hex');
    await brainStore.brainAckClaudeMemSaved({ memoryId: memory.id, slot: 2, slotEpoch: 'old-epoch', fingerprint, remoteId: '12345' });
    await brainStore.brainQueueClaudeMemSaved(memory.id, owner);
    let slotReads = 0;
    sessionOwners.set('slot-two-session', {
      id: 'slot-two-session',
      get slot() { return ++slotReads === 1 ? 2 : 1; },
      slotAuthorityEpoch: 'old-epoch'
    });
    const saves: unknown[] = [];
    configureClaudeMemRecall({ save: async row => { saves.push(row); return 'new-remote'; }, deleteObservation: async () => undefined,
      discoverSessionObservations: async () => [], recall: async () => [], searchHistory: async () => [] });
    await retryClaudeMemSavedMemorySync();
    expect(saves).toEqual([]);
    expect(await brainStore.brainListClaudeMemSavedPending()).toEqual([]);
    expect(slotReads).toBe(2);
    expect(await brainGet(memory.id)).toMatchObject({ content: 'Stale idempotent save' });
  });

  it('clears a duplicate pending claude-mem retry when its current idempotent link exists', async () => {
    configure({ remoteSync: false });
    const memory = await brainSave({ content: 'Idempotent saved note', provenance: {
      source: 'chat', sessionId: 'slot-two-session', slot: 2, slotAuthorityEpoch: 'epoch-two'
    } });
    const owner = { memoryId: memory.id, sessionId: 'slot-two-session', slot: 2 as const, slotEpoch: 'epoch-two' };
    sessionOwners.set('slot-two-session', { id: 'slot-two-session', slot: 2, slotAuthorityEpoch: 'epoch-two' });
    const fingerprint = createHash('sha256').update(JSON.stringify([memory.id, memory.contentHash, 2, 'epoch-two'])).digest('hex');
    await brainStore.brainAckClaudeMemSaved({ memoryId: memory.id, slot: 2, slotEpoch: 'epoch-two', fingerprint, remoteId: '20002' });
    await brainStore.brainQueueClaudeMemSaved(memory.id, owner);
    const saves: unknown[] = [];
    configureClaudeMemRecall({ save: async row => { saves.push(row); return '20003'; }, deleteObservation: async () => undefined,
      discoverSessionObservations: async () => [], recall: async () => [], searchHistory: async () => [] });
    await retryClaudeMemSavedMemorySync();
    expect(saves).toEqual([]);
    expect(await brainStore.brainListClaudeMemSavedPending()).toEqual([]);
    expect(await brainStore.brainGetClaudeMemSavedLink(memory.id, 2, 'epoch-two')).toMatchObject({ remoteId: '20002', fingerprint });
  });

  it('keeps durable save retries isolated by slot identity for the same memory', async () => {
    const memory = await brainSave({ content: 'Shared note with explicit slot destinations' });
    await brainStore.brainQueueClaudeMemSaved(memory.id, { memoryId: memory.id, sessionId: 'slot-one-session', slot: 1, slotEpoch: 'epoch-one' });
    await brainStore.brainQueueClaudeMemSaved(memory.id, { memoryId: memory.id, sessionId: 'slot-two-session', slot: 2, slotEpoch: 'epoch-two' });
    expect(await brainStore.brainListClaudeMemSavedPending()).toHaveLength(2);
    await brainStore.brainAckClaudeMemSaved({ memoryId: memory.id, slot: 1, slotEpoch: 'epoch-one', fingerprint: 'a'.repeat(64), remoteId: '20001' });
    const pending = await brainStore.brainListClaudeMemSavedPending();
    expect(pending).toMatchObject([{ memoryId: memory.id, sessionId: 'slot-two-session', slot: 2, slotEpoch: 'epoch-two' }]);
    await brainStore.brainRemoveClaudeMemSavedLinks(memory.id);
  });

  it('shows provider status for Doctor and Sources with the OpenViking start hint', async () => {
    configure({ ov: { url: 'http://127.0.0.1:9' } });
    const rows = await providerStatuses(true);
    const by = Object.fromEntries(rows.map(row => [row.id, row]));
    expect(by.local).toMatchObject({ state: 'ok', enabled: true });
    expect(by.aiMemory).toMatchObject({ state: 'ok', hasKey: true, detail: '2 tools; search memory_query, save memory_write_page' });
    expect(by.openviking).toMatchObject({ state: 'stopped', hasKey: false });
    expect(by.openviking!.detail).toMatch(/openviking-server --config ~\/\.openviking\/ov\.conf/);
    expect(by.marksApi).toMatchObject({ state: 'ok', hasKey: true });
    configure({ remoteRecall: false, ai: { enabled: false }, ov: { enabled: false }, marks: { enabled: false } });
    expect((await providerStatuses(false)).filter(row => row.id !== 'local').map(row => row.state)).toEqual(['disabled', 'disabled', 'disabled']);
  });

  it('shows a persisted key even when the provider URL changes, without claiming it can authenticate', async () => {
    configure({ ai: { secret: 'brain.marks-memories' }, ov: { enabled: false }, marks: { enabled: false } });
    const row = (await providerStatuses(false)).find(item => item.id === 'aiMemory');
    expect(row?.hasKey).toBe(true);
    expect(row?.state).toBe('disabled');
  });

  it('does not mistake an unreadable persisted vault for absent Brain credentials', async () => {
    configure();
    const existingKey = localKey;
    localKey = null; // Simulate a missing OS key, leaving the synthetic vault file intact.
    try {
      const rows = await providerStatuses(false);
      for (const id of ['aiMemory', 'openviking', 'marksApi']) {
        expect(rows.find(item => item.id === id)?.hasKey).toBeUndefined();
      }
    } finally { localKey = existingKey; }
    expect((await providerStatuses(false)).find(row => row.id === 'aiMemory')?.hasKey).toBe(true);
  });

  it('budgets merged recall by count and characters, round-robin across sources', () => {
    const item = (source: 'local' | 'aiMemory', n: number) => ({ source, id: `${source}:${n}`, content: 'x'.repeat(400), contentHash: `${source}${n}`.padEnd(64, '0') });
    const merged = mergeRecall([[item('local', 1), item('local', 2), item('local', 3)], [item('aiMemory', 1)]], 3, 1000);
    expect(merged.map(row => row.id)).toEqual(['local:1', 'aiMemory:1', 'local:2']);
    expect(merged.reduce((total, row) => total + row.content.length, 0)).toBeLessThanOrEqual(1000);
  });
});

describe('Brain H1b credentials', () => {
  it('stores plain-HTTP vault origins only with the explicit insecure flag', async () => {
    await expect(putVault({ name: 'plain', value: 'v', origin: 'http://api.example.test:8689', header: 'X-API-Key' }, MASTER)).rejects.toThrow(/HTTPS/);
    await putVault({ name: 'plain', value: 'v', origin: 'http://api.example.test:8689', header: 'X-API-Key', insecureHttp: true }, MASTER);
    expect((await listVault()).find(row => row.name === 'plain')).toEqual({ name: 'plain', origin: 'http://api.example.test:8689', header: 'X-API-Key', insecureHttp: true });
  });

  it('finds MarksCode credentials in config homes without exposing other fields', async () => {
    const home = temp();
    mkdirSync(path.join(home, 'markscode'));
    writeFileSync(path.join(home, 'markscode', 'markscode.json'), JSON.stringify({ mcp: { 'ai-memory': { type: 'remote', url: 'https://memory.example/mcp', headers: { Authorization: 'Bearer abc123' } } } }));
    writeFileSync(path.join(home, 'markscode', 'access.json'), JSON.stringify({ username: 'u', memories_api_key: 'k-456' }));
    expect(await findMarksCodeCredential('aiMemory', [path.join(home, 'missing'), path.join(home, 'markscode')])).toBe('abc123');
    expect(await findMarksCodeCredential('marksApi', [path.join(home, 'markscode')])).toBe('k-456');
    expect(await findMarksCodeCredential('marksApi', [path.join(home, 'missing')])).toBeNull();
  });
});
