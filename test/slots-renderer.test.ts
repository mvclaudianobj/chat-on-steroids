import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlotsSnapshot } from '../src/shared/slots.js';
import type { SlotRuntimeState } from '../src/renderer/slot-setup-wizard.js';

let dom: JSDOM;
let state: SlotsSnapshot;
let errors: string[];
let api: { slotsGet: ReturnType<typeof vi.fn>; slotsBrowserStatus: ReturnType<typeof vi.fn> };

const slot = (id: 1 | 2 | 3, enabled = id === 1) => ({
  slot: id, enabled, label: `Slot ${id}`, browser: 'cos' as const,
  tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 6
});
const snapshot = (): SlotsSnapshot => ({
  slots: { 1: slot(1), 2: slot(2, false), 3: slot(3, false) },
  connections: {
    1: { slot: 1, state: 'disconnected', browserId: null, seenAt: null },
    2: { slot: 2, state: 'disconnected', browserId: null, seenAt: null },
    3: { slot: 3, state: 'disconnected', browserId: null, seenAt: null }
  }
});

beforeEach(() => {
  vi.resetModules();
  dom = new JSDOM(`<!doctype html><html lang="en"><body>
    <button id="newChat">New chat</button>
    <label id="newChatSlotChoice" hidden><span>New chat browser slot</span><select id="newChatSlot"></select></label>
    <div id="setupSlotTabs" role="tablist">
      <button id="setupSlotTab1" data-setup-slot="1" role="tab">Slot 1</button>
      <button id="setupSlotTab2" data-setup-slot="2" role="tab">Slot 2</button>
      <button id="setupSlotTab3" data-setup-slot="3" role="tab">Slot 3</button>
    </div>
    <div id="setupSlotDetails" role="tabpanel"></div>
    <div id="setupWizardHome" hidden></div>
    <div id="slotsCards"></div><div id="slotDisconnectedNotice" hidden>
      <span id="slotDisconnectedText"></span><span id="slotDisconnectedBrowserStatus" role="status"></span><button data-slot-browser-open="" type="button" hidden>Open browser</button><button id="openSlotsSettings">Open Slots settings</button>
    </div><div class="sess is-sel" data-slot="1"></div>
  </body></html>`, { url: 'https://local.test/', pretendToBeVisual: true });
  // Minimal projection of the REAL Setup wizard's rail/steps; stage 3 must
  // reuse these shells, rather than adding a second independent form flow.
  const names = ['browser', 'folder', 'access', 'tunnel', 'key', 'connect', 'chatgpt', 'ready'];
  const rail = dom.window.document.createElement('nav');
  rail.className = 'setup-rail';
  for (const name of names) {
    const button = dom.window.document.createElement('button');
    button.dataset.railStep = name;
    button.textContent = name;
    rail.append(button);
  }
  const wizard = dom.window.document.createElement('ol');
  wizard.id = 'wizard'; wizard.className = 'wizard';
  for (const name of names) {
    const step = dom.window.document.createElement('li');
    step.className = 'step'; step.dataset.step = name;
    if (name === 'browser') step.classList.add('is-open');
    const heading = dom.window.document.createElement('h3'); heading.textContent = name;
    const body = dom.window.document.createElement('div'); body.className = 'step-body';
    const nav = dom.window.document.createElement('div'); nav.className = 'step-nav';
    const description = dom.window.document.createElement('p'); description.textContent = `${name} step instructions`;
    if (name === 'browser') {
      const browserBack = dom.window.document.createElement('button');
      browserBack.className = 'btn step-back browser-back'; browserBack.textContent = 'Back';
      nav.append(browserBack);
    }
    const back = dom.window.document.createElement('button'); back.className = 'btn step-back'; back.dataset.stepNav = 'back'; back.textContent = 'Back';
    const next = dom.window.document.createElement('button'); next.className = 'btn btn-solid step-next'; next.dataset.stepNav = 'next'; next.textContent = 'Next';
    body.append(description); nav.append(back, next); body.append(nav);
    step.append(heading, body); wizard.append(step);
  }
  const track = dom.window.document.createElement('div'); track.className = 'setup-track';
  track.append(rail);
  const home = dom.window.document.getElementById('setupWizardHome')!;
  home.append(track, wizard);
  for (const prop of ['window', 'document', 'Element', 'HTMLElement', 'Node'] as const) {
    vi.stubGlobal(prop, prop === 'window' ? dom.window : dom.window[prop]);
  }
  state = snapshot();
  errors = [];
  api = {
    slotsGet: vi.fn(async () => ({ ok: true as const, data: state })),
    slotsBrowserStatus: vi.fn(async () => ({ ok: true as const, data: {
      state: 'closed' as const, visible: false, signIn: 'unknown' as const, account: 'unverified' as const
    } }))
  };
});
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); dom.window.close(); });

describe('three-slot renderer controls', () => {
  it('keeps each slot wizard inside its collapsed accessible configuration accordion', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [
      { id: 'default', name: 'Principal', tunnelId: 'core-one', desktopTunnelId: 'desktop-one', pluginsTunnelId: 'plugins-one', hasApiKey: true },
      { id: 'profile-two', name: 'Second', tunnelId: 'core-two', desktopTunnelId: 'desktop-two', pluginsTunnelId: 'plugins-two', hasApiKey: true },
      { id: 'profile-three', name: 'Third', tunnelId: 'core-three', desktopTunnelId: 'desktop-three', pluginsTunnelId: 'plugins-three', hasApiKey: true }
    ], plugins: [] };
    state.slots[1] = { ...slot(1), setupProfileId: 'default' };
    state.slots[2] = { ...slot(2, true), setupProfileId: 'profile-two' };
    state.slots[3] = { ...slot(3, true), setupProfileId: 'profile-three' };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();

    for (const slotId of [1, 2, 3] as const) {
      if (slotId !== 1) document.querySelector<HTMLButtonElement>(`[data-setup-slot="${slotId}"]`)!.click();
      const accordion = document.querySelector<HTMLDetailsElement>('#setupSlotDetails [data-slot-accordion]')!;
      const head = accordion.querySelector<HTMLElement>(':scope > summary')!;
      expect(accordion.open).toBe(false);
      expect(head.getAttribute('aria-expanded')).toBe('false');
      expect(head.getAttribute('aria-controls')).toBe(accordion.querySelector(':scope > .slot-setup-accordion-content')?.id);
      expect(head.textContent).toContain(`Slot ${slotId}`);
      const wizard = slotId === 1 ? accordion.querySelector<HTMLElement>('#wizard')
        : accordion.querySelector<HTMLElement>(`[data-slot-wizard="${slotId}"] .wizard`);
      expect(wizard).not.toBeNull();
      expect(wizard!.closest('[data-slot-accordion]')).toBe(accordion);
      const next = wizard!.querySelector<HTMLButtonElement>('.step[data-step="browser"] .step-nav .step-next');
      expect(next).not.toBeNull();
      expect(next!.textContent).toContain('Next');
      const openBody = wizard!.querySelector<HTMLElement>('.step.is-open .step-body');
      expect(openBody?.children.length).toBeGreaterThan(1);
      if (slotId === 1) expect(openBody?.querySelector('.step-nav .step-back')).not.toBeNull();
      expect(openBody?.querySelector('.step-nav .step-next')).not.toBeNull();
      const wizardNavigation = wizard!.querySelector('.step[data-step="folder"] .step-nav');
      expect(wizardNavigation?.querySelector('.step-back')).not.toBeNull();
      expect(wizardNavigation?.querySelector('.step-next')).not.toBeNull();
      const content = accordion.querySelector<HTMLElement>(':scope > .slot-setup-accordion-content')!;
      const slotSaveLabel = slotId === 1 ? 'Save' : 'Save slot settings';
      const setupSaveLabel = slotId === 1 ? 'Apply plugin access' : 'Save Setup profile and plugins';
      expect([...content.querySelectorAll('button')].filter(button => button.textContent?.trim() === slotSaveLabel)).toHaveLength(1);
      expect([...content.querySelectorAll('button')].filter(button => button.textContent?.trim() === setupSaveLabel)).toHaveLength(1);
      if (slotId === 1) expect(wizard!.closest('.slot-scoped-wizard')).not.toBeNull();
      expect(next!.classList.contains('btn-solid')).toBe(true);
      head.click();
      expect(accordion.open).toBe(true);
      await vi.waitFor(() => expect(head.getAttribute('aria-expanded')).toBe('true'));
    }
    expect(errors).toHaveLength(0);
  });

  it('B: renders live runtime per slot without equating connected tunnels with verified account or plugin', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [
      { id: 'default', name: 'Legacy', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: true },
      { id: 'profile-two', name: 'Two', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: true },
      { id: 'profile-three', name: 'Three', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: true }
    ], plugins: [] };
    state.slots[2] = { ...slot(2, false), setupProfileId: 'profile-two' };
    state.slots[3] = { ...slot(3, true), setupProfileId: 'profile-three' };
    const tunnel = (status: SlotRuntimeState['tunnels']['core']['state']) => ({ state: status, lastChangeAt: 100, detail: '' });
    const runtime = (id: 2 | 3, profile: string): SlotRuntimeState => ({
      slot: id, setupProfileId: profile, connectionGeneration: 7, revision: 1,
      tunnels: { core: tunnel('connected'), plugins: tunnel('connected'), desktop: tunnel('connected') },
      account: { state: 'unverified', identity: null, bindingEpoch: null, verifiedAt: null, expiresAt: null },
      plugin: { state: 'unverified', identity: null, bindingEpoch: null, verifiedAt: null, expiresAt: null }, lastTest: null
    });
    const two = runtime(2, 'profile-two');
    two.tunnels.plugins.detail = 'OpenAI rejected this slot API key. Check that it belongs to the same organization/project as the tunnels and has permission to use tunnels.';
    const three = runtime(3, 'profile-three');
    const read = vi.fn(async (id: 1 | 2 | 3) => ({ ok: true as const, data: id === 2 ? two : three }));
    const view = initSlots(Object.assign(api, { slotsRuntimeState: read }) as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith(2));
    await vi.waitFor(() => expect(document.querySelector('[data-slot-runtime-tunnels]')?.textContent).toContain('Connected'));
    expect(document.querySelector('[data-slot-runtime-tunnels]')?.textContent)
      .toContain('OpenAI rejected this slot API key. Check that it belongs to the same organization/project as the tunnels and has permission to use tunnels.');
    const wizard = document.querySelector<HTMLElement>('[data-slot-wizard="2"]')!;
    const ready = () => wizard.querySelector<HTMLElement>('[data-slot-runtime-ready]')!;
    expect(ready().textContent).toContain('Account');
    expect(ready().textContent).toContain('Plugin');
    expect(ready().textContent).toContain('Last test');
    expect(wizard.dataset.slotRuntimeReady).toBe('false');
    expect(wizard.querySelector('[data-slot-runtime-action="test"][data-slot-runtime-slot="2"]')).toBeTruthy();
    expect(wizard.querySelector('[data-slot-wizard-check]')).toBeNull();
    expect(wizard.querySelector('[data-slot-runtime-action][data-slot-runtime-slot="1"]')).toBeNull();
    const activate = wizard.querySelector<HTMLButtonElement>('[data-slot-wizard-enable="2"]')!;
    const connect = wizard.querySelector<HTMLButtonElement>('[data-slot-runtime-action="connect"]')!;
    expect(activate.hidden).toBe(false);
    expect(connect.disabled).toBe(true);
    state.slots[2] = { ...state.slots[2], enabled: true };
    await view.refresh();
    expect(activate.hidden).toBe(true);
    expect(connect.disabled).toBe(true); // All three tunnels are already connected in this fixture.
    document.dispatchEvent(new dom.window.CustomEvent('slots:activate-connect-result', {
      detail: { slot: 2, ok: false, error: 'CEO declined activation' }
    }));
    expect(wizard.querySelector('[data-slot-runtime-result]')?.textContent).toContain('CEO declined activation');
    document.dispatchEvent(new dom.window.CustomEvent('slot-runtime:changed', { detail: {
      slot: 2, state: { ...two, revision: 2, lastTest: { at: 99, ok: true, detail: 'transport responsive', bindingEpoch: 7 } }
    } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('false');
    const thirdOnSecond = new dom.window.CustomEvent('slots:runtime-changed', { detail: { slot: 3, state: three } });
    document.dispatchEvent(thirdOnSecond);
    expect(wizard.dataset.slotRuntimeReady).toBe('false');
    const now = Date.now();
    const oldReceipt = { ...two, revision: 3,
      account: { state: 'verified' as const, identity: null, bindingEpoch: null, verifiedAt: 100, expiresAt: null },
      plugin: { state: 'verified' as const, identity: null, bindingEpoch: null, verifiedAt: 100, expiresAt: null },
      lastTest: { at: 100, ok: true, detail: 'success', bindingEpoch: null } };
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-changed', { detail: { slot: 2, state: oldReceipt } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('false');
    expect(ready().textContent).toContain('generation');
    const proof = { state: 'verified' as const, identity: 'opaque-native-account', bindingEpoch: 7,
      verifiedAt: now - 1000, expiresAt: now + 60000 };
    const good = { ...two, revision: 4, account: proof,
      plugin: { ...proof, identity: 'opaque-native-plugin' },
      lastTest: { at: now, ok: true, detail: 'success', bindingEpoch: 7, connectionGeneration: 7, accountIdentity: proof.identity, pluginIdentity: 'opaque-native-plugin' } };
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-changed', { detail: { slot: 2, state: good } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('true');
    expect(ready().textContent).toContain('Ready');
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-changed', { detail: {
      slot: 2, state: { ...good, revision: 5, lastTest: { at: now + 1, ok: false, detail: 'proof unavailable', bindingEpoch: 7 } }
    } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('false');
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-changed', { detail: { slot: 2, state: good } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('false'); // Older revision, same generation, cannot resurrect green.
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-result', { detail: {
      slot: 2, action: 'test', ok: false, error: 'Native proof unavailable'
    } }));
    expect(wizard.querySelector('[data-slot-runtime-result]')?.textContent).toContain('Native proof unavailable');
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-changed', { detail: { slot: 2, state: { ...good, revision: 6 } } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('false'); // Refused native test requires a new attestation.
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-result', { detail: {
      slot: 2, action: 'test', ok: false, error: 'Native test rejected'
    } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('false');
    const nextProof = { ...proof, bindingEpoch: 8, verifiedAt: now - 500, expiresAt: now + 30000 };
    const newer = { ...good, connectionGeneration: 8, revision: 7, account: nextProof,
      plugin: { ...nextProof, identity: 'opaque-native-plugin-new' },
      lastTest: { at: now, ok: true, detail: 'new native proof', bindingEpoch: 8, connectionGeneration: 8, accountIdentity: nextProof.identity, pluginIdentity: 'opaque-native-plugin-new' } };
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-changed', { detail: { slot: 2, state: newer } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('true');
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-changed', { detail: { slot: 2, state: good } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('true'); // Old generation cannot roll back current proof.
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-result', { detail: {
      slot: 2, action: 'connect', ok: true, state: good
    } }));
    expect(wizard.querySelector('[data-slot-runtime-result]')?.textContent).toContain('Outdated slot result ignored');
    expect(wizard.querySelector('[data-slot-runtime-result]')?.textContent).not.toContain('Completed');
    const expired = { ...newer, connectionGeneration: 9, revision: 8,
      account: { ...nextProof, bindingEpoch: 9, expiresAt: now - 1 },
      plugin: { ...nextProof, bindingEpoch: 9, expiresAt: now - 1 },
      lastTest: { ...newer.lastTest, bindingEpoch: 9 } };
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-changed', { detail: { slot: 2, state: expired } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('false');
    expect(ready().textContent).toContain('expired');
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-changed', { detail: { slot: 2, state: newer } }));
    expect(wizard.dataset.slotRuntimeReady).toBe('false'); // No resurrection after expiry/revocation.
    const partial = { ...expired, connectionGeneration: 10, revision: 9,
      tunnels: { core: tunnel('error'), plugins: tunnel('offline'), desktop: tunnel('connected') },
      lastTest: null };
    read.mockResolvedValueOnce({ ok: true, data: partial });
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-result', { detail: {
      slot: 2, action: 'connect', ok: false, error: 'Slot operation unavailable'
    } }));
    await vi.waitFor(() => expect(read).toHaveBeenLastCalledWith(2));
    await vi.waitFor(() => expect(wizard.querySelector('[data-slot-runtime-tunnels]')?.textContent).toContain('Error'));
    expect(connect.disabled).toBe(false); // A failed/partial Connect remains retryable.
    expect(wizard.querySelector('[data-slot-runtime-result]')?.textContent).toContain('Slot remains enabled');
    document.querySelector<HTMLButtonElement>('[data-setup-slot="3"]')!.click();
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith(3));
    expect(document.querySelector('[data-slot-wizard="3"]')).toBeTruthy();
    expect(document.querySelector('[data-slot-runtime-action][data-slot-runtime-slot="2"]')).toBeNull();
  });
  it('P1: visibly blocks remote plugin permissions in Slots 2/3 but preserves local and Slot 1 plugins', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = {
      profiles: [
        { id: 'default', name: 'Legacy', tunnelId: '', desktopTunnelId: '',
          pluginsTunnelId: '', hasApiKey: true },
        { id: 'owner-two', name: 'Two', tunnelId: '', desktopTunnelId: '',
          pluginsTunnelId: '', hasApiKey: true },
        { id: 'owner-three', name: 'Three', tunnelId: '', desktopTunnelId: '',
          pluginsTunnelId: '', hasApiKey: true }
      ],
      plugins: [
        { id: 'remote-plugin', name: 'Global Remote', enabled: true, remote: true,
          secretFields: [{ key: 'token', label: 'token', savedBySlot: { 2: true, 3: false } }] },
        { id: 'local-plugin', name: 'Independent Local', enabled: true, remote: false }
      ]
    };
    state.slots[1] = { ...slot(1), setupProfileId: 'default',
      allowedPlugins: ['remote-plugin'] };
    state.slots[2] = { ...slot(2, true), setupProfileId: 'owner-two',
      allowedPlugins: ['remote-plugin', 'local-plugin'] };
    state.slots[3] = { ...slot(3, true), setupProfileId: 'owner-three',
      allowedPlugins: ['remote-plugin'] };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    const remote = () => document.querySelector<HTMLInputElement>('[data-slot-plugin-id="remote-plugin"]')!;
    const local = () => document.querySelector<HTMLInputElement>('[data-slot-plugin-id="local-plugin"]')!;
    expect(remote().disabled).toBe(false);
    expect(remote().checked).toBe(true);
    for (const slotId of [2, 3] as const) {
      document.querySelector<HTMLButtonElement>(`[data-setup-slot="${slotId}"]`)!.click();
      expect(remote().disabled).toBe(true);
      expect(remote().checked).toBe(false);
      expect(local().disabled).toBe(false);
      const note = document.querySelector<HTMLElement>('[data-slot-remote-plugin-blocked]')!;
      expect(note.textContent).toContain('independent endpoint');
      expect(note.getAttribute('role')).toBe('status');
      expect(document.querySelector('[data-slot-plugin-secret-row]')).toBeNull();
      // Even a status push containing a legacy stale allowlist cannot enable it.
      remote().checked = true;
      await view.refresh();
      expect(remote().checked).toBe(false);
      expect(remote().disabled).toBe(true);
    }
    document.querySelector<HTMLButtonElement>('[data-setup-slot="1"]')!.click();
    expect(remote().disabled).toBe(false);
    expect(remote().checked).toBe(true);
  });
  it('F3: ignores stale vault replies and defers an inactive slot refresh until its tab is selected', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [
      { id: 'default', name: 'Legacy', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: true },
      { id: 'owner-two', name: 'Two', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: false },
      { id: 'owner-three', name: 'Three', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: false }
    ], plugins: [] };
    state.slots[1] = { ...slot(1), setupProfileId: 'default' };
    state.slots[2] = { ...slot(2), setupProfileId: 'owner-two' };
    state.slots[3] = { ...slot(3), setupProfileId: 'owner-three' };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="3"]')!.click();
    const calls = api.slotsGet.mock.calls.length;
    document.dispatchEvent(new dom.window.CustomEvent('slots:setup-key-result', { detail: {
      slot: 3, profileId: 'previous-owner', ok: false, saved: null, error: 'obsolete failure'
    } }));
    document.dispatchEvent(new dom.window.CustomEvent('slots:plugin-secret-result', { detail: {
      slot: 3, profileId: 'previous-owner', pluginId: 'obsolete', field: 'token',
      ok: true, saved: true, error: null
    } }));
    expect(errors).toHaveLength(0);
    document.dispatchEvent(new dom.window.CustomEvent('slots:setup-key-result', { detail: {
      slot: 2, profileId: 'owner-two', ok: true, saved: true, error: null
    } }));
    expect(api.slotsGet.mock.calls.length).toBe(calls);
    state.setup.profiles[1]!.hasApiKey = true;
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    await vi.waitFor(() => expect(api.slotsGet.mock.calls.length).toBe(calls + 1));
    await vi.waitFor(() => expect(document.querySelector('[data-slot-setup-key-status]')?.textContent)
      .toContain('Saved'));
    expect(errors).toHaveLength(0);
  });
  it('F3: reconciles per-slot vault tri-state without clearing password drafts or losing focus', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    const profileId = 'private-owner';
    const pluginId = '30bca817-62b2-4e3a-817a-620b3a515204';
    state.setup = { profiles: [
      { id: 'default', name: 'Slot 1', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: true },
      { id: profileId, name: 'Independent', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: false }
    ], plugins: [{ id: pluginId, name: 'Scoped plugin', enabled: true, secretFields: [
      { key: 'token', label: 'token', savedBySlot: { 2: false, 3: null } }
    ] }] };
    state.slots[1] = { ...slot(1), setupProfileId: 'default' };
    state.slots[2] = { ...slot(2, true), setupProfileId: profileId, allowedPlugins: [pluginId] };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    const panel = document.getElementById('setupSlotDetails')!;
    const key = panel.querySelector<HTMLInputElement>('[data-slot-setup-key-input]')!;
    const plugin = panel.querySelector<HTMLInputElement>('[data-slot-plugin-secret-input]')!;
    key.value = 'new unsubmitted key';
    plugin.value = 'other unsaved draft';
    plugin.focus();
    state.setup.profiles[1]!.hasApiKey = true;
    state.setup.plugins[0]!.secretFields![0]!.savedBySlot[2] = true;
    await view.refresh();
    expect(key.value).toBe('new unsubmitted key');
    expect(plugin.value).toBe('other unsaved draft');
    expect(document.activeElement).toBe(plugin);
    expect(panel.querySelector('[data-slot-setup-key-status]')?.textContent).toContain('Saved');
    expect(panel.querySelector('[data-slot-plugin-secret-status]')?.textContent).toContain('Saved');
    state.setup.profiles[1]!.hasApiKey = null;
    state.setup.plugins[0]!.secretFields![0]!.savedBySlot[2] = null;
    await view.refresh();
    expect(panel.querySelector('[data-slot-setup-key-status]')?.textContent).toContain('Unavailable');
    expect(panel.querySelector('[data-slot-plugin-secret-status]')?.textContent).toContain('Unavailable');
    expect(key.disabled).toBe(true);
    expect(plugin.disabled).toBe(true);
    expect(plugin.value).toBe('other unsaved draft');
    state.slots[2] = { ...state.slots[2], allowedPlugins: [] };
    await view.refresh();
    expect(panel.querySelector<HTMLElement>('[data-slot-plugin-secret-row]')?.hidden).toBe(true);
    state.slots[2] = { ...state.slots[2], allowedPlugins: [pluginId] };
    await view.refresh();
    expect(panel.querySelector<HTMLElement>('[data-slot-plugin-secret-row]')?.hidden).toBe(false);
    expect(plugin.value).toBe('other unsaved draft');
  });
  it('P1: reconciles tunnel edit locks in both enabled transitions without losing drafts, focus or open menus', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [
      { id: 'default', name: 'Slot 1', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: true },
      { id: 'owner-two', name: 'Independent', tunnelId: 'core-old', desktopTunnelId: 'desktop-old',
        pluginsTunnelId: 'plugins-old', hasApiKey: false }
    ], plugins: [] };
    state.slots[1] = { ...slot(1), setupProfileId: 'default' };
    state.slots[2] = { ...slot(2, false), setupProfileId: 'owner-two' };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    const panel = document.getElementById('setupSlotDetails')!;
    const core = panel.querySelector<HTMLInputElement>('[data-slot-tunnel-field="tunnelId"]')!;
    const warning = panel.querySelector<HTMLElement>('[data-slot-tunnel-edit-warning]')!;
    expect(core.disabled).toBe(false);
    expect(warning.hidden).toBe(true);
    expect(warning.textContent).toBe('');

    core.value = 'unsaved-core-draft';
    core.focus();
    const menu = document.createElement('details'); menu.open = true; panel.append(menu);
    state.slots[2] = { ...state.slots[2], enabled: true };
    await view.refresh();
    expect(core.disabled).toBe(true);
    expect(warning.hidden).toBe(false);
    expect(warning.textContent).toContain('Saving changed tunnel IDs will reconnect this slot');
    expect(core.value).toBe('unsaved-core-draft');
    expect(document.activeElement).toBe(warning);
    expect(menu.isConnected).toBe(true);
    expect(menu.open).toBe(true);

    state.slots[2] = { ...state.slots[2], enabled: false };
    await view.refresh();
    expect(core.disabled).toBe(false);
    expect(warning.hidden).toBe(true);
    expect(warning.textContent).toBe('');
    expect(core.value).toBe('unsaved-core-draft');
    expect(document.activeElement).toBe(core);
    expect(menu.isConnected).toBe(true);
    expect(menu.open).toBe(true);
  });
  it.each([true, false])('mounts Slot 2 tunnel fields %s when enabled state is known on first render', async enabled => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [
      { id: 'default', name: 'Slot 1', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: true },
      { id: 'owner-two', name: 'Independent', tunnelId: 'core-two', desktopTunnelId: 'desktop-two',
        pluginsTunnelId: 'plugins-two', hasApiKey: false }
    ], plugins: [] };
    state.slots[2] = { ...slot(2, enabled), setupProfileId: 'owner-two' };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();

    const panel = document.getElementById('setupSlotDetails')!;
    const fields = [...panel.querySelectorAll<HTMLInputElement>('[data-slot-tunnel-field]')];
    const warning = panel.querySelector<HTMLElement>('[data-slot-tunnel-edit-warning]')!;
    expect(fields).toHaveLength(3);
    expect(fields.every(input => input.disabled === enabled)).toBe(true);
    expect(warning.hidden).toBe(!enabled);
    expect(warning.textContent).toBe(enabled
      ? 'Saving changed tunnel IDs will reconnect this slot with the updated Setup profile.' : '');
  });
  it('shows native browser lifecycle and sign-in separately from tunnel state, with open actions in both wizard steps and chat notice', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [
      { id: 'default', name: 'Slot 1', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: true },
      { id: 'owner-two', name: 'Independent', tunnelId: 'core-two', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: false }
    ], plugins: [] };
    state.slots[2] = { ...slot(2, true), setupProfileId: 'owner-two' };
    state.connections[2] = { slot: 2, state: 'connected', browserId: 'browser-two', seenAt: Date.now() };
    api.slotsBrowserStatus.mockResolvedValue({ ok: true, data: {
      state: 'open', visible: false, signIn: 'signed-in', account: 'unverified'
    } });
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    const wizard = document.querySelector<HTMLElement>('[data-slot-wizard="2"]')!;
    await vi.waitFor(() => expect(wizard.querySelector('[data-slot-browser-status]')?.textContent)
      .toContain('Browser running in background'));
    expect(wizard.querySelector('[data-slot-browser-status]')?.textContent).toContain('account not verified');
    api.slotsBrowserStatus.mockResolvedValue({ ok: true, data: {
      state: 'open', visible: false, signIn: 'signed-in', account: 'verified'
    } });
    document.dispatchEvent(new dom.window.CustomEvent('slots:browser-changed', { detail: {
      slot: 2, state: { state: 'open', visible: false, signIn: 'signed-in', account: 'verified' }
    } }));
    expect(wizard.querySelector('[data-slot-browser-status]')?.textContent).toContain('account verified');
    const now = Date.now();
    document.dispatchEvent(new dom.window.CustomEvent('slots:runtime-changed', { detail: { slot: 2, state: {
      slot: 2, setupProfileId: 'owner-two', connectionGeneration: 3, revision: 1,
      tunnels: { core: { state: 'connected' }, plugins: { state: 'connected' }, desktop: { state: 'connected' } },
      account: { state: 'verified', identity: 'native-account', bindingEpoch: 2,
        verifiedAt: now - 100, expiresAt: now + 10000 },
      plugin: { state: 'unverified', identity: null, bindingEpoch: null, verifiedAt: null, expiresAt: null },
      lastTest: null
    } } }));
    await vi.waitFor(() => expect(document.querySelector('[data-slot-card="2"] .slot-connection-state')?.textContent)
      .toBe('Connected (account verified)'));
    expect(document.querySelector('[data-slot-connection-summary="2"]')?.textContent)
      .toBe('Connected (account verified)');
    const openButtons = wizard.querySelectorAll<HTMLButtonElement>('[data-slot-browser-open]');
    expect(openButtons).toHaveLength(2);
    expect([...openButtons].every(button => !button.hidden)).toBe(true);
    state.slots[2] = { ...state.slots[2], browser: 'chrome' };
    await view.refresh();
    expect([...openButtons].every(button => button.hidden)).toBe(true);
    state.slots[2] = { ...state.slots[2], browser: 'cos' };
    await view.refresh();
    expect([...openButtons].every(button => !button.hidden)).toBe(true);
    wizard.querySelector<HTMLButtonElement>('[data-rail-step="connect"]')!.click();
    expect(wizard.querySelector('[data-slot-browser-status]')).toBeTruthy();
    expect(wizard.querySelector('[data-slot-browser-open]')).toBeTruthy();
    state.connections[2] = { slot: 2, state: 'disconnected', browserId: null, seenAt: Date.now() };
    await view.refresh();
    const selected = document.querySelector<HTMLElement>('.sess.is-sel')!;
    selected.dataset.slot = '2';
    window.dispatchEvent(new dom.window.Event('jarvis:selection'));
    expect(document.getElementById('slotDisconnectedNotice')!.hidden).toBe(false);
    expect(document.querySelector<HTMLButtonElement>('#slotDisconnectedNotice [data-slot-browser-open]')?.dataset.slotBrowserOpen).toBe('2');
    await vi.waitFor(() => expect(document.getElementById('slotDisconnectedBrowserStatus')?.textContent).toContain('Browser running in background'));
    document.dispatchEvent(new dom.window.CustomEvent('slots:browser-changed', { detail: {
      slot: 2, state: { state: 'open', visible: true, signIn: 'signed-out', account: 'unverified' }
    } }));
    expect(wizard.querySelector('[data-slot-browser-status]')?.textContent).toContain('ChatGPT not signed in');
    expect(document.querySelector('[data-slot-browser-status]')).toBeTruthy();
  });
  it('reconciles a confirmed Slot 2 save without discarding a second draft, focus or open menu', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [], plugins: [] };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    const panel = document.getElementById('setupSlotDetails')!;
    const label = panel.querySelector<HTMLInputElement>('[data-slot-field="label"]')!;
    const profile = panel.querySelector<HTMLInputElement>('[data-slot-field="profileId"]')!;
    label.value = 'Persisted label'; // A was submitted; B is edited while its save is pending.
    profile.value = 'New unsaved browser partition';
    profile.focus();
    const menu = document.createElement('details'); menu.open = true; panel.append(menu);
    state.slots[2] = { ...state.slots[2], label: 'Persisted label', enabled: true };
    state.connections[2] = { slot: 2, state: 'connected', browserId: null, seenAt: Date.now() };
    document.dispatchEvent(new dom.window.CustomEvent('slots:update-result', {
      detail: { ok: true, error: null }
    }));
    await vi.waitFor(() => expect(panel.querySelector('.slot-connection-state')?.textContent).toContain('Connected'));
    expect(label.isConnected).toBe(true);
    expect(label.value).toBe('Persisted label');
    expect(profile.isConnected).toBe(true);
    expect(profile.value).toBe('New unsaved browser partition');
    expect(document.activeElement).toBe(profile);
    expect(menu.isConnected).toBe(true);
    expect(menu.open).toBe(true);
    state.slots[2] = { ...state.slots[2], browser: 'chrome' };
    await view.refresh(false);
    expect(profile.value).toBe('New unsaved browser partition');
    expect(panel.querySelector<HTMLSelectElement>('[data-slot-field="browser"]')?.value).toBe('chrome');
  });

  it('offers only unowned legacy profiles beside Create and refreshes the selected Slot 2 after an adopted result', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [
      { id: 'default', name: 'Original Slot 1', tunnelId: 'tunnel_' + '1'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' , hasApiKey: false },
      { id: 'admin-profile', name: 'admin', tunnelId: 'tunnel_' + '2'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' , hasApiKey: false },
      { id: 'mvclaudiano-profile', name: 'mvclaudiano', tunnelId: 'tunnel_' + '3'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' , hasApiKey: false },
      { id: 'third-profile', name: 'Slot 3 Owner', tunnelId: 'tunnel_' + '4'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' , hasApiKey: false }
    ], plugins: [] };
    state.slots[1] = { ...slot(1), setupProfileId: 'default' };
    state.slots[3] = { ...slot(3, false), setupProfileId: 'third-profile' };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    const panel = document.getElementById('setupSlotDetails')!;
    expect(panel.querySelector('.slot-setup-create-first')).not.toBeNull();
    expect(panel.querySelector('[data-slot-setup-create="2"]')).toBeTruthy();
    expect(panel.querySelector('[data-slot-setup-adopt="2"]')).toBeTruthy();
    const unowned = panel.querySelector<HTMLSelectElement>('[data-slot-setup-orphan]')!;
    expect([...unowned.options].map(option => option.value)).toEqual(['admin-profile', 'mvclaudiano-profile']);
    expect(unowned.textContent).toContain('admin');
    expect(unowned.textContent).not.toContain('tunnel_' + '2'.repeat(32));
    const nameDraft = panel.querySelector<HTMLInputElement>('[data-slot-setup-name]')!;
    nameDraft.focus();
    state.slots[2] = { ...slot(2, false), setupProfileId: 'admin-profile' };
    document.dispatchEvent(new dom.window.CustomEvent('slots:profile-result', { detail: {
      slot: 2, action: 'adopt', ok: true, profileId: 'admin-profile', error: null
    } }));
    await vi.waitFor(() => expect(panel.querySelector('[data-slot-setup-create]')).toBeNull());
    expect(panel.querySelector('[data-slot-setup-adopt]')).toBeNull();
    expect((panel.querySelector('[data-slot-profile-name-edit]') as HTMLInputElement).value).toBe('admin');
    expect(errors.at(-1)).toContain('Existing Setup profile assigned to this slot.');
    document.querySelector<HTMLButtonElement>('[data-setup-slot="3"]')!.click();
    const thirdDraft = document.querySelector<HTMLInputElement>('[data-slot-profile-name-edit]')!;
    thirdDraft.value = 'Third profile unsaved edit';
    thirdDraft.focus();
    document.dispatchEvent(new dom.window.CustomEvent('slots:profile-result', { detail: {
      slot: 2, action: 'adopt', ok: true, profileId: 'admin-profile', error: null
    } }));
    await vi.waitFor(() => expect(api.slotsGet).toHaveBeenCalledTimes(3));
    expect(thirdDraft.isConnected).toBe(true);
    expect(thirdDraft.value).toBe('Third profile unsaved edit');
    expect(document.querySelector<HTMLButtonElement>('[data-setup-slot="3"]')?.getAttribute('aria-selected')).toBe('true');
  });

  it('shows a repair warning rather than a misleading Create button for a still-invalid legacy binding', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [
      { id: 'default', name: 'Legacy', tunnelId: '', desktopTunnelId: '', pluginsTunnelId: '' , hasApiKey: false }
    ], plugins: [] };
    state.slots[1] = { ...slot(1), setupProfileId: 'default' };
    state.slots[2] = { ...slot(2, false), setupProfileId: 'default' };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    expect(document.querySelector('#setupSlotDetails [role="alert"]')?.textContent)
      .toContain('invalid Setup profile binding');
    expect(document.querySelector('[data-slot-setup-create]')).toBeNull();
  });
  it('reuses the Setup wizard shells in Slot 2/3 with isolated browser, tunnels and plugin stages', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [
      { id: 'default', name: 'Original', tunnelId: 'tunnel_1', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: true },
      { id: 'slot-2-profile', name: 'Independent Two', tunnelId: 'tunnel_2', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: false },
      { id: 'slot-3-profile', name: 'Independent Three', tunnelId: 'tunnel_3', desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: false }
    ], plugins: [{ id: 'p2', name: 'Slot Plugin', enabled: true }] };
    state.slots[2] = { ...slot(2, true), setupProfileId: 'slot-2-profile', allowedPlugins: ['p2'] };
    state.slots[3] = { ...slot(3, true), setupProfileId: 'slot-3-profile', allowedPlugins: [] };
    state.connections[1].state = 'connected';
    const sourceWizard = document.getElementById('wizard')!;
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    const scoped = document.querySelector<HTMLElement>('[data-slot-wizard="2"]')!;
    expect(scoped).toBeTruthy();
    expect(document.getElementById('wizard')).toBe(sourceWizard);
    expect(scoped.querySelectorAll('.wizard > .step[data-step]')).toHaveLength(8);
    expect(scoped.querySelector('[data-slot-card="2"]')).toBeNull();
    const accordionContent = scoped.closest('[data-slot-accordion]')?.querySelector(':scope > .slot-setup-accordion-content');
    expect(accordionContent?.querySelector('[data-slot-card="2"]')).toBeTruthy();
    expect(accordionContent?.querySelector('[data-slot-profile-name-edit]')).toBeTruthy();
    expect(accordionContent?.querySelector('[data-slot-plugin-id="p2"]')).toBeTruthy();
    expect(accordionContent?.textContent).toContain('API key in secure vault · Not connected');
    expect(accordionContent?.querySelector<HTMLInputElement>('[data-slot-setup-key-input]')?.type).toBe('password');
    expect(accordionContent?.querySelector<HTMLInputElement>('[data-slot-setup-key-input]')?.value).toBe('');
    expect(accordionContent?.querySelector('[data-slot-setup-key-save]')).not.toBeNull();
    expect(scoped.querySelector('[data-slot-profile-name-edit]')).toBeNull();
    scoped.querySelector<HTMLButtonElement>('[data-rail-step="connect"]')!.click();
    expect(scoped.querySelector<HTMLElement>('.step[data-step="connect"]')!.hidden).toBe(false);
    expect(scoped.querySelector<HTMLElement>('.step[data-step="browser"]')!.hidden).toBe(true);
    expect(scoped.querySelector('[data-slot-runtime-action="test"][data-slot-runtime-slot="2"]')).toBeTruthy();
    const current = scoped.querySelector<HTMLElement>('.step[data-step="connect"]')!;
    expect(current.querySelector<HTMLElement>('[data-slot-runtime-tunnels]')?.textContent).toContain('Unavailable');
    expect(scoped.querySelector<HTMLElement>('[data-slot-runtime-ready]')?.textContent).toContain('Not verified');
    document.querySelector<HTMLButtonElement>('[data-setup-slot="3"]')!.click();
    const third = document.querySelector<HTMLElement>('[data-slot-wizard="3"]')!;
    expect(third.querySelector('[data-slot-card="3"]')).toBeNull();
    const thirdContent = third.closest('[data-slot-accordion]')?.querySelector(':scope > .slot-setup-accordion-content');
    expect(thirdContent?.querySelector('[data-slot-card="3"]')).toBeTruthy();
    expect(third.querySelectorAll('.wizard > .step[data-step]')).toHaveLength(8);
    expect((thirdContent?.querySelector('[data-slot-profile-name-edit]') as HTMLInputElement).value).toBe('Independent Three');
    expect(thirdContent?.querySelector('[data-slot-setup-key-save]')).not.toBeNull();
    expect(thirdContent?.querySelector<HTMLInputElement>('[data-slot-setup-key-input]')?.type).toBe('password');
    expect(third.querySelector('[data-slot-runtime-action="test"][data-slot-runtime-slot="3"]')).toBeTruthy();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="1"]')!.click();
    expect(document.querySelector('[data-slot-wizard]')).toBeNull();
    expect(document.getElementById('wizard')).toBe(sourceWizard);
  });
  it('keeps Slot 1 wizard exclusive to its Setup tab and selects only one secondary slot at a time', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    const selections: number[] = [];
    const view = initSlots(api as never, { toast: text => errors.push(text),
      selectedSetupSlot: slot => selections.push(slot) });
    await view.refresh();
    expect(selections.at(-1)).toBe(1);
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    expect(selections.at(-1)).toBe(2);
    expect(document.querySelectorAll('[data-slot-card]')).toHaveLength(1);
    document.querySelector<HTMLButtonElement>('[data-setup-slot="3"]')!.click();
    expect(selections.at(-1)).toBe(3);
    expect(document.querySelectorAll('[data-slot-card]')).toHaveLength(1);
    document.querySelector<HTMLButtonElement>('[data-setup-slot="1"]')!.click();
    expect(selections.at(-1)).toBe(1);
  });
  it('uses separate Setup tabs and shows only tunnel IDs and vault key presence, never credentials', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    const secondary = 'existing-setup-profile';
    state.setup = {
      profiles: [
        { id: 'default', name: 'Default', tunnelId: 'tunnel_core_a', desktopTunnelId: 'tunnel_desktop_a',
          pluginsTunnelId: 'tunnel_plugins_a', hasApiKey: true },
        { id: secondary, name: 'Existing Work Setup', tunnelId: 'tunnel_core_b', desktopTunnelId: 'tunnel_desktop_b',
          pluginsTunnelId: 'tunnel_plugins_b', hasApiKey: false }
      ],
      plugins: [{ id: 'plugin-a', name: 'Calendar', enabled: true },
        { id: 'plugin-b', name: 'Disabled Plugin', enabled: false }]
    };
    state.slots[1] = { ...slot(1), setupProfileId: 'default' };
    state.slots[2] = { ...slot(2, true), setupProfileId: secondary,
      allowedPlugins: ['plugin-a'], pluginPolicyEpoch: 1 };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    expect(document.querySelector<HTMLSelectElement>('[data-slot-setup-profile]')!.disabled).toBe(true);
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    const panel = document.getElementById('setupSlotDetails')!;
    const chosen = panel.querySelector<HTMLSelectElement>('[data-slot-setup-profile]')!;
    expect(chosen.value).toBe(secondary);
    expect(chosen.disabled).toBe(false);
    expect([...chosen.options].map(option => option.value)).toEqual([secondary]);
    expect(chosen.closest('label')?.hidden).toBe(true);
    expect(panel.textContent).toContain('tunnel_core_b');
    expect(panel.textContent).toContain('tunnel_desktop_b');
    expect(panel.textContent).toContain('tunnel_plugins_b');
    expect(panel.textContent).toContain('API key in secure vault · Not connected');
    expect(panel.querySelector('[data-slot-setup-create]')).toBeNull();
    expect((panel.querySelector('[data-slot-profile-name-edit]') as HTMLInputElement).value).toBe('Existing Work Setup');
    expect(panel.querySelector<HTMLButtonElement>('[data-slot-setup-tunnels-save]')!.disabled).toBe(false);
    expect(panel.querySelector<HTMLInputElement>('[data-slot-tunnel-field="tunnelId"]')!.disabled).toBe(true);
    expect(panel.querySelector<HTMLElement>('[data-slot-tunnel-edit-warning]')?.hidden).toBe(false);
    expect(panel.textContent).not.toContain('super-secret');
    const enabled = panel.querySelectorAll<HTMLInputElement>('[data-slot-plugin-id]');
    expect(enabled).toHaveLength(1);
    expect(enabled[0]!.checked).toBe(true);
    chosen.value = 'default';
    expect(chosen.value).toBe(''); // There is no other-profile option in this slot.
    chosen.value = secondary;
    chosen.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    expect(panel.querySelector('.slot-setup-warning')!.textContent).toBe('');
    expect(panel.querySelector('[data-slot-setup-save]')).not.toBeNull();
    const tab = document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!;
    tab.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.querySelector<HTMLButtonElement>('[data-setup-slot="3"]')!.getAttribute('aria-selected')).toBe('true');
  });
  it('shows only Slot N while preserving the complete 60-character label in tooltip and accessible name', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    const longLabel = 'Development and staging profile with a deliberately long name'.slice(0, 60);
    state.slots[2] = { ...slot(2, true), label: longLabel };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    const picker = document.getElementById('newChatSlot') as HTMLSelectElement;
    expect(document.querySelector('#newChatSlotChoice span')?.textContent).toBe('Change slot');
    expect([...picker.options].map(option => option.textContent)).toEqual(['Slot 1', 'Slot 2']);
    expect(picker.options[1]!.title).toBe(`Slot 2: ${longLabel}`);
    expect(picker.title).toBe('Slot 1: Slot 1');
    picker.value = '2';
    picker.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    expect(picker.title).toBe(`Slot 2: ${longLabel}`);
    expect(picker.getAttribute('aria-label')).toBe(`New chat browser slot · Slot 2: ${longLabel}`);
    view.syncConfigured(state.slots);
    expect(picker.value).toBe('2');
    expect(picker.options[1]!.textContent).toBe('Slot 2');
    expect(picker.title).toContain(longLabel);
    document.getElementById('newChat')!.click();
    expect(picker.value).toBe('2');
    document.dispatchEvent(new dom.window.CustomEvent('slots:new-chat-result', {
      detail: { ok: false, slot: 1, error: 'Cancelled' }
    }));
    expect(picker.value).toBe('1');
    expect(picker.title).toBe('Slot 1: Slot 1');
    expect(errors).toContain('Cancelled');
  });

  it('resets a consumed one-shot slot while preserving a newer picker choice', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.slots[2] = slot(2, true);
    state.slots[3] = slot(3, true);
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    const picker = document.getElementById('newChatSlot') as HTMLSelectElement;
    picker.value = '2';
    document.dispatchEvent(new dom.window.CustomEvent('slots:new-chat-result', {
      detail: { ok: true, slot: 2 }
    }));
    expect(picker.value).toBe('2');

    document.dispatchEvent(new dom.window.CustomEvent('slots:new-chat-consumed', {
      detail: { slot: 2 }
    }));
    expect(picker.value).toBe('1');

    picker.value = '3';
    document.dispatchEvent(new dom.window.CustomEvent('slots:new-chat-consumed', {
      detail: { slot: 2 }
    }));
    expect(picker.value).toBe('3');
  });

  it('renders one Setup slot card at a time while keeping one-slot new-chat UI unchanged', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.setup = { profiles: [{ id: 'default', name: 'Default', tunnelId: '',
      desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: null }], plugins: [] };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    expect(document.querySelectorAll('[data-slot-card]')).toHaveLength(1);
    expect(document.getElementById('newChatSlotChoice')!.hidden).toBe(true);
    expect(document.querySelectorAll('#newChatSlot option')).toHaveLength(1);
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    const card = document.querySelector<HTMLElement>('[data-slot-card="2"]')!;
    expect(card.querySelector<HTMLInputElement>('[data-slot-field="enabled"]')!.checked).toBe(false);
    expect(card.querySelectorAll('[data-slot-field]')).toHaveLength(8);
    expect(card.querySelector('[role="status"]')?.textContent).toContain('Connection not verified');
    expect(api.slotsGet).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(0);
    expect(card.textContent).toContain('Create a Setup profile and select it in Setup → Slot 2 before enabling.');
    const panel = document.getElementById('setupSlotDetails')!;
    expect(panel.querySelector('[data-slot-setup-name]')).not.toBeNull();
    expect(panel.querySelector('[data-slot-setup-create]')).not.toBeNull();
    expect(panel.querySelector('.slot-setup-create-first')).not.toBeNull();
    expect(panel.querySelector('[data-slot-profile-name-edit]')).toBeNull();
    expect(panel.querySelector('[data-slot-setup-profile]')).toBeNull();
    expect(panel.textContent).not.toContain('Choose an existing Setup profile.');
    state.setup.profiles.push({ id: 'second-setup', name: 'New office', tunnelId: '',
      desktopTunnelId: '', pluginsTunnelId: '', hasApiKey: null,
      tunnelFingerprints: { tunnelId: 'aabbccddeeff0011', desktopTunnelId: '', pluginsTunnelId: '' } });
    document.dispatchEvent(new dom.window.CustomEvent('slots:profile-result', {
      detail: { ok: true, action: 'create', slot: 2, profileId: 'second-setup' }
    }));
    state.slots[2] = { ...state.slots[2], setupProfileId: 'second-setup' };
    await view.refresh();
    await vi.waitFor(() => expect(panel.querySelector<HTMLSelectElement>('[data-slot-setup-profile]')?.value)
      .toBe('second-setup'));
    document.dispatchEvent(new dom.window.CustomEvent('slots:profile-result', {
      detail: { ok: true, action: 'edit', slot: 2, profileId: 'second-setup' }
    }));
    await vi.waitFor(() => expect(panel.querySelector<HTMLSelectElement>('[data-slot-setup-profile]')?.value)
      .toBe('second-setup'));
    expect(panel.querySelector('[data-slot-setup-tunnels-save]')).not.toBeNull();
    expect(panel.querySelector('[data-slot-setup-create]')).toBeNull();
    expect(panel.textContent).toContain('SHA-256 aabbccddeeff0011');
  });

  it('does not mutate slots on synthetic clicks, only reflects a confirmed main result', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.querySelector<HTMLButtonElement>('[data-setup-slot="2"]')!.click();
    const card = document.querySelector<HTMLElement>('[data-slot-card="2"]')!;
    card.querySelector<HTMLInputElement>('[data-slot-field="enabled"]')!.checked = true;
    card.querySelector<HTMLButtonElement>('[data-slot-save]')!.click();
    // The renderer cannot call the main mutation; only the isolated preload
    // witnesses the real isTrusted click (synthetic jsdom clicks are untrusted).
    expect(api).toHaveProperty('slotsGet');
    expect(api.slotsGet).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new dom.window.CustomEvent('slots:update-result', {
      detail: { ok: false, error: 'Cancelled' }
    }));
    expect(errors).toContain('Cancelled');
    state.slots[2] = slot(2, true);
    document.dispatchEvent(new dom.window.CustomEvent('slots:update-result', {
      detail: { ok: true, error: null }
    }));
    await vi.waitFor(() => expect(document.querySelectorAll('#newChatSlot option')).toHaveLength(2));
    expect(document.getElementById('newChatSlotChoice')!.hidden).toBe(false);
  });

  it('shows observed disconnection for a selected secondary slot without guessing the account', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    state.slots[2] = slot(2, true);
    state.connections[2] = { slot: 2, state: 'disconnected', browserId: null, seenAt: null };
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    const selected = document.querySelector<HTMLElement>('.sess.is-sel')!;
    selected.dataset.slot = '2';
    window.dispatchEvent(new dom.window.Event('jarvis:selection'));
    expect(document.getElementById('slotDisconnectedNotice')!.hidden).toBe(false);
    expect(document.getElementById('slotDisconnectedText')!.textContent).toContain('Slot 2');
    state.connections[2] = { slot: 2, state: 'connected', browserId: 'abcdefghijklmnop', seenAt: Date.now() };
    await view.refresh();
    expect(document.getElementById('slotDisconnectedNotice')!.hidden).toBe(true);
  });

  it('reports a rejected move and does not claim the selected chat moved', async () => {
    const { initSlots } = await import('../src/renderer/slots.js');
    const view = initSlots(api as never, { toast: text => errors.push(text) });
    await view.refresh();
    document.dispatchEvent(new dom.window.CustomEvent('slots:move-result', {
      detail: { ok: false, error: 'Destination slot is disabled' }
    }));
    expect(errors).toContain('Destination slot is disabled');
    expect(document.querySelector<HTMLElement>('.sess.is-sel')!.dataset.slot).toBe('1');
    document.dispatchEvent(new dom.window.CustomEvent('slots:new-chat-result', {
      detail: { ok: false, slot: 1, error: 'Cancelled' }
    }));
    expect((document.getElementById('newChatSlot') as HTMLSelectElement).value).toBe('1');
  });
});
