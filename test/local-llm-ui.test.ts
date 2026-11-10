import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { createLocalLlmUi } from '../src/renderer/local-llm-ui.js';
import { localLlmStatus } from '../src/shared/local-llm.js';

const original = { window: globalThis.window, document: globalThis.document };
const doms: JSDOM[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(globalThis, original);
  for (const dom of doms.splice(0)) dom.window.close();
});

function setup(api: { localLlmPreflight: () => Promise<any> }) {
  const dom = new JSDOM('<div id="modules"></div>', { url: 'http://localhost/' });
  doms.push(dom);
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  const root = dom.window.document.getElementById('modules')!;
  const ui = createLocalLlmUi(api as any, root);
  return { dom, root, ui };
}

it('does not invoke an engine or even hardware detection before explicit refresh', async () => {
  const localLlmPreflight = vi.fn(async () => ({ ok: false, error: 'blocked' }));
  const { root } = setup({ localLlmPreflight });
  expect(localLlmPreflight).not.toHaveBeenCalled();
  expect(root.querySelectorAll('[role=listitem]')).toHaveLength(4);
  expect(root.querySelector('#localLlmState')?.textContent).toBe('Off by default');
  expect(root.querySelector<HTMLButtonElement>('#localLlmInstall')?.disabled).toBe(true);
  expect(root.textContent).toContain('Not measured');
  expect(root.textContent).toContain('Not verified');
});

it('projects read-only hardware, roles and memory fit; keeps downloads disabled', async () => {
  const status = localLlmStatus({
    platform: 'linux', cpuModel: 'Core test', cpuThreads: 24,
    ramTotalBytes: 32 * 1024 ** 3, ramAvailableBytes: 14 * 1024 ** 3,
    gpuName: 'RTX Laptop', vramTotalBytes: 8188 * 1024 ** 2,
    vramFreeBytes: 6506 * 1024 ** 2, gpuError: null
  });
  const localLlmPreflight = vi.fn(async () => ({ ok: true as const, data: status }));
  const { root, ui } = setup({ localLlmPreflight });
  await ui.refresh();
  expect(localLlmPreflight).toHaveBeenCalledOnce();
  expect(root.querySelector('#localLlmHardware')?.textContent).toContain('RTX Laptop');
  expect(root.querySelector('#localLlmHardware')?.textContent).toContain('RAM available');
  expect(root.querySelectorAll('[data-fit=hybrid]')).toHaveLength(2);
  expect(root.querySelectorAll('[data-fit=gpu]')).toHaveLength(1);
  expect(root.querySelectorAll('[data-fit=blocked]')).toHaveLength(1);
  expect(root.querySelector<HTMLButtonElement>('#localLlmInstall')?.disabled).toBe(true);
});

it('handles rejected or malformed protected IPC without exposing error contents', async () => {
  const localLlmPreflight = vi.fn(async () => { throw new Error('secret /root/private/system-path'); });
  const { root, ui } = setup({ localLlmPreflight });
  await expect(ui.refresh()).resolves.toBeUndefined();
  expect(root.textContent).toContain('Hardware detection failed');
  expect(root.textContent).not.toContain('secret');
  expect(root.querySelector<HTMLButtonElement>('#localLlmInstall')?.disabled).toBe(true);
});
