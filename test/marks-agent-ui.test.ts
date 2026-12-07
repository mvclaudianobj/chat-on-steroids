import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type { AppApi } from '../src/preload/index.js';
import type { MarksAgentLoginEvent, MarksAgentStatus } from '../src/shared/marks-agent.js';
import { opensInCosBrowser } from '../src/shared/cos-browser-sites.js';

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const doms: JSDOM[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(globalThis, { window: originalWindow, document: originalDocument });
  for (const dom of doms.splice(0)) dom.window.close();
});

const status = (patch: Partial<MarksAgentStatus> = {}): MarksAgentStatus => ({
  supported: true, installed: false, binaryVersion: null, packageVersion: null, availablePackageVersion: '0.7.63-1', serviceState: 'unknown', serviceActive: false, serviceEnabled: null,
  hostId: null, loggedIn: false, inferenceCredentialPresent: false, inferencePlan: null, lastHeartbeatAt: null, ...patch
});

async function mount(api: Record<string, unknown>) {
  const dom = new JSDOM('<main id="settings"></main><main id="setup"></main>', { url: 'http://localhost' });
  doms.push(dom);
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  const parent = dom.window.document.getElementById('settings')!;
  const { createMarksAgentUi } = await import('../src/renderer/marks-agent-ui.js');
  const ui = createMarksAgentUi(api as unknown as AppApi, [parent, dom.window.document.getElementById('setup')!]);
  return { dom, parent, setup: dom.window.document.getElementById('setup')!, ui };
}

describe('Marks Agent UI', () => {
  it('shows a distinct not-installed state with an explicit install action', async () => {
    const api = {
      marksAgentStatus: vi.fn(async () => ({ ok: true, data: status() })),
      onMarksAgentLoginEvent: vi.fn(() => () => undefined)
    };
    const { parent, setup, ui } = await mount(api);
    await ui.refresh();
    expect(parent.querySelector('[data-state="missing"]')?.textContent).toBe('Not installed');
    expect(parent.querySelector<HTMLButtonElement>('[data-marks-agent-action="install"]')?.hidden).toBe(false);
    expect(setup.querySelector('[data-marks-agent-view="setup"]')).not.toBeNull();
  });

  it.each([['0.7.63-1', 'Up to date'], ['0.7.63-0', 'Update Marks Agent'], ['0.7.63-2', 'Up to date'], ['0.7.64-1', 'Up to date']])('compares Debian package revisions for installed %s', async (packageVersion, label) => {
    const api = {
      marksAgentStatus: vi.fn(async () => ({ ok: true, data: status({ installed: true, packageVersion, binaryVersion: '0.7.59' }) })),
      onMarksAgentLoginEvent: vi.fn(() => () => undefined)
    };
    const { parent, ui } = await mount(api);
    await ui.refresh();
    const install = parent.querySelector<HTMLButtonElement>('[data-marks-agent-action="install"]')!;
    expect(install.textContent).toBe(label);
    expect(install.disabled).toBe(label === 'Up to date');
  });

  it('offers an update only for an older package and reports service enablement', async () => {
    const api = {
      marksAgentStatus: vi.fn(async () => ({ ok: true, data: status({ installed: true, packageVersion: '0.7.58-1', binaryVersion: '0.7.58', serviceEnabled: true }) })),
      onMarksAgentLoginEvent: vi.fn(() => () => undefined)
    };
    const { parent, ui } = await mount(api);
    await ui.refresh();
    const update = parent.querySelector<HTMLButtonElement>('[data-marks-agent-action="install"]')!;
    expect(update.textContent).toBe('Update Marks Agent');
    expect(update.disabled).toBe(false);
    expect(parent.querySelector<HTMLButtonElement>('[data-marks-agent-action="disable"]')?.hidden).toBe(false);
    expect(parent.querySelector('.marks-agent-facts')?.textContent).toContain('Service enabled');
  });

  it('disables update when the installed package version is unknown', async () => {
    const api = {
      marksAgentStatus: vi.fn(async () => ({ ok: true, data: status({ installed: true, packageVersion: null, binaryVersion: '0.7.59' }) })),
      onMarksAgentLoginEvent: vi.fn(() => () => undefined)
    };
    const { parent, ui } = await mount(api);
    await ui.refresh();
    const install = parent.querySelector<HTMLButtonElement>('[data-marks-agent-action="install"]')!;
    expect(install.textContent).toBe('Package version cannot be compared');
    expect(install.disabled).toBe(true);
  });

  it('keeps approval and cancellation available while the login process waits', async () => {
    let publish: ((event: MarksAgentLoginEvent) => void) | undefined;
    const api = {
      marksAgentStatus: vi.fn(async () => ({ ok: true, data: status({ installed: true, binaryVersion: '0.7.59', packageVersion: '0.7.59-1' }) })),
      marksAgentLogin: vi.fn(() => new Promise<{ ok: true; data: boolean }>(() => undefined)),
      marksAgentOpenDeviceApproval: vi.fn(async () => ({ ok: true, data: true })),
      marksAgentCancelLogin: vi.fn(async () => ({ ok: true, data: true })),
      onMarksAgentLoginEvent: vi.fn((listener: (event: MarksAgentLoginEvent) => void) => { publish = listener; return () => undefined; })
    };
    const { parent, ui } = await mount(api);
    await ui.refresh();
    parent.querySelector<HTMLButtonElement>('[data-marks-agent-action="login"]')!.click();
    expect(api.marksAgentLogin).toHaveBeenCalledTimes(1);
    publish!({ type: 'device-code', userCode: 'ABCD-EFGH', expiresAt: Date.now() + 60_000 });
    const open = parent.querySelector<HTMLButtonElement>('[data-marks-agent-action="open"]')!;
    const cancel = parent.querySelector<HTMLButtonElement>('[data-marks-agent-action="cancel"]')!;
    expect(open.hidden).toBe(false);
    expect(open.disabled).toBe(false);
    expect(cancel.hidden).toBe(false);
    expect(cancel.disabled).toBe(false);
    open.click();
    await vi.waitFor(() => expect(api.marksAgentOpenDeviceApproval).toHaveBeenCalledTimes(1));
    cancel.click();
    await vi.waitFor(() => expect(api.marksAgentCancelLogin).toHaveBeenCalledTimes(1));
  });

  it('opens only the fixed Marks device approval path in the in-app browser', () => {
    expect(opensInCosBrowser('https://marks.ia.br/cliente/auth/device?user_code=ABCD-EFGH')).toBe(true);
    expect(opensInCosBrowser('https://marks.ia.br/cliente/auth/device?user_code=bad%2Fcode')).toBe(false);
    expect(opensInCosBrowser('https://marks.ia.br/anything?user_code=ABCD-EFGH')).toBe(false);
    expect(opensInCosBrowser('https://marks.ia.br/cliente/auth/device?user_code=ABCD-EFGH&next=https://evil.example')).toBe(false);
  });

  it('includes every new Marks Agent phrase in all twelve locale catalogs', async () => {
    const fs = await import('node:fs');
    const keys = [
      'Marks Agent', 'Optional host agent for this computer.', 'Install / repair Marks Agent', 'Link Marks account',
      'Open approval page', 'Cancel login', 'Sign out of Marks Agent', 'Binary version: {0}', 'Package version: {0}',
      'Service state: {0}', 'Marks account linked', 'No Marks account linked', 'Host ID: {0}', 'Inference plan: {0}',
      'Inference credential available', 'Inference credential unavailable', 'Last heartbeat: {0}',
      'Marks Agent is available on Linux x64 only.', 'Install Marks Agent to link this computer to your Marks account.',
      'The service is active. This does not confirm a recent heartbeat.',
      'The service is not active. Account registration and service status are separate.', 'Device code: {0} · expires {1}',
      'Marks account linked to host {0}.', 'Marks Agent login was cancelled.', 'Marks Agent login failed ({0}).',
      'The Marks Agent operation failed.', 'Administrator permission request was cancelled.', 'Marks Agent login did not complete.',
      'Could not open the Marks approval page.',
      'Available package version: {0}', 'Service enabled', 'Service disabled', 'Enable service', 'Disable service',
      'Update Marks Agent', 'Up to date', 'Package version cannot be compared',
      'Install Marks Agent {0} with administrator permission? The package creates service accounts and state/config directories and is not a dry run. Based on existing /etc/marks files, it may enable/disable/restart marks-agent, enable/disable/start/stop marks-agent-pulsar.socket, and enable/disable/restart marks-agent-issuer. If /etc/marks/agent/pulsar-user exists, it adds that configured user to the marks-pulsar group.',
      'Sign out of Marks Agent? This stops its service and removes the host account credentials.',
      'Optional: Marks Agent', 'Install and link the optional host agent for this computer.'
    ];
    for (const language of ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW']) {
      const catalog = JSON.parse(fs.readFileSync(new URL(`../src/renderer/locales/${language}.json`, import.meta.url), 'utf8'));
      for (const key of keys) expect(catalog[key], `${language}: ${key}`).toBeTruthy();
    }
  });
});
