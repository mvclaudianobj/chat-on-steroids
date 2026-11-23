import { beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
  const frame = {};
  const webContents = { mainFrame: frame, send: vi.fn() };
  const window = { isDestroyed: () => false, webContents };
  return {
    window, handlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>(),
    config: { ui: { slots: { 1: { enabled: true }, 2: { enabled: true, browser: 'cos' }, 3: { enabled: false, browser: 'cos' } } } },
    blocked: false, quitting: false, runtimeListeners: [] as Array<(slot: number, state: unknown) => void>,
    browserListeners: new Map<number, () => void>(), browserRunning: false, browserVisible: false, signIn: null as boolean | null,
    revokeExternal: vi.fn(async () => undefined), revokeWake: vi.fn(), revokeBrowserControl: vi.fn(),
    openBrowser: vi.fn(async () => { fixture.browserRunning = true; fixture.browserVisible = true; }),
    connect: vi.fn(async () => undefined), disconnect: vi.fn(async () => undefined),
    test: vi.fn(() => ({ slot: 2, tunnels: { core: { state: 'connected' } } })),
    state: vi.fn((slot: number) => ({ slot, account: { state: 'unverified' }, tunnels: { core: { state: 'connected' } } })),
    confirmation: vi.fn(async () => ({ response: 1 }))
  };
});
vi.mock('electron', () => ({ dialog: { showMessageBox: fixture.confirmation } }));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({
  registerMarkspanelProtectedIpc: (name: string, handler: (event: unknown, payload: unknown) => Promise<unknown>) =>
    fixture.handlers.set(name, handler),
  requireMarkspanelAccess: () => { if (fixture.blocked) throw new Error('MarksPanel revoked'); }
}));
vi.mock('../src/main/config.js', () => ({ getConfig: () => fixture.config }));
vi.mock('../src/main/connection.js', () => ({
  connectSlot: fixture.connect, disconnectSlot: fixture.disconnect,
  testSlot: fixture.test, getSlotConnectionState: fixture.state,
  onSlotRuntimeChanged: (listener: (slot: number, state: unknown) => void) => fixture.runtimeListeners.push(listener)
}));
vi.mock('../src/main/logger.js', () => ({ logWarn: vi.fn() }));
vi.mock('../src/main/cos-browser/selection.js', () => ({
  openConfirmedSlotBrowser: fixture.openBrowser,
  additionalSlotBrowserRunning: () => fixture.browserRunning,
  additionalSlotBrowserVisible: () => fixture.browserVisible,
  onAdditionalSlotBrowserChange: (slot: number, listener: () => void) => fixture.browserListeners.set(slot, listener)
}));
vi.mock('../src/main/slot-native-account.js', () => ({ currentNativeSlotSignInState: () => fixture.signIn }));
vi.mock('../src/main/external-browser-slot.js', () => ({ revokeExternalBrowser: fixture.revokeExternal }));
vi.mock('../src/main/browser-control.js', () => ({ browserControl: { revokeSlot: fixture.revokeBrowserControl } }));
vi.mock('../src/main/bridge.js', () => ({ revokeSlotBrowserWake: fixture.revokeWake }));
import { registerSlotRuntimeIpc } from '../src/main/slot-runtime-ipc.js';
import { SLOTS_IPC } from '../src/shared/slots.js';

const event = () => ({ sender: fixture.window.webContents, senderFrame: fixture.window.webContents.mainFrame });
const invoke = (name: string, payload: unknown) => fixture.handlers.get(name)!(event(), payload);

beforeEach(() => {
  fixture.handlers.clear();
  fixture.runtimeListeners.length = 0;
  fixture.browserListeners.clear(); fixture.browserRunning = false; fixture.browserVisible = false; fixture.signIn = null;
  fixture.blocked = false;
  fixture.quitting = false;
  fixture.config.ui.slots[2].enabled = true;
  fixture.config.ui.slots[2].browser = 'cos';
  fixture.connect.mockClear();
  fixture.disconnect.mockClear();
  fixture.test.mockClear();
  fixture.confirmation.mockReset().mockResolvedValue({ response: 1 });
  fixture.openBrowser.mockClear();
  fixture.revokeExternal.mockClear(); fixture.revokeWake.mockClear(); fixture.revokeBrowserControl.mockClear();
  registerSlotRuntimeIpc(() => fixture.window as never, () => fixture.quitting);
});

it('closes the exact slot wake channel before and after external profile revocation', async () => {
  fixture.config.ui.slots[2].browser = 'chrome';
  expect(await invoke(SLOTS_IPC.externalRevoke, { slot: 2 })).toEqual({ ok: true });
  expect(fixture.revokeWake.mock.calls).toEqual([[2], [2]]);
  expect(fixture.revokeExternal).toHaveBeenCalledWith(2);
  expect(fixture.revokeBrowserControl).toHaveBeenCalledWith(2);
  expect(fixture.window.webContents.send).toHaveBeenCalledWith('slots:external-revoked', { slot: 2 });
});

it('admits only the owner main frame and an exact slot payload', async () => {
  expect((await invoke(SLOTS_IPC.runtimeState, { slot: 2 })).data.slot).toBe(2);
  expect((await invoke(SLOTS_IPC.connect, { slot: 2, tunnelId: 'forged' })).ok).toBe(false);
  expect((await invoke(SLOTS_IPC.connect, { slot: 99 })).ok).toBe(false);
  expect((await fixture.handlers.get(SLOTS_IPC.connect)!({ sender: {}, senderFrame: {} }, { slot: 2 })).ok).toBe(false);
  expect(fixture.connect).not.toHaveBeenCalled();
  expect(fixture.confirmation).not.toHaveBeenCalled();
});

it('requires native consent and rechecks MarksPanel and unchanged slot selection', async () => {
  fixture.confirmation.mockResolvedValueOnce({ response: 0 });
  expect((await invoke(SLOTS_IPC.connect, { slot: 2 })).ok).toBe(false);
  expect(fixture.connect).not.toHaveBeenCalled();
  fixture.confirmation.mockImplementationOnce(async () => {
    fixture.config.ui.slots[2].enabled = false;
    return { response: 1 };
  });
  expect((await invoke(SLOTS_IPC.connect, { slot: 2 })).ok).toBe(false);
  expect(fixture.connect).not.toHaveBeenCalled();
  fixture.config.ui.slots[2].enabled = true;
  fixture.confirmation.mockImplementationOnce(async () => {
    fixture.blocked = true;
    return { response: 1 };
  });
  expect((await invoke(SLOTS_IPC.connect, { slot: 2 })).ok).toBe(false);
  expect(fixture.connect).not.toHaveBeenCalled();
});

it('routes connect/disconnect/test to the requested slot and reports only its own state', async () => {
  expect((await invoke(SLOTS_IPC.connect, { slot: 2 })).ok).toBe(true);
  expect(fixture.connect).toHaveBeenCalledWith(2);
  expect((await invoke(SLOTS_IPC.disconnect, { slot: 2 })).ok).toBe(true);
  expect(fixture.disconnect).toHaveBeenCalledWith(2);
  const test = await invoke(SLOTS_IPC.test, { slot: 2 });
  expect(test).toEqual({ ok: false, error: 'Native verification unavailable' });
  expect(fixture.test).toHaveBeenCalledWith(2);
  fixture.runtimeListeners[0]!(2, { slot: 2, tunnels: {} });
  expect(fixture.window.webContents.send).toHaveBeenCalledWith('slots:runtime-changed',
    { slot: 2, state: { slot: 2, tunnels: {} } });
});

it('accepts a test only with live generation-bound account and plugin proofs', async () => {
  const now = Date.now();
  const proof = { state: 'verified', identity: 'opaque-native', bindingEpoch: 15,
    verifiedAt: now - 1000, expiresAt: now + 10000 };
  fixture.test.mockImplementationOnce(() => ({
    slot: 2, setupProfileId: 'secondary', connectionGeneration: 27, revision: 22,
    tunnels: { core: { state: 'connected' }, plugins: { state: 'connected' },
      desktop: { state: 'connected' } },
    account: proof, plugin: { ...proof, identity: 'opaque-plugin' },
    lastTest: { at: now, ok: true, bindingEpoch: 15, connectionGeneration: 27,
      accountIdentity: 'opaque-native', pluginIdentity: 'opaque-plugin', detail: 'native proof' }
  }) as never);
  expect(await invoke(SLOTS_IPC.test, { slot: 2 })).toMatchObject({ ok: true, data: { slot: 2 } });
});

it('accepts current Slot 2 proofs when the optional Desktop tunnel is not configured', async () => {
  const now = Date.now();
  const proof = { state: 'verified', identity: 'opaque-native', bindingEpoch: 15,
    verifiedAt: now - 1000, expiresAt: now + 10000 };
  fixture.test.mockImplementationOnce(() => ({
    slot: 2, setupProfileId: 'secondary', connectionGeneration: 27, revision: 22,
    tunnels: { core: { state: 'connected' }, plugins: { state: 'connected' }, desktop: { state: 'off' } },
    account: proof, plugin: { ...proof, identity: 'opaque-plugin' },
    lastTest: { at: now, ok: true, bindingEpoch: 15, connectionGeneration: 27,
      accountIdentity: 'opaque-native', pluginIdentity: 'opaque-plugin', detail: 'native proof' }
  }) as never);
  expect(await invoke(SLOTS_IPC.test, { slot: 2 })).toMatchObject({ ok: true, data: { slot: 2 } });
});

it('rejects stale connection generation and mismatched native identity despite green flags', async () => {
  const now = Date.now();
  const proof = { state: 'verified', identity: 'opaque-account', bindingEpoch: 9,
    verifiedAt: now - 1000, expiresAt: now + 10000 };
  const state = { slot: 2, setupProfileId: 'secondary', connectionGeneration: 28, revision: 30,
    tunnels: { core: { state: 'connected' }, plugins: { state: 'connected' },
      desktop: { state: 'connected' } },
    account: proof, plugin: { ...proof, identity: 'opaque-plugin' },
    lastTest: { at: now, ok: true, bindingEpoch: 9, connectionGeneration: 27,
      accountIdentity: 'opaque-account', pluginIdentity: 'opaque-plugin', detail: 'prior route' } };
  fixture.test.mockImplementationOnce(() => state as never);
  expect(await invoke(SLOTS_IPC.test, { slot: 2 })).toEqual({ ok: false, error: 'Native verification unavailable' });
  fixture.test.mockImplementationOnce(() => ({ ...state, lastTest: { ...state.lastTest,
    connectionGeneration: 28, accountIdentity: 'wrong-account' } }) as never);
  expect(await invoke(SLOTS_IPC.test, { slot: 2 })).toEqual({ ok: false, error: 'Native verification unavailable' });
});

it('returns failure when a connection cannot start, without inventing verification', async () => {
  fixture.state.mockReturnValueOnce({ slot: 2, account: { state: 'unverified' }, tunnels: { core: { state: 'error' } } });
  expect(await invoke(SLOTS_IPC.connect, { slot: 2 })).toEqual({
    ok: false, error: 'Core tunnel could not connect for this slot'
  });
});

it('reports browser lifecycle and cookie-only sign-in separately from tunnel state, and opens only after native consent', async () => {
  expect(await invoke('slots:browserStatus', { slot: 2 })).toEqual({ ok: true, data: {
    state: 'closed', visible: false, signIn: 'unknown', account: 'unverified'
  } });
  fixture.browserRunning = true; fixture.browserVisible = false; fixture.signIn = true;
  fixture.state.mockReturnValueOnce({ slot: 2, account: { state: 'verified' }, tunnels: {} } as never);
  expect(await invoke('slots:browserStatus', { slot: 2 })).toEqual({ ok: true, data: {
    state: 'open', visible: false, signIn: 'signed-in', account: 'verified'
  } });
  fixture.confirmation.mockResolvedValueOnce({ response: 0 });
  expect(await invoke('slots:browserOpen', { slot: 2 })).toMatchObject({ ok: false, error: 'Cancelled' });
  expect(fixture.openBrowser).not.toHaveBeenCalled();
  fixture.confirmation.mockImplementationOnce(async () => {
    fixture.config.ui.slots[2].enabled = false;
    return { response: 1 };
  });
  expect((await invoke('slots:browserOpen', { slot: 2 })).ok).toBe(false);
  expect(fixture.openBrowser).not.toHaveBeenCalled();
  fixture.config.ui.slots[2].enabled = true;
  fixture.confirmation.mockImplementationOnce(async () => {
    fixture.blocked = true;
    return { response: 1 };
  });
  expect((await invoke('slots:browserOpen', { slot: 2 })).ok).toBe(false);
  expect(fixture.openBrowser).not.toHaveBeenCalled();
  fixture.blocked = false;
  fixture.confirmation.mockImplementationOnce(async () => {
    fixture.quitting = true;
    return { response: 1 };
  });
  expect((await invoke('slots:browserOpen', { slot: 2 })).ok).toBe(false);
  expect(fixture.openBrowser).not.toHaveBeenCalled();
  fixture.quitting = false;
  fixture.confirmation.mockResolvedValueOnce({ response: 1 });
  expect(await invoke('slots:browserOpen', { slot: 2 })).toMatchObject({ ok: true, data: { state: 'open', visible: true } });
  expect(fixture.openBrowser).toHaveBeenCalledExactlyOnceWith(2, expect.any(Function));
  fixture.browserListeners.get(2)?.();
  expect(fixture.window.webContents.send).toHaveBeenCalledWith('slots:browser-changed', expect.objectContaining({ slot: 2 }));
});
