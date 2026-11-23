/** Protected main IPC for Slot-specific tunnel actions; no key/URL payload. */
import { dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { SLOTS_IPC } from '../shared/slots.js';
import { slotAllowsExternalBrowser } from '../shared/slots.js';
import { getSlotConnectionState, connectSlot, disconnectSlot, testSlot, onSlotRuntimeChanged } from './connection.js';
import { registerMarkspanelProtectedIpc, requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { getConfig } from './config.js';
import { logWarn } from './logger.js';
import { mainText } from './main-texts.js';
import { openConfirmedSlotBrowser, additionalSlotBrowserRunning, additionalSlotBrowserVisible, onAdditionalSlotBrowserChange } from './cos-browser/selection.js';
import { currentNativeSlotSignInState } from './slot-native-account.js';
import { revokeExternalBrowser } from './external-browser-slot.js';
import { browserControl } from './browser-control.js';
import { revokeSlotBrowserWake } from './bridge.js';

const slotRequest = z.object({ slot: z.union([z.literal(1), z.literal(2), z.literal(3)]) }).strict();

/** A transport-only test is not a successful native verification receipt. */
export function hasCurrentSlotProof(state: ReturnType<typeof getSlotConnectionState>, now = Date.now()): boolean {
  const generation = state.connectionGeneration;
  if (!Number.isSafeInteger(generation) || generation === null || generation < 1) return false;
  const verified = (kind: 'account' | 'plugin'): boolean => {
    const item = state[kind];
    return item.state === 'verified' && typeof item.identity === 'string' && !!item.identity.trim() &&
      Number.isSafeInteger(item.bindingEpoch) && item.bindingEpoch !== null && item.bindingEpoch >= 0 &&
      (kind !== 'plugin' || item.bindingEpoch === state.account.bindingEpoch) && item.verifiedAt !== null &&
      Number.isFinite(item.verifiedAt) && item.verifiedAt > 0 && item.verifiedAt <= now &&
      item.expiresAt !== null && Number.isFinite(item.expiresAt) &&
      item.expiresAt > now && item.expiresAt > item.verifiedAt;
  };
  const test = state.lastTest;
  const config = getConfig();
  const desktopTunnelId = state.slot === 1
    ? config.tunnel.desktopTunnelId
    : config.setupProfiles?.find(profile => profile.id === config.ui.slots?.[state.slot]?.setupProfileId)?.desktopTunnelId;
  const requiredTunnels = desktopTunnelId ? ['core', 'plugins', 'desktop'] : ['core', 'plugins'];
  return verified('account') && verified('plugin') && !!test?.ok &&
    test.connectionGeneration === generation &&
    test.bindingEpoch === state.account.bindingEpoch &&
    test.accountIdentity === state.account.identity && test.pluginIdentity === state.plugin.identity &&
    Number.isFinite(test.at) && test.at <= now &&
    test.at >= Math.max(state.account.verifiedAt!, state.plugin.verifiedAt!) &&
    test.at < Math.min(state.account.expiresAt!, state.plugin.expiresAt!) &&
    requiredTunnels.every(id => state.tunnels[id as keyof typeof state.tunnels].state === 'connected');
}

export function registerSlotRuntimeIpc(getWindow: () => BrowserWindow | null, isQuitting: () => boolean = () => false): void {
  const owner = (event: IpcMainInvokeEvent): BrowserWindow | null => {
    const window = getWindow();
    return window && !window.isDestroyed() && event.sender === window.webContents &&
      event.senderFrame === window.webContents.mainFrame ? window : null;
  };
  const browserStatus = (slot: 2 | 3) => {
    const running = additionalSlotBrowserRunning(slot);
    const signIn = running ? currentNativeSlotSignInState(slot) : null;
    const account = getSlotConnectionState(slot).account.state === 'verified' ? 'verified' as const : 'unverified' as const;
    return {
      state: running ? 'open' as const : 'closed' as const,
      visible: running && additionalSlotBrowserVisible(slot),
      signIn: signIn === true ? 'signed-in' as const : signIn === false ? 'signed-out' as const : 'unknown' as const,
      // Cookie presence is a session observation, never proof that this is the
      // account the person intended to use for this slot.
      account
    };
  };
  registerMarkspanelProtectedIpc('slots:browserStatus', async (event, payload) => {
    if (!owner(event)) return { ok: false, error: 'Window not authorized' };
    const request = z.object({ slot: z.union([z.literal(2), z.literal(3)]) }).strict().safeParse(payload);
    return request.success
      ? { ok: true, data: browserStatus(request.data.slot) }
      : { ok: false, error: 'Invalid browser slot' };
  });
  registerMarkspanelProtectedIpc('slots:browserOpen', async (event, payload) => {
    const window = owner(event);
    const request = z.object({ slot: z.union([z.literal(2), z.literal(3)]) }).strict().safeParse(payload);
    if (!window || !request.success || isQuitting()) return { ok: false, error: 'Window or slot not authorized' };
    const { slot } = request.data;
    requireMarkspanelAccess();
    const before = structuredClone(getConfig().ui.slots?.[slot] ?? null);
    if (!before || before.browser !== 'cos')
      return { ok: false, error: mainText('Configure this slot to use the built-in browser before opening it.') };
    const decision = await dialog.showMessageBox(window, {
      type: 'question',
      title: mainText('Open isolated browser for slot {0}?').replace('{0}', String(slot)),
      message: mainText('Open isolated browser for slot {0}?').replace('{0}', String(slot)),
      detail: mainText('Opening this browser does not enable the slot or connect tunnels. A ChatGPT session does not identify the account.') + '\n' +
        mainText('This browser has separate ChatGPT storage. Sign in yourself; Chat Marks does not need your password. Each open page may use about 650 MB of memory.'),
      buttons: [mainText('Keep closed'), mainText('Open isolated browser')],
      defaultId: 0, cancelId: 0, noLink: true
    });
    if (decision.response !== 1 || owner(event) !== window || isQuitting())
      return { ok: false, error: 'Cancelled' };
    try {
      requireMarkspanelAccess();
      if (JSON.stringify(getConfig().ui.slots?.[slot]) !== JSON.stringify(before))
        return { ok: false, error: mainText('Slot Setup changed during confirmation') };
      await openConfirmedSlotBrowser(slot, () => {
        if (isQuitting()) return false;
        try { requireMarkspanelAccess(); return true; } catch { return false; }
      });
      requireMarkspanelAccess();
      if (isQuitting()) return { ok: false, error: 'Cancelled' };
      return { ok: true, data: browserStatus(slot) };
    } catch {
      logWarn(`slot ${slot} browser open was refused`);
      return { ok: false, error: mainText('Slot settings could not be saved.') };
    }
  });
  registerMarkspanelProtectedIpc(SLOTS_IPC.runtimeState, async (event, payload) => {
    if (!owner(event)) return { ok: false, error: 'Window not authorized' };
    const request = slotRequest.safeParse(payload);
    return request.success
      ? { ok: true, data: getSlotConnectionState(request.data.slot) }
      : { ok: false, error: 'Invalid browser slot' };
  });
  registerMarkspanelProtectedIpc(SLOTS_IPC.externalRevoke, async (event, payload) => {
    const window = owner(event);
    const request = slotRequest.safeParse(payload);
    if (!window || !request.success) return { ok: false, error: 'Window or slot not authorized' };
    const { slot } = request.data;
    const before = getConfig().ui.slots?.[slot];
    if (!slotAllowsExternalBrowser(before)) return { ok: false, error: 'This slot has no external browser pairing' };
    const decision = await dialog.showMessageBox(window, {
      type: 'warning', title: mainText('Disconnect external browser · Slot {0}').replace('{0}', String(slot)),
      message: mainText('Revoke this Chrome profile from slot {0}?').replace('{0}', String(slot)),
      detail: mainText('This removes the slot-specific extension credential. Reconnect from that browser popup to pair again.'),
      buttons: [mainText('Cancel'), mainText('Revoke profile')], defaultId: 0, cancelId: 0, noLink: true
    });
    if (decision.response !== 1 || owner(event) !== window || isQuitting()) return { ok: false, error: 'Cancelled' };
    try {
      requireMarkspanelAccess();
      if (JSON.stringify(getConfig().ui.slots?.[slot]) !== JSON.stringify(before))
        return { ok: false, error: 'Slot settings changed during confirmation' };
      // Revoke live channels before credential persistence, then again after it: a handshake
      // already awaiting secure storage must not authenticate in the gap.
      revokeSlotBrowserWake(slot);
      try { await revokeExternalBrowser(slot); }
      finally { revokeSlotBrowserWake(slot); }
      browserControl.revokeSlot(slot);
      requireMarkspanelAccess();
      window.webContents.send('slots:external-revoked', { slot });
      return { ok: true };
    } catch {
      logWarn(`slot ${slot} external browser revocation failed`);
      return { ok: false, error: 'External browser could not be disconnected' };
    }
  });
  for (const action of ['connect', 'disconnect', 'test'] as const) {
    registerMarkspanelProtectedIpc(SLOTS_IPC[action], async (event, payload) => {
      const window = owner(event);
      const request = slotRequest.safeParse(payload);
      if (!window || !request.success) return { ok: false, error: 'Window or slot not authorized' };
      const { slot } = request.data;
      // A native dialog is required even though the isolated preload already
      // demands a real user click. Never infer consent from a DOM flag or model.
      const before = getConfig().ui.slots?.[slot];
      const actionLabel = mainText(action === 'connect' ? 'Connect' : action === 'disconnect' ? 'Disconnect' : 'Test');
      const decision = await dialog.showMessageBox(window, {
        type: 'question', title: mainText('Chat Marks browser — slot {0}').replace('{0}', String(slot)),
        message: mainText('Confirm {0} for browser slot {1}?').replace('{0}', actionLabel).replace('{1}', String(slot)),
        detail: mainText('Only this slot is selected. Tunnel connection is not account or plugin verification.'),
        buttons: [mainText('Cancel'), actionLabel],
        defaultId: 0, cancelId: 0, noLink: true
      });
      if (decision.response !== 1 || owner(event) !== window)
        return { ok: false, error: 'Cancelled' };
      try {
        requireMarkspanelAccess();
        const current = getConfig().ui.slots?.[slot];
        if (JSON.stringify(current) !== JSON.stringify(before) ||
            (action === 'connect' && slot !== 1 && !current?.enabled))
          return { ok: false, error: 'Slot settings changed during confirmation' };
        if (action === 'connect') await connectSlot(slot);
        if (action === 'disconnect') await disconnectSlot(slot);
        const state = action === 'test' ? await testSlot(slot) : getSlotConnectionState(slot);
        requireMarkspanelAccess();
        if (action === 'connect' && state.tunnels.core.state === 'error')
          return { ok: false, error: 'Core tunnel could not connect for this slot' };
        if (action === 'test' && !hasCurrentSlotProof(state))
          return { ok: false, error: 'Native verification unavailable' };
        return { ok: true, data: state };
      } catch {
        logWarn(`slot ${slot} ${action} failed`);
        return { ok: false, error: 'Slot operation unavailable' };
      }
    });
  }
  onSlotRuntimeChanged((slot, state) => {
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send('slots:runtime-changed', { slot, state });
  });
  for (const slot of [2, 3] as const) onAdditionalSlotBrowserChange(slot, () => {
    const window = getWindow();
    if (window && !window.isDestroyed()) window.webContents.send('slots:browser-changed', { slot, state: browserStatus(slot) });
  });
}
