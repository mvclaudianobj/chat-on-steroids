import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { configureVaultForTests, createVault, putVault } = await import('../src/main/marks-vault.js');
const { assertClaudeMemObserverAllowed, claudeMemObserverEnvironment, claudeMemObserverKey, storeClaudeMemObserverKey } = await import('../src/main/brain/claude-mem-provider.js');
const { externalObserverDecision, requestExternalObserver } = await import('../src/main/brain/claude-mem-external-observer.js');
const { startClaudeMemObserver } = await import('../src/main/brain/claude-mem-observer.js');
type ObserverSettings = import('../src/shared/brain.js').ClaudeMemObserverSettings;

let folder = '';
let server: Server | null = null;
let osKey: string | null = null;
const master = 'fake test vault password only';
async function listen(handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void): Promise<string> {
  server = createServer(handler);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  return `http://127.0.0.1:${address.port}`;
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'claude-mem-observer-test-'));
  osKey = null;
  configureVaultForTests(join(folder, 'vault.json'), { getKey: async () => osKey, setKey: async value => { osKey = value; } });
  await createVault(master);
});
afterEach(async () => {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = null;
  configureVaultForTests('', null);
  osKey = null;
  if (folder) await rm(folder, { recursive: true, force: true });
  folder = '';
  vi.restoreAllMocks();
});

const external = (provider: 'gemini' | 'openrouter' | 'anthropic', consentFor: ObserverSettings['consentFor'] = provider): ObserverSettings => ({ provider, model: 'fixture-model', consentFor });

describe('claude-mem external observer boundary', () => {
  it('keeps Chat Marks default local and refuses external use without exact provider consent', async () => {
    expect(assertClaudeMemObserverAllowed({ provider: 'chatmarks', model: '', consentFor: null })).toBeUndefined();
    expect(() => assertClaudeMemObserverAllowed(external('gemini', null))).toThrow(/consent/);
    expect(() => assertClaudeMemObserverAllowed(external('gemini', 'openrouter'))).toThrow(/consent/);
    expect(() => externalObserverDecision(external('gemini', null), 'fake-api-key-123')).toThrow(/consent/);
  });

  it('stores external credentials only in the vault and enforces exact origin binding', async () => {
    const settings = external('openrouter');
    await storeClaudeMemObserverKey('openrouter', 'fake-api-key-123', master);
    expect(await claudeMemObserverKey(settings)).toBe('fake-api-key-123');
    await putVault({ name: 'brain.claude-mem.openrouter', value: 'wrong-origin-test-key', origin: 'https://evil.example', header: 'Authorization' }, master);
    expect(await claudeMemObserverKey(settings)).toBeNull();
  });

  it('sends no third-party key to the worker child environment', async () => {
    const settings = external('anthropic');
    const env = claudeMemObserverEnvironment(settings, 'fake-anthropic-key-123');
    expect(env).toEqual({ CLAUDE_MEM_PROVIDER: 'openai-compatible', CLAUDE_MEM_OPENAI_COMPAT_MODEL: 'chatmarks' });
    expect(Object.values(env).join(' ')).not.toContain('fake-anthropic-key');
    expect(() => claudeMemObserverEnvironment(settings, null)).toThrow(/vault/);
  });

  it('revokes the old provider adapter before a new observer is used', async () => {
    let calls = 0;
    const fixture = await listen((req, res) => {
      calls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url?.includes('/models/')
        ? { candidates: [{ content: { parts: [{ text: 'fixture observation' }] } }] }
        : { choices: [{ message: { content: 'fixture observation' } }] }));
    });
    const hooks = { busy: async () => false, decide: async () => 'unused', subscribe: () => () => undefined };
    const old = await startClaudeMemObserver(external('openrouter'), 'old-fake-key-123', hooks,
      { testEndpoint: fixture, timeoutMs: 1000 });
    const postToObserver = (observer: { port: number; token: string }) => fetch(`http://127.0.0.1:${observer.port}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: `Bearer ${observer.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'chatmarks', messages: [{ role: 'user', content: 'safe note' }] })
    });
    expect((await postToObserver(old)).status).toBe(200);
    expect(calls).toBe(1);
    await old.stop();
    await expect(postToObserver(old)).rejects.toThrow();
    expect(calls).toBe(1);
    const next = await startClaudeMemObserver(external('gemini'), 'new-fake-key-123', hooks,
      { testEndpoint: fixture, timeoutMs: 1000 });
    expect((await postToObserver(next)).status).toBe(200);
    expect(calls).toBe(2);
    await next.stop();
  });

  it('calls only the injected local fixture, removes private/credential text, and bounds the response', async () => {
    let seen = '';
    const base = await listen((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', part => parts.push(Buffer.from(part)));
      req.on('end', () => {
        seen = Buffer.concat(parts).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'safe summary' } }] }));
      });
    });
    const result = await requestExternalObserver('openrouter', 'fake-key-123456', 'fixture-model',
      'public fact <private>private fact</private>', undefined, { testEndpoint: base });
    expect(result).toBe('safe summary');
    expect(seen).toContain('public fact');
    expect(seen).not.toContain('private fact');
    await expect(requestExternalObserver('openrouter', 'fake-key-123456', 'fixture-model',
      'public fact with password: test-secret-77', undefined, { testEndpoint: base })).rejects.toThrow(/safe observer text/);
    expect(seen).not.toContain('test-secret-77');
  });

  it('rejects redirects, times out, and refuses oversized provider responses', async () => {
    const redirect = await listen((_req, res) => { res.writeHead(302, { location: 'https://example.invalid' }); res.end(); });
    await expect(requestExternalObserver('gemini', 'fake-key-123456', 'fixture-model', 'safe prompt', undefined,
      { testEndpoint: redirect })).rejects.toThrow(/request failed/);
    await new Promise<void>(resolve => server!.close(() => resolve())); server = null;

    const slow = await listen((_req, res) => { setTimeout(() => { res.writeHead(200); res.end('{}'); }, 1500); });
    await expect(requestExternalObserver('anthropic', 'fake-key-123456', 'fixture-model', 'safe prompt', undefined,
      { testEndpoint: slow, timeoutMs: 1000 })).rejects.toThrow(/timed out/);
    await new Promise<void>(resolve => server!.close(() => resolve())); server = null;

    const oversized = await listen((_req, res) => { res.writeHead(200); res.end(JSON.stringify({ content: [{ text: 'x'.repeat(2000) }] })); });
    await expect(requestExternalObserver('anthropic', 'fake-key-123456', 'fixture-model', 'safe prompt', undefined,
      { testEndpoint: oversized, responseLimit: 300 })).rejects.toThrow(/too large/);
  });
});
