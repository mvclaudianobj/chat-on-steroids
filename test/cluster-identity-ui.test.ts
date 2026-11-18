import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';

const original = { document: globalThis.document, window: globalThis.window };
let dom: JSDOM | null = null;
vi.mock('../src/renderer/i18n.js', () => ({ t: (value: string) => value, onLanguageChange: () => () => undefined }));
afterEach(() => { Object.assign(globalThis, original); dom?.window.close(); dom = null; vi.resetModules(); });

it('shows the installation ID and sends only the editable nickname', async () => {
  dom = new JSDOM('<div id="clusterSettings"><code id="clusterIdentity"></code><input id="clusterNickname"><button id="clusterSave"></button><p id="clusterStatus"></p></div>', { url: 'http://localhost' });
  Object.assign(globalThis, { document: dom.window.document, window: dom.window });
  const calls: unknown[] = [];
  const api = { cluster: vi.fn(async (action: string, payload?: unknown) => {
    calls.push({ action, payload });
    return { ok: true as const, data: { version: 1 as const, installationId: '0123456789abcdef0123456789abcdef', nickname: action === 'update' ? 'Avell' : '' } };
  }) };
  const { initClusterUi } = await import('../src/renderer/cluster-ui.js');
  initClusterUi(api as never);
  await vi.waitFor(() => expect(dom!.window.document.getElementById('clusterIdentity')!.textContent).toContain('0123456789abcdef0123456789abcdef'));
  const input = dom.window.document.getElementById('clusterNickname') as HTMLInputElement;
  input.value = 'Avell';
  (dom.window.document.getElementById('clusterSave') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(calls).toContainEqual({ action: 'update', payload: { nickname: 'Avell' } }));
});
