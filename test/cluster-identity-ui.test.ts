import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';

const original = { document: globalThis.document, window: globalThis.window };
let dom: JSDOM | null = null;
vi.mock('../src/renderer/i18n.js', () => ({ t: (value: string) => value, onLanguageChange: () => () => undefined,
  ui: (node: HTMLElement, _property: string, value: () => string) => { node.textContent = value(); return node; } }));
afterEach(() => { Object.assign(globalThis, original); dom?.window.close(); dom = null; vi.resetModules(); });

it('shows the installation ID and persists only explicit setting changes', async () => {
  dom = new JSDOM('<div id="clusterSettings"><h1 id="clusterTitle"></h1><p id="clusterSubtitle"></p><h2 id="clusterSectionTitle"></h2><p id="clusterSectionDescription"></p><b id="clusterEnabledLabel"></b><em id="clusterEnabledHint"></em><input id="clusterEnabled" type="checkbox"><b id="clusterShareLabel"></b><em id="clusterShareHint"></em><input id="clusterShareDefaultAccount" type="checkbox"><b id="clusterHostLabel"></b><em id="clusterHostStatus"></em><b id="clusterQuotaLabel"></b><em id="clusterQuotaStatus"></em><button id="clusterRefreshCapacity"></button><p id="clusterCapacityStatus"></p><b id="clusterIdentityLabel"></b><em id="clusterIdentityHint"></em><code id="clusterIdentity"></code><button id="clusterIdentityCopy"></button><b id="clusterNicknameLabel"></b><em id="clusterNicknameHint"></em><input id="clusterNickname"><button id="clusterSave"></button><p id="clusterStatus"></p></div>', { url: 'http://localhost' });
  Object.assign(globalThis, { document: dom.window.document, window: dom.window });
  const calls: unknown[] = [];
  const api = { cluster: vi.fn(async (action: string, payload?: unknown) => {
    calls.push({ action, payload });
    return { ok: true as const, data: { version: 2 as const, installationId: '0123456789abcdef0123456789abcdef', nickname: action === 'update' ? 'Avell' : '', enabled: false, shareDefaultAccount: false } };
  }), writeClipboard: vi.fn(async () => true) };
  const { initClusterUi } = await import('../src/renderer/cluster-ui.js');
  initClusterUi(api as never);
  await vi.waitFor(() => expect(dom!.window.document.getElementById('clusterIdentity')!.textContent).toBe('0123456789abcdef0123456789abcdef'));
  (dom.window.document.getElementById('clusterIdentityCopy') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(api.writeClipboard).toHaveBeenCalledWith('0123456789abcdef0123456789abcdef'));
  const input = dom.window.document.getElementById('clusterNickname') as HTMLInputElement;
  input.value = 'Avell';
  (dom.window.document.getElementById('clusterSave') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(calls).toContainEqual({ action: 'update', payload: { nickname: 'Avell' } }));
  expect((dom.window.document.getElementById('clusterShareDefaultAccount') as HTMLInputElement).disabled).toBe(true);
  expect(calls.some(call => JSON.stringify(call).includes('capacity'))).toBe(false);
});
