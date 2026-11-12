import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeTempDir, writeTree } from './helpers.js';
import {
  CLAUDE_DIRECT_SETTINGS, CLAUDE_FLAG_SETTINGS, CLAUDE_ROUTER_ENV_KEYS, claudeRouteSettings, codexRouteOverrides, detectClaudeRouter,
  CODEX_OFFICIAL_BASE_URLS, CODEX_OFFICIAL_CATALOG, codexOfficialBaseUrl, detectCodexRouter, codexProviderWarning, effectiveRoute, localProxyAnswers, type RoutingEnvironment
} from '../src/main/agent-engine/router.js';
import { codexServerArgv } from '../src/main/agent-engine/codex-protocol.js';
import net from 'node:net';

// Synthetic copies of what Claude Code Router writes into the user's files (no real key or home).
const CCR_CLAUDE_SETTINGS = JSON.stringify({
  env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456', ANTHROPIC_API_BASE_URL: 'http://127.0.0.1:3456', ANTHROPIC_MODEL: 'Local/router-model', CCR_CLAUDE_CODE_MODEL: 'Local/router-model' },
  apiKeyHelper: '/bin/echo synthetic', theme: 'dark'
});
const CCR_CODEX_CONFIG = [
  '# BEGIN CCR managed profile',
  'model_provider = "claude-code-router"',
  'model = "router-model"',
  'model_catalog_json = "/somewhere/ccr-model-catalog.json"',
  '# END CCR managed profile',
  'model_reasoning_effort = "medium"',
  '',
  '[projects."/work"]',
  'trust_level = "trusted"',
  '',
  '# BEGIN CCR managed Codex provider',
  '[model_providers.claude-code-router]',
  'name = "Claude Code Router"',
  'base_url = "http://127.0.0.1:3456/v1"',
  'wire_api = "responses"',
  '# END CCR managed Codex provider',
  ''
].join('\n');

let home: string;
const environment = (env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = 'linux'): RoutingEnvironment => ({ home, env, platform });

beforeEach(async () => { home = await makeTempDir('cos-router-'); });
afterEach(async () => { await removeTempDir(home); });

describe('Claude Code Router detection: Claude Code', () => {
  it('detects CCR in settings.json env and reads nothing secret', async () => {
    await writeTree(home, { '.claude/settings.json': CCR_CLAUDE_SETTINGS });
    expect(detectClaudeRouter(environment())).toEqual({ detected: true, model: 'Local/router-model' });
  });

  it('detects CCR on another port only by its marks, and never a remote gateway or a plain local proxy', async () => {
    await writeTree(home, { '.claude/settings.json': JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://localhost:9999' } }) });
    expect(detectClaudeRouter(environment()).detected).toBe(false);
    await writeTree(home, { '.claude/settings.json.ccr-original': '{}' });
    expect(detectClaudeRouter(environment()).detected).toBe(true);
    await writeTree(home, { '.claude/settings.json': JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com' } }) });
    expect(detectClaudeRouter(environment()).detected).toBe(false);
    await writeTree(home, { '.claude/settings.json': JSON.stringify({ env: {} }) });
    expect(detectClaudeRouter(environment()).detected).toBe(false);
    await writeTree(home, { '.claude/settings.json': 'not json' });
    expect(detectClaudeRouter(environment()).detected).toBe(false);
  });

  it('detects an inherited CCR base URL, honours CLAUDE_CONFIG_DIR and reads nothing on Windows', async () => {
    expect(detectClaudeRouter(environment({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456' })).detected).toBe(true);
    // The settings' own (empty) value wins over the inherited one, as in Claude Code.
    await writeTree(home, { '.claude/settings.json': JSON.stringify({ env: { ANTHROPIC_BASE_URL: '' } }) });
    expect(detectClaudeRouter(environment({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456' })).detected).toBe(false);
    await writeTree(home, { 'other/settings.json': CCR_CLAUDE_SETTINGS });
    expect(detectClaudeRouter(environment({ CLAUDE_CONFIG_DIR: path.join(home, 'other') })).detected).toBe(true);
    await writeTree(home, { '.claude/settings.json': CCR_CLAUDE_SETTINGS });
    expect(detectClaudeRouter(environment({}, 'win32')).detected).toBe(false);
  });

  it('gives the direct route a settings layer that unsets every router variable and the key helper', () => {
    const direct = JSON.parse(CLAUDE_DIRECT_SETTINGS) as { env: Record<string, string>; apiKeyHelper: string; permissions: unknown };
    expect(Object.keys(direct.env).sort()).toEqual([...CLAUDE_ROUTER_ENV_KEYS].sort());
    expect(Object.values(direct.env).every(value => value === '')).toBe(true);
    expect(direct).toMatchObject({ apiKeyHelper: '', permissions: { disableBypassPermissionsMode: 'disable' } });
    expect(claudeRouteSettings('direct', { detected: true })).toBe(CLAUDE_DIRECT_SETTINGS);
    expect(claudeRouteSettings('router', { detected: true })).toBe(CLAUDE_FLAG_SETTINGS);
    // Without a router nothing is overridden: a user's own gateway or key helper keeps working.
    expect(claudeRouteSettings('direct', { detected: false })).toBe(CLAUDE_FLAG_SETTINGS);
  });
});

describe('Claude Code Router detection: Codex', () => {
  it('reports configured CCR or an incompatible provider without editing or exposing the TOML', async () => {
    const file = path.join(home, '.codex', 'config.toml');
    await writeTree(home, { '.codex/config.toml': CCR_CODEX_CONFIG });
    expect(codexProviderWarning(environment())).toBe('ccr');
    expect(await fs.readFile(file, 'utf8')).toBe(CCR_CODEX_CONFIG);
    await writeTree(home, { '.codex/config.toml': 'model_provider = "private-vendor"\n# private token synthetic\n' });
    expect(codexProviderWarning(environment())).toBe('incompatible');
    expect(await fs.readFile(file, 'utf8')).toContain('private token synthetic');
    await writeTree(home, { '.codex/config.toml': 'model_provider = "openai"\n' });
    expect(codexProviderWarning(environment())).toBeNull();
  });
  it('detects CCR as the provider and uses the built-in provider and Codex\'s official catalog directly', async () => {
    await writeTree(home, { '.codex/config.toml': CCR_CODEX_CONFIG });
    const detection = detectCodexRouter(environment());
    expect(detection).toEqual({
      detected: true, provider: 'claude-code-router',
      directOverrides: ['model_provider="openai"', `model_catalog_json=${JSON.stringify(CODEX_OFFICIAL_CATALOG(path.join(home, '.codex')))}`]
    });
    expect(codexRouteOverrides('direct', detection)).toEqual(detection.directOverrides);
    expect(codexRouteOverrides('router', detection)).toEqual([]);
    // A router profile without a catalog of its own: only the provider is switched.
    await writeTree(home, { '.codex/config.toml': CCR_CODEX_CONFIG.replace(/^model_catalog_json = .*$/m, '') });
    expect(detectCodexRouter(environment()).directOverrides).toEqual(['model_provider="openai"']);
  });

  it('leaves Codex alone with the built-in provider, another provider of the user, a broken file or none, and on Windows', async () => {
    expect(detectCodexRouter(environment()).detected).toBe(false);
    await writeTree(home, { '.codex/config.toml': 'model_provider = "openai"\n' });
    expect(detectCodexRouter(environment()).detected).toBe(false);
    await writeTree(home, { '.codex/config.toml': 'model_provider = "azure"\n[model_providers.azure]\nname = "Azure"\nbase_url = "https://example.openai.azure.com/openai"\n' });
    expect(detectCodexRouter(environment())).toEqual({ detected: false, provider: null, directOverrides: [] });
    await writeTree(home, { '.codex/config.toml': 'model_provider = = broken' });
    expect(detectCodexRouter(environment()).detected).toBe(false);
    await writeTree(home, { '.codex/config.toml': CCR_CODEX_CONFIG });
    expect(detectCodexRouter(environment({}, 'win32')).detected).toBe(false);
    expect(detectCodexRouter(environment({ CODEX_HOME: path.join(home, 'nowhere') })).detected).toBe(false);
  });

  it('resets a loopback openai_base_url to the official endpoint of the sign-in on the direct route', async () => {
    const proxied = `openai_base_url = "http://127.0.0.1:17841/v1"\n${CCR_CODEX_CONFIG}`;
    await writeTree(home, { '.codex/config.toml': proxied, '.codex/auth.json': JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'synthetic' } }) });
    const detection = detectCodexRouter(environment());
    expect(detection.directOverrides).toEqual(['model_provider="openai"', `openai_base_url="${CODEX_OFFICIAL_BASE_URLS.chatgpt}"`,
      `model_catalog_json=${JSON.stringify(CODEX_OFFICIAL_CATALOG(path.join(home, '.codex')))}`]);
    expect(detection.localProxy).toBeUndefined();
    expect(codexRouteOverrides('router', detection)).toEqual([]);
    expect(() => codexServerArgv('/tmp/s', codexRouteOverrides('direct', detection))).not.toThrow();
    // Only an API-key sign-in gets the API endpoint; other loopback spellings count too.
    await writeTree(home, { '.codex/auth.json': JSON.stringify({ auth_mode: 'apikey' }) });
    expect(detectCodexRouter(environment()).directOverrides).toContain(`openai_base_url="${CODEX_OFFICIAL_BASE_URLS.api}"`);
    for (const base of ['http://localhost:9/v1', 'http://[::1]:9/v1', 'http://127.1.2.3:9/v1']) {
      await writeTree(home, { '.codex/config.toml': `openai_base_url = "${base}"\n${CCR_CODEX_CONFIG}` });
      expect(detectCodexRouter(environment()).directOverrides).toContain(`openai_base_url="${CODEX_OFFICIAL_BASE_URLS.api}"`);
    }
    // A missing or half-written auth.json (during `codex login`) must not send a ChatGPT account to the API.
    await fs.rm(path.join(home, '.codex', 'auth.json'));
    expect(codexOfficialBaseUrl(path.join(home, '.codex'))).toBe(CODEX_OFFICIAL_BASE_URLS.chatgpt);
    await writeTree(home, { '.codex/auth.json': '{"auth_mode": "chat' });
    expect(codexOfficialBaseUrl(path.join(home, '.codex'))).toBe(CODEX_OFFICIAL_BASE_URLS.chatgpt);
  });

  it('keeps a remote openai_base_url; a loopback one or a foreign catalog never reaches the direct route', async () => {
    const official = `model_catalog_json=${JSON.stringify(CODEX_OFFICIAL_CATALOG(path.join(home, '.codex')))}`;
    await writeTree(home, { '.codex/config.toml': `openai_base_url = "https://gateway.example.com/v1"\n${CCR_CODEX_CONFIG}` });
    expect(detectCodexRouter(environment()).directOverrides).toEqual(['model_provider="openai"', official]);
    await writeTree(home, { '.codex/config.toml': 'openai_base_url = "https://gateway.example.com/v1"\n' });
    expect(detectCodexRouter(environment())).toEqual({ detected: false, provider: null, directOverrides: [] });

    await writeTree(home, { '.codex/config.toml': 'openai_base_url = "http://127.0.0.1:17841/v1"\n', '.codex/auth.json': JSON.stringify({ auth_mode: 'chatgpt' }) });
    const detection = detectCodexRouter(environment());
    expect(detection).toEqual({
      detected: false, provider: null, directOverrides: [`openai_base_url="${CODEX_OFFICIAL_BASE_URLS.chatgpt}"`],
      localProxy: { host: '127.0.0.1', port: 17841, override: `openai_base_url="${CODEX_OFFICIAL_BASE_URLS.chatgpt}"` }
    });
    // The direct route is the CLI's own account (CEO, 2026-10-30): the proxy is set aside even while it answers.
    expect(codexRouteOverrides('direct', detection)).toEqual([`openai_base_url="${CODEX_OFFICIAL_BASE_URLS.chatgpt}"`]);
    // Without a router, a catalog another tool wrote (e.g. CCR's) is replaced by Codex's official one.
    await writeTree(home, { '.codex/config.toml': 'model_provider = "openai"\nmodel_catalog_json = "/x/ccr-model-catalog.json"\n' });
    expect(detectCodexRouter(environment()).directOverrides).toEqual([official]);
    await writeTree(home, { '.codex/config.toml': 'openai_base_url = "http://127.0.0.1:17841/v1"\n' });
    expect(codexRouteOverrides('direct', detection, true)).toEqual([`openai_base_url="${CODEX_OFFICIAL_BASE_URLS.chatgpt}"`]);
    expect(codexRouteOverrides('router', detection, true)).toEqual([`openai_base_url="${CODEX_OFFICIAL_BASE_URLS.chatgpt}"`]);
    await writeTree(home, { '.codex/config.toml': 'model_provider = "openai"\nopenai_base_url = "http://localhost:17841/v1"\n' });
    expect(detectCodexRouter(environment()).localProxy?.port).toBe(17841);
    expect(detectCodexRouter(environment({}, 'win32')).localProxy).toBeUndefined();
  });

  it('probes a local proxy port', async () => {
    const server = net.createServer(socket => socket.destroy());
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    expect(await localProxyAnswers({ host: '127.0.0.1', port })).toBe(true);
    await new Promise<void>(resolve => server.close(() => resolve()));
    expect(await localProxyAnswers({ host: '127.0.0.1', port })).toBe(false);
  });

  it('accepts only the two official openai_base_url overrides', () => {
    for (const url of Object.values(CODEX_OFFICIAL_BASE_URLS)) expect(() => codexServerArgv('/tmp/s', [`openai_base_url="${url}"`])).not.toThrow();
    for (const bad of ['openai_base_url="http://127.0.0.1:17841/v1"', 'openai_base_url="https://evil.example.com/v1"',
      'openai_base_url="https://api.openai.com/v1/../x"', 'openai_base_url="https://chatgpt.com/backend-api/codex" ', 'openai_base_url=https://api.openai.com/v1']) {
      expect(() => codexServerArgv('/tmp/s', [bad])).toThrow('Invalid Codex route override');
    }
  });

  it('runs one process for both routes without a router', () => {
    expect(effectiveRoute('router', { detected: false })).toBe('direct');
    expect(effectiveRoute('router', { detected: true })).toBe('router');
    expect(codexRouteOverrides('direct', { detected: false, provider: null, directOverrides: [] })).toEqual([]);
  });
});
