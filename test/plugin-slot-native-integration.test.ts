import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers.js';
import { initConfigPath, loadConfig, getConfig } from '../src/main/config.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { initSessionStore, createSession, resetSessionStoreForTests } from '../src/main/session/store.js';
import { observeRequestCorrelation, resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { observeNativeSlotRequest, resetNativeSlotRequestProofsForTests } from '../src/main/slot-request-proof.js';
import { bindEmbeddedSlotBrowser, nativeEmbeddedSlotBinding,
  resetEmbeddedSlotBindingsForTests } from '../src/main/cos-browser/slot-connection.js';
import { approveExternalBrowser, revokeExternalBrowser } from '../src/main/external-browser-slot.js';
import { initSecretsPath, resetSecretsCacheForTests } from '../src/main/secrets.js';
import { nativeSlotBrowserBinding } from '../src/main/slot-browser-binding.js';
import { installSlotRoutingBackend, resetSlotRoutingForTests } from '../src/main/slot-routing.js';
import { pluginManager } from '../src/main/plugins/manager.js';
import { startMcpServer, type McpEndpoint } from '../src/main/mcp/server.js';
import type { SlotConfig } from '../src/shared/slots.js';

const externalSecrets = vi.hoisted(() => new Map<string, string>());
vi.mock('../src/main/secrets.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/main/secrets.js')>();
  return { ...actual,
    getSecret: vi.fn(async (key: string) => externalSecrets.get(key) ?? null),
    setSecret: vi.fn(async (key: string, value: string) => { if (value) externalSecrets.set(key, value); else externalSecrets.delete(key); }),
    setSecrets: vi.fn(async (values: Record<string, string>) => {
      for (const [key, value] of Object.entries(values)) { if (value) externalSecrets.set(key, value); else externalSecrets.delete(key); }
    })
  };
});

// This test uses actual HTTP bearer routes, the production kernel admission,
// the real native request/browser proof registries and a real stdio MCP plugin.
// It never injects installPluginSlotVerifier or a permissive callback.
let dir = '';
let endpoint: McpEndpoint | null = null;
afterEach(async () => {
  externalSecrets.clear();
  if (endpoint) await endpoint.stop();
  endpoint = null;
  await pluginManager.close();
  resetEmbeddedSlotBindingsForTests();
  await revokeExternalBrowser(2);
  await revokeExternalBrowser(3);
  resetSecretsCacheForTests();
  resetNativeSlotRequestProofsForTests();
  resetCorrelationRegistryForTests();
  resetSlotRoutingForTests();
  resetSessionStoreForTests();
  resetDurableForTests();
  if (dir) await removeTempDir(dir);
  dir = '';
});

const echoPlugin = `
const fs=require('node:fs'),rl=require('node:readline');
const tools=[{name:'Scoped.Echo',description:'Native slot echo',inputSchema:{type:'object',
  properties:{value:{type:'string'}},required:['value'],additionalProperties:false},
  annotations:{readOnlyHint:true}}];
rl.createInterface({input:process.stdin}).on('line',line=>{
  let m=JSON.parse(line);if(m.id===undefined)return;
  let result=m.method==='initialize'
    ? {protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'Native Slot Test',version:'1'}}
    :m.method==='tools/list' ? {tools}
    :m.method==='tools/call' ? {content:[{type:'text',text:'slot-two:'+m.params.arguments.value}]}
    :{};
  if(m.method==='tools/call')fs.appendFileSync(__CALL_LOG__, 'call\\n');
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
});
`;

async function rpc(url: string, method: string, params: Record<string, unknown>,
  requestId?: string): Promise<{ status: number; body: any }> {
  const response = await fetch(url, { method: 'POST',
    headers: { 'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(requestId ? { 'x-request-id': requestId + '/mcp' } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }) });
  const raw = await response.text();
  const data = raw.match(/^data: (.*)$/m)?.[1] ?? raw;
  return { status: response.status, body: JSON.parse(data) };
}

it.each([[2, 'cos'], [3, 'cos'], [2, 'chrome'], [3, 'chrome']] as const)(
  'executes a Slot %s %s plugin only with its exact native session and route proof', async (slot, browser) => {
  dir = await makeTempDir(`plugin-native-slot${slot}-`);
  initConfigPath(dir);
  if (browser !== 'cos') initSecretsPath(dir);
  await loadConfig();
  initDurableStore(dir);
  initSessionStore(dir);
  const entry = path.join(dir, 'slot-test.cjs');
  const calls = path.join(dir, 'side-effects.txt');
  await fs.writeFile(entry, echoPlugin.replace('__CALL_LOG__', JSON.stringify(calls)));
  try {
    await pluginManager.initialize(dir);
    const installed = await pluginManager.install({
      name: 'Native slot fixture',
      source: { kind: 'command', command: process.execPath, args: [entry] }
    });
    const pluginId = installed.plugins[0]!.id;
    const config = getConfig();
    const profile = `native-slot${slot}-profile`;
    const other = slot === 2 ? 3 : 2;
    const otherProfile = `native-slot${other}-profile`;
    const browserId = slot === 2 ? '1234567890123456' : 'abcdefghijklmnop';
    config.ui.slots![slot] = { ...config.ui.slots![slot], enabled: true,
      setupProfileId: profile, allowedPlugins: [pluginId], pluginPolicyEpoch: 1 };
    config.ui.slots![other] = { ...config.ui.slots![other], enabled: true,
      setupProfileId: otherProfile, allowedPlugins: [], pluginPolicyEpoch: 1 };
    const nativeSlots = Object.fromEntries([1, 2, 3].map(candidate => [candidate,
      { ...config.ui.slots![candidate as 1 | 2 | 3], slot: candidate,
        browser: candidate === 1 ? 'cos' : candidate === slot ? browser : 'chrome' }])) as Record<1 | 2 | 3, SlotConfig>;
    installSlotRoutingBackend({ getSlotConfig: slot => nativeSlots[slot],
      slotOfSession: async () => slot,
      connection: candidate => ({ slot: candidate, state: candidate === slot ? 'connected' : 'disconnected',
        browserId: candidate === slot ? browserId : null, seenAt: Date.now() }) });
    let binding: ReturnType<typeof nativeSlotBrowserBinding>;
    if (browser === 'cos') {
      expect(bindEmbeddedSlotBrowser(slot, browserId, true)).toBe(true);
      binding = nativeEmbeddedSlotBinding(slot, browserId);
    } else {
      await approveExternalBrowser(slot, browserId);
      binding = nativeSlotBrowserBinding(slot, browserId);
    }
    expect(binding).not.toBeNull();
    const slotBinding = binding!;
    let routeActive = true;
    const context = (setupProfileId: string) => () => ({
      roots: [], caps: config.capabilities, readOnly: false, sessionTools: false,
      agentTools: false, setupProfileId
    });
    endpoint = await startMcpServer(context('legacy-slot1'), {}, { additionalSlots: [
      { slot: 2, getContext: context(slot === 2 ? profile : otherProfile), admit: () => slot === 2 ? routeActive : true },
      { slot: 3, getContext: context(slot === 3 ? profile : otherProfile), admit: () => slot === 3 ? routeActive : true }
    ] });
    const slot2Url = endpoint.slotUrls![2]!.plugins;
    const slot3Url = endpoint.slotUrls![3]!.plugins;
    const allowedUrl = slot === 2 ? slot2Url : slot3Url;
    const deniedUrl = slot === 2 ? slot3Url : slot2Url;
    const catalog = await rpc(allowedUrl, 'tools/list', {});
    expect(catalog.status).toBe(200);
    expect(catalog.body.result.tools.some((item: { name: string }) => item.name === 'Scoped.Echo')).toBe(true);
    const deniedCatalog = await rpc(deniedUrl, 'tools/list', {});
    expect(deniedCatalog.body.result.tools.some((item: { name: string }) => item.name === 'Scoped.Echo')).toBe(false);

    // The route bearer is not sufficient: with no native request proof,
    // even the advertised tool must never reach its external process.
    const missing = await rpc(allowedUrl, 'tools/call',
      { name: 'Scoped.Echo', arguments: { value: 'without-proof' } }, 'unproved-native-request');
    expect(missing.body.result.isError).toBe(true);
    expect(JSON.stringify(missing.body)).toContain('MCP_SLOT_PROOF_REQUIRED');
    await expect(fs.readFile(calls, 'utf8')).rejects.toThrow();

    const conversationId = randomUUID();
    const session = await createSession({ conversationId, title: `Slot ${slot} native plugin` });
    const requestId = 'wfr_native_plugin_' + randomUUID().replaceAll('-', '');
    expect(observeRequestCorrelation({ requestId, sessionId: session.id, conversationId,
      messageId: `slot${slot}-message`, tool: 'Scoped.Echo', observedAt: Date.now() })).toBeTruthy();
    expect(observeNativeSlotRequest({ requestId, sessionId: session.id, conversationId, slot,
      browserId, bindingId: slotBinding.bindingId, bindingEpoch: slotBinding.bindingEpoch })).toBe(true);
    const admitted = await rpc(allowedUrl, 'tools/call',
      { name: 'Scoped.Echo', arguments: { value: 'authorized' } }, requestId);
    expect(admitted.status, JSON.stringify(admitted.body)).toBe(200);
    expect(admitted.body.result.isError, JSON.stringify(admitted.body)).not.toBe(true);
    expect(JSON.stringify(admitted.body.result)).toContain('slot-two:authorized');
    expect(await fs.readFile(calls, 'utf8')).toBe('call\n');
    const receipt = (pluginManager as any).verifiedSlots.get(slot);
    expect(receipt?.identity).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(receipt?.proof.setupProfileId).toBe(profile);
    expect(receipt?.proof.bindingEpoch).toBe(slotBinding.bindingEpoch);
    expect(receipt?.expiresAt).toBeGreaterThan(receipt?.verifiedAt);
    expect(pluginManager.statusForSlot(receipt.proof, true).verification).toMatchObject({
      state: 'verified', identity: receipt.identity, bindingEpoch: slotBinding.bindingEpoch
    });

    routeActive = false;
    const retired = await rpc(allowedUrl, 'tools/call',
      { name: 'Scoped.Echo', arguments: { value: 'stale' } }, requestId);
    expect(retired.status).toBe(503);
    expect(pluginManager.statusForSlot(receipt.proof, true).verification.state).toBe('unverified');
    expect(await fs.readFile(calls, 'utf8')).toBe('call\n');
  } finally { /* Test cleanup is owned by afterEach. */ }
  }
);
