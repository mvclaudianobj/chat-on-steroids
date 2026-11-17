import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const harness = vi.hoisted(() => ({ invoke: vi.fn(async (..._args: unknown[]) => ({ ok: true, data: { slot: 2 } })), exposed: vi.fn() }));
vi.mock('electron', () => ({
  ipcRenderer: { invoke: harness.invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
  contextBridge: { exposeInMainWorld: harness.exposed },
  webUtils: { getPathForFile: vi.fn() }
}));

const originals = { document: globalThis.document, Element: globalThis.Element,
  window: globalThis.window, CustomEvent: globalThis.CustomEvent };
afterEach(() => {
  Object.assign(globalThis, originals);
  harness.invoke.mockClear(); harness.exposed.mockClear();
  vi.restoreAllMocks();
});

it('admits the slot browser open request only from a trusted visible wizard or disconnected-notice button', async () => {
  const dom = new JSDOM('<!doctype html><div id="setupSlotDetails"><section data-slot-wizard="2"><button data-slot-browser-open="2">Open Slot 2 browser</button></section></div><div id="slotDisconnectedNotice"><button data-slot-browser-open="3">Open Slot 3 browser</button></div>');
  Object.assign(globalThis, { document: dom.window.document, Element: dom.window.Element, window: dom.window });
  const clicks: EventListener[] = [];
  const add = dom.window.document.addEventListener.bind(dom.window.document);
  vi.spyOn(dom.window.document, 'addEventListener').mockImplementation((name, listener, options) => {
    if (name === 'click' && options === true) clicks.push(listener as EventListener);
    add(name, listener, options);
  });
  vi.resetModules();
  await import('../src/preload/index.js');
  const witness = clicks.find(fn => String(fn).includes('data-slot-browser-open'))!;
  const button = dom.window.document.querySelector<HTMLButtonElement>('#setupSlotDetails [data-slot-browser-open]')!;
  const results: unknown[] = [];
  dom.window.document.addEventListener('slots:browser-open-result', event => results.push((event as CustomEvent).detail));
  witness({ isTrusted: false, target: button, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() } as never);
  expect(harness.invoke).not.toHaveBeenCalled();
  witness({ isTrusted: true, target: button, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() } as never);
  await vi.waitFor(() => expect(results).toEqual([{ slot: 2, ok: true, error: null }]));
  expect(harness.invoke).toHaveBeenCalledExactlyOnceWith('slots:browserOpen', { slot: 2 });
  expect(button.disabled).toBe(false);
  const noticeButton = dom.window.document.querySelector<HTMLButtonElement>('#slotDisconnectedNotice [data-slot-browser-open]')!;
  witness({ isTrusted: true, target: noticeButton, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() } as never);
  await vi.waitFor(() => expect(harness.invoke).toHaveBeenLastCalledWith('slots:browserOpen', { slot: 3 }));
  dom.window.close();
});

it('keeps slot mutations out of AppApi, requires exact real-click witnesses, and leaves legacy listeners independent', async () => {
  const dom = new JSDOM(`<!doctype html><div id="setupSlotDetails">
    <section data-slot-wizard="2" data-setup-profile-id="setup-two" data-slot-profile-id="slot-two"><section data-slot-card="2"><input data-slot-field="label" value="Development">
      <select data-slot-field="browser"><option value="cos" selected>Integrated</option></select>
      <input data-slot-field="profileId" value="partition-edited">
      <input data-slot-field="tabsToKeepOpen" value="8">
      <input data-slot-field="closeIdleTabsMinutes" value="30">
      <input data-slot-field="historyReadBudgetPerMinute" value="6">
      <input data-slot-field="enabled" type="checkbox" checked>
      <button data-slot-save="2">Save</button>
    </section><button data-slot-wizard-enable="2">Enable this slot and connect</button></section>
    <section id="setupSlotControls">
    <select data-slot-setup-profile><option value="existing-setup" selected>Existing</option></select>
    <input type="checkbox" data-slot-plugin-id="calendar-id" checked>
    <input type="checkbox" data-slot-plugin-id="mail-id">
    <button data-slot-setup-save="2">Save Setup</button>
    <input data-slot-setup-name="2" value="Secondary Office" required>
    <button data-slot-setup-create="2">Create inactive Setup</button>
    <select data-slot-setup-orphan><option value="orphan-admin" selected>admin</option></select>
    <button data-slot-setup-adopt="2">Use existing profile</button>
    <input data-slot-tunnel-field="tunnelId" value="tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">
    <input data-slot-tunnel-field="desktopTunnelId" value="">
    <input data-slot-tunnel-field="pluginsTunnelId" value="">
    <button data-slot-setup-tunnels-save="2">Save tunnels</button>
    <button data-slot-runtime-action="connect" data-slot-runtime-slot="2">Connect slot</button>
    <section data-slot-wizard="2"><button data-slot-wizard-check="2">Check slot</button></section>
  </section></div><button class="row-menu-item" data-slot-move-session="session-id-123" data-slot-target="2">Move</button>
  <select id="newChatSlot"><option value="2" selected>Slot 2</option></select>
  <button id="newChat">New chat</button>`);
  Object.assign(globalThis, { document: dom.window.document, Element: dom.window.Element, window: dom.window });
  const clicks: EventListener[] = [], changes: EventListener[] = [];
  const add = dom.window.document.addEventListener.bind(dom.window.document);
  vi.spyOn(dom.window.document, 'addEventListener').mockImplementation((name, listener, options) => {
    if (name === 'click' && options === true) clicks.push(listener as EventListener);
    if (name === 'change' && options === true) changes.push(listener as EventListener);
    add(name, listener, options);
  });
  vi.resetModules();
  await import('../src/preload/index.js');
  const api = harness.exposed.mock.calls.at(-1)![1] as Record<string, unknown>;
  expect(typeof api.slotsGet).toBe('function');
  expect(typeof api.slotsRuntimeState).toBe('function');
  expect(typeof api.slotsBrowserStatus).toBe('function');
  const runtimeRead = api.slotsRuntimeState as (slot: number) => Promise<unknown>;
  harness.invoke.mockResolvedValueOnce({ ok: true, data: {
    slot: 2, setupProfileId: 'existing-setup', tunnels: {
      core: { state: 'connected', detail: '', lastChangeAt: 123 },
      plugins: { state: 'off', detail: '', lastChangeAt: null },
      desktop: { state: 'off', detail: '', lastChangeAt: null }
    }, account: { state: 'unverified', verifiedAt: null },
    plugin: { state: 'unverified', verifiedAt: null }, lastTest: null
  } } as never);
  expect(await runtimeRead(2)).toMatchObject({ ok: true, data: { slot: 2, setupProfileId: 'existing-setup' } });
  expect(harness.invoke).toHaveBeenCalledWith('slots:runtimeState', { slot: 2 });
  harness.invoke.mockResolvedValueOnce({ ok: true, data: { state: 'open', visible: true, signIn: 'signed-out', account: 'unverified' } } as never);
  await (api.slotsBrowserStatus as (slot: 2) => Promise<unknown>)(2);
  expect(harness.invoke).toHaveBeenLastCalledWith('slots:browserStatus', { slot: 2 });
  harness.invoke.mockClear();
  expect(await runtimeRead(4)).toEqual({ ok: false, error: 'Invalid browser slot' });
  expect(harness.invoke).not.toHaveBeenCalled();
  const onRuntime = vi.mocked((await import('electron')).ipcRenderer.on).mock.calls.find(
    ([channel]) => channel === 'slots:runtime-changed')?.[1];
  expect(typeof onRuntime).toBe('function');
  const runtimeChanges: unknown[] = [];
  dom.window.document.addEventListener('slots:runtime-changed', event => {
    runtimeChanges.push((event as CustomEvent).detail);
  });
  onRuntime!({} as never, { slot: 2, state: { slot: 2, setupProfileId: 'existing-setup' } });
  expect(runtimeChanges).toEqual([{ slot: 2, state: { slot: 2, setupProfileId: 'existing-setup' } }]);
  const onBrowser = vi.mocked((await import('electron')).ipcRenderer.on).mock.calls.find(
    ([channel]) => channel === 'slots:browser-changed')?.[1];
  expect(typeof onBrowser).toBe('function');
  const browserChanges: unknown[] = [];
  dom.window.document.addEventListener('slots:browser-changed', event => browserChanges.push((event as CustomEvent).detail));
  onBrowser!({} as never, { slot: 2, state: { state: 'open', visible: false, signIn: 'signed-in', account: 'unverified' } });
  expect(browserChanges).toEqual([{ slot: 2, state: { state: 'open', visible: false, signIn: 'signed-in', account: 'unverified' } }]);
  expect(Object.keys(api)).not.toContain('slotsUpdate');
  expect(Object.keys(api)).not.toContain('slotsSetupUpdate');
  expect(Object.keys(api)).not.toContain('slotsSetupProfileEdit');
  expect(Object.keys(api)).not.toContain('slotsMoveSession');
  expect(Object.keys(api)).not.toContain('slotsConnect');
  expect(Object.keys(api)).not.toContain('chooseNewChatSlot');

  const save = dom.window.document.querySelector<HTMLButtonElement>('[data-slot-save]')!;
  const setupSave = dom.window.document.querySelector<HTMLButtonElement>('[data-slot-setup-save]')!;
  const move = dom.window.document.querySelector<HTMLButtonElement>('[data-slot-move-session]')!;
  const choice = dom.window.document.querySelector<HTMLSelectElement>('#newChatSlot')!;
  const newChat = dom.window.document.querySelector<HTMLButtonElement>('#newChat')!;
  const saveWitness = clicks.find(fn => String(fn).includes('#setupSlotDetails button[data-slot-save]'))!;
  const setupWitness = clicks.find(fn => String(fn).includes('#setupSlotDetails button[data-slot-setup-save]'))!;
  const diagnosticsWitness = clicks.find(fn => String(fn).includes('#setupSlotDetails button[data-slot-wizard-check]'))!;
  const profileWitness = clicks.find(fn => String(fn).includes('data-slot-setup-create'))!;
  const runtimeWitness = clicks.find(fn => String(fn).includes('#setupSlotDetails button[data-slot-runtime-action]'))!;
  const enableWitness = clicks.find(fn => String(fn).includes('button[data-slot-wizard-enable]'))!;
  const moveWitness = clicks.find(fn => String(fn).includes('data-slot-move-session'))!;
  const choiceWitness = changes.find(fn => String(fn).includes('#newChatSlot'))!;
  const newChatWitness = clicks.find(fn => String(fn).includes('#newChat'))!;
  expect([saveWitness, setupWitness, diagnosticsWitness, profileWitness, runtimeWitness, enableWitness, moveWitness, choiceWitness, newChatWitness].every(Boolean)).toBe(true);
  const runtimeButton = dom.window.document.querySelector<HTMLButtonElement>('[data-slot-runtime-action]')!;
  const runtimeResults: Array<{ slot: number; ok: boolean; action: string; error?: string }> = [];
  dom.window.document.addEventListener('slots:runtime-result', event => runtimeResults.push((event as CustomEvent).detail));
  const activationResults: Array<{slot:number;ok:boolean;error?:string}> = [];
  dom.window.document.addEventListener('slots:activate-connect-result', event => activationResults.push((event as CustomEvent).detail));
  const enable = dom.window.document.querySelector<HTMLButtonElement>('[data-slot-wizard-enable]')!;
  const profileCreate = dom.window.document.querySelector<HTMLButtonElement>('[data-slot-setup-create]')!;
  const tunnelsSave = dom.window.document.querySelector<HTMLButtonElement>('[data-slot-setup-tunnels-save]')!;
  const adopt = dom.window.document.querySelector<HTMLButtonElement>('[data-slot-setup-adopt]')!;
  const profileResults: Array<{ slot: number; action: string; ok: boolean; error: string | null; profileId: string | null }> = [];
  dom.window.document.addEventListener('slots:profile-result', event => {
    profileResults.push((event as CustomEvent).detail);
  });
  for (const element of [save, setupSave, move, newChat]) element.click();
  choice.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  expect(harness.invoke).not.toHaveBeenCalled();
  setupWitness({ isTrusted: false, target: setupSave } as never);
  const diagnosticsButton = dom.window.document.querySelector<HTMLButtonElement>('[data-slot-wizard-check]')!;
  diagnosticsWitness({ isTrusted: false, target: diagnosticsButton } as never);
  profileWitness({ isTrusted: false, target: profileCreate } as never);
  profileWitness({ isTrusted: false, target: tunnelsSave } as never);
  profileWitness({ isTrusted: false, target: adopt } as never);
  runtimeWitness({ isTrusted: false, target: runtimeButton } as never);
  enableWitness({ isTrusted: false, target: enable } as never);
  expect(harness.invoke).not.toHaveBeenCalled();
  harness.invoke.mockResolvedValueOnce({ok:false,error:'CEO declined activation'} as never);
  enableWitness({isTrusted:true,target:enable} as never);
  await vi.waitFor(()=>expect(activationResults.at(-1)).toMatchObject({slot:2,ok:false,error:'CEO declined activation'}));
  expect(harness.invoke).toHaveBeenCalledExactlyOnceWith('slots:update', expect.objectContaining({slot:2,enabled:true,profileId:'partition-edited'}));
  expect(dom.window.document.querySelector<HTMLElement>('[data-slot-wizard]')?.dataset.setupProfileId).toBe('setup-two');
  expect(dom.window.document.querySelector<HTMLElement>('[data-slot-wizard]')?.dataset.slotProfileId).toBe('slot-two');
  expect(enable.disabled).toBe(false);
  harness.invoke.mockClear();
  harness.invoke.mockResolvedValueOnce({ok:true,data:null} as never).mockResolvedValueOnce({ok:true,data:{slot:2,tunnels:{core:{state:'connected'}}}} as never);
  enableWitness({isTrusted:true,target:enable} as never);
  await vi.waitFor(()=>expect(runtimeResults.at(-1)).toMatchObject({slot:2,action:'connect',ok:true}));
  expect(harness.invoke.mock.calls.map(call=>call[0])).toEqual(['slots:update','slots:connect']);
  expect(harness.invoke).toHaveBeenNthCalledWith(2,'slots:connect',{slot:2});
  runtimeWitness({ isTrusted: true, target: runtimeButton } as never);
  expect(harness.invoke).toHaveBeenCalledWith('slots:connect', { slot: 2 });
  await vi.waitFor(() => expect(runtimeResults.at(-1)).toMatchObject({ slot: 2, action: 'connect', ok: true }));
  expect(runtimeButton.disabled).toBe(false);
  harness.invoke.mockClear();
  harness.invoke.mockResolvedValueOnce({ ok: true, data: null } as never)
    .mockResolvedValueOnce({ ok: false, error: 'Core tunnel could not connect for this slot' } as never);
  enableWitness({ isTrusted: true, target: enable } as never);
  await vi.waitFor(() => expect(runtimeResults.at(-1)).toMatchObject({
    slot: 2, action: 'connect', ok: false, error: 'Core tunnel could not connect for this slot'
  }));
  expect(harness.invoke.mock.calls.map(call => call[0])).toEqual(['slots:update', 'slots:connect']);
  expect(harness.invoke).toHaveBeenNthCalledWith(1, 'slots:update', expect.objectContaining({ slot: 2, enabled: true }));
  harness.invoke.mockClear();
  harness.invoke.mockResolvedValueOnce({ ok: true, data: null } as never)
    .mockRejectedValueOnce(new Error('connection transport failed'));
  const activationCountBeforeRejectedConnect = activationResults.length;
  enableWitness({ isTrusted: true, target: enable } as never);
  await vi.waitFor(() => expect(runtimeResults.at(-1)).toMatchObject({
    slot: 2, action: 'connect', ok: false, error: 'Slot operation unavailable'
  }));
  expect(harness.invoke.mock.calls.map(call => call[0])).toEqual(['slots:update', 'slots:connect']);
  expect(activationResults).toHaveLength(activationCountBeforeRejectedConnect);
  harness.invoke.mockClear();
  diagnosticsWitness({ isTrusted: true, target: diagnosticsButton } as never);
  expect(harness.invoke).toHaveBeenCalledWith('slots:diagnostics', { slot: 2, profileId: 'existing-setup' });
  await vi.waitFor(() => expect(diagnosticsButton.disabled).toBe(false));
  harness.invoke.mockClear();
  profileWitness({ isTrusted: true, target: adopt } as never);
  expect(harness.invoke).toHaveBeenCalledWith('slots:setupProfileEdit', {
    action: 'adopt', slot: 2, profileId: 'orphan-admin'
  });
  await vi.waitFor(() => expect(adopt.disabled).toBe(false));
  expect(profileResults.at(-1)).toMatchObject({ slot: 2, action: 'adopt', ok: false });
  harness.invoke.mockResolvedValueOnce({ ok: false, error: 'CEO declined' } as never);
  profileWitness({ isTrusted: true, target: adopt } as never);
  await vi.waitFor(() => expect(profileResults.at(-1)?.error).toBe('CEO declined'));
  expect(adopt.disabled).toBe(false);
  harness.invoke.mockRejectedValueOnce(new Error('transport failed'));
  profileWitness({ isTrusted: true, target: adopt } as never);
  await vi.waitFor(() => expect(profileResults.at(-1)?.error).toBe('Slot settings could not be saved.'));
  expect(adopt.disabled).toBe(false);
  harness.invoke.mockResolvedValueOnce({ ok: true, data: { profileId: 'orphan-admin' } } as never);
  profileWitness({ isTrusted: true, target: adopt } as never);
  await vi.waitFor(() => expect(profileResults.at(-1)).toMatchObject({ ok: true, action: 'adopt', profileId: 'orphan-admin', error: null }));
  expect(adopt.disabled).toBe(false);
  harness.invoke.mockResolvedValueOnce({ ok: true, data: null } as never);
  profileWitness({ isTrusted: true, target: adopt } as never);
  await vi.waitFor(() => expect(profileResults.at(-1)).toMatchObject({ ok: false, action: 'adopt', error: 'Slot settings could not be saved.' }));
  expect(adopt.disabled).toBe(false);
  harness.invoke.mockClear();
  profileWitness({ isTrusted: true, target: profileCreate } as never);
  expect(harness.invoke).toHaveBeenCalledWith('slots:setupProfileEdit', {
    action: 'create', slot: 2, name: 'Secondary Office'
  });
  await vi.waitFor(() => expect(profileCreate.disabled).toBe(false));
  harness.invoke.mockClear();
  profileWitness({ isTrusted: true, target: tunnelsSave } as never);
  expect(harness.invoke).toHaveBeenCalledWith('slots:setupProfileEdit', {
    action: 'edit', slot: 2, profileId: 'existing-setup',
    tunnelId: 'tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', desktopTunnelId: '', pluginsTunnelId: ''
  });
  await vi.waitFor(() => expect(tunnelsSave.disabled).toBe(false));
  harness.invoke.mockClear();
  setupWitness({ isTrusted: true, target: setupSave } as never);
  expect(harness.invoke).toHaveBeenCalledWith('slots:setupUpdate', {
    slot: 2, setupProfileId: 'existing-setup', allowedPlugins: ['calendar-id']
  });
  await vi.waitFor(() => expect(setupSave.disabled).toBe(false));
  harness.invoke.mockClear();
  for (const [witness, element] of [[saveWitness, save], [moveWitness, move], [choiceWitness, choice], [newChatWitness, newChat]] as const)
    witness({ isTrusted: false, target: element } as never);
  expect(harness.invoke).not.toHaveBeenCalled();
  saveWitness({ isTrusted: true, target: save } as never);
  expect(harness.invoke).toHaveBeenCalledWith('slots:update', expect.objectContaining({
    slot: 2, label: 'Development', browser: 'cos', enabled: true,
    historyReadBudgetPerMinute: 6
  }));
  await vi.waitFor(() => expect(save.disabled).toBe(false));
  harness.invoke.mockClear();
  moveWitness({ isTrusted: true, target: move } as never);
  expect(harness.invoke).toHaveBeenCalledWith('slots:moveSession', { sessionId: 'session-id-123', slot: 2 });
  harness.invoke.mockClear();
  choiceWitness({ isTrusted: true, target: choice } as never);
  expect(harness.invoke).toHaveBeenCalledWith('slots:chooseNewChat', { slot: 2 });
  harness.invoke.mockClear();
  newChatWitness({ isTrusted: true, target: newChat } as never);
  expect(harness.invoke).toHaveBeenCalledWith('slots:chooseNewChat', { slot: 1 });
  dom.window.close();
});

it('F3: only a real Connect click can confirm Slot 1 key after settings, preserving a newer draft', async () => {
  const dom = new JSDOM(`<!doctype html><div id="setupProfile" data-setup-owner="default"></div>
    <input id="apiKey" value="sk-synthetic-original">
    <button id="wizConnect">Connect</button>
    <button id="connectionPopoverToggle">Connect popup</button>
    <button id="saveApiKey">Save key</button><button id="removeApiKey">Remove</button>`);
  Object.assign(globalThis, { document: dom.window.document, Element: dom.window.Element,
    window: dom.window, CustomEvent: dom.window.CustomEvent });
  const clicks: EventListener[] = [];
  const add = dom.window.document.addEventListener.bind(dom.window.document);
  vi.spyOn(dom.window.document, 'addEventListener').mockImplementation((name, listener, options) => {
    if (name === 'click' && options === true) clicks.push(listener as EventListener);
    add(name, listener, options);
  });
  vi.resetModules();
  await import('../src/preload/index.js');
  const connectWitness = clicks.find(fn => String(fn).includes('setup:connect:prepare'))!;
  const keyWitness = clicks.find(fn => String(fn).includes('#saveApiKey, #removeApiKey'))!;
  expect(connectWitness).toBeTruthy();
  expect(keyWitness).toBeTruthy();
  const connect = dom.window.document.getElementById('wizConnect') as HTMLButtonElement;
  const key = dom.window.document.getElementById('apiKey') as HTMLInputElement;
  const sequence: string[] = [];
  let finishSettings!: (ok: boolean) => void;
  dom.window.document.addEventListener('setup:connect:prepare', event => {
    sequence.push('settings');
    (event as CustomEvent<{ready: Promise<boolean> | null}>).detail.ready =
      new Promise<boolean>(resolve => { finishSettings = resolve; });
  });
  let finishNative!: (reply: any) => void;
  let invocation = 0;
  harness.invoke.mockImplementation(() => {
    invocation++;
    if (invocation === 3) {
      sequence.push('connect');
      return Promise.resolve({ ok: true, data: { slot: 2 } });
    }
    sequence.push('key');
    return new Promise(resolve => { finishNative = resolve; });
  });
  const returned: Record<string, unknown>[] = [];
  dom.window.document.addEventListener('secret:setup:trusted-result', event => {
    returned.push((event as CustomEvent<Record<string, unknown>>).detail);
  });
  const synthetic = { isTrusted: false, target: connect } as never;
  connectWitness(synthetic);
  expect(harness.invoke).not.toHaveBeenCalled();
  const real = { isTrusted: true, target: connect,
    preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
  connectWitness(real as never);
  expect(real.preventDefault).toHaveBeenCalledOnce();
  expect(harness.invoke).not.toHaveBeenCalled(); // Tunnel/settings are still pending.
  connectWitness(real as never); // Duplicate native gesture while busy is ignored.
  finishSettings(true);
  await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledExactlyOnceWith(
    'secret:setup:trusted-click', { profileId: 'default', value: 'sk-synthetic-original' }
  ));
  key.value = 'sk-synthetic-newer';
  finishNative({ ok: true, data: { hasApiKey: true } });
  await vi.waitFor(() => expect(returned).toHaveLength(1));
  expect(key.value).toBe('sk-synthetic-newer');
  expect(returned[0]).toMatchObject({ ok: true, profileId: 'default',
    draftUnchanged: false, removed: false });
  expect(returned[0]).not.toHaveProperty('connectAfterSave');
  expect(JSON.stringify(returned)).not.toContain('sk-synthetic');
  await vi.waitFor(() => expect(connect.disabled).toBe(false));
  expect(harness.invoke).toHaveBeenCalledTimes(1);
  // The same *new* draft now gets a fresh witnessed click and native approval.
  connectWitness(real as never);
  finishSettings(true);
  await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledTimes(2));
  expect(harness.invoke).toHaveBeenLastCalledWith('secret:setup:trusted-click',
    { profileId: 'default', value: 'sk-synthetic-newer' });
  finishNative({ ok: true, data: { hasApiKey: true } });
  await vi.waitFor(() => expect(harness.invoke).toHaveBeenCalledWith('connection:connect'));
  await vi.waitFor(() => expect(connect.disabled).toBe(false));
  expect(sequence).toEqual(['settings', 'key', 'settings', 'key', 'connect']);
  expect(returned[1]).toMatchObject({ ok: true, draftUnchanged: true });
  expect(key.value).toBe('');
  dom.window.close();
});
