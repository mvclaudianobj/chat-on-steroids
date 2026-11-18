/** CEO-only legacy Setup operations. The isolated preload calls these channels
 * only from an isTrusted click on an exact Setup control; they are not in AppApi. */
import { dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { getConfig, updateConfig } from './config.js';
import { addSetupProfile, removeSetupProfile, switchSetupProfile } from './setup-profiles.js';
import { setSecretWithFence, isEncryptionAvailable } from './secrets.js';
import { setupApiKeySlot } from '../shared/setup-profile.js';
import { registerMarkspanelProtectedIpc, requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { mainText } from './main-texts.js';
import { revokeSlotVaultGrants } from './marks-vault-approval.js';
import { slotSetupApiKeyRef, slotPluginSecretRef } from './slot-vault-identity.js';
import { markspanelAdmissionEpoch } from './markspanel-auth.js';
import { pluginManager } from './plugins/manager.js';

const profileAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('add'), name: z.string().trim().min(1).max(80) }).strict(),
  z.object({ action: z.literal('select'), id: z.string().min(1).max(64) }).strict(),
  z.object({ action: z.literal('remove'), id: z.string().min(1).max(64) }).strict()
]);
const keyAction = z.object({ value: z.string().max(500), profileId: z.string().min(1).max(64) }).strict();

/** No key or cookie participates in the compare-and-swap snapshot. */
function profileSnapshot(): string {
  const config = getConfig();
  return JSON.stringify([config.tunnel.profileId ?? 'default', config.tunnel.profileEpoch ?? 0,
    config.tunnel.tunnelId, config.tunnel.desktopTunnelId, config.tunnel.pluginsTunnelId,
    config.setupProfiles, config.ui.slots]);
}

/** A secondary credential belongs to its slot/profile assignment, not the
 * listener's runtime ports, which can be filled while a connect is in flight. */
function secondaryVaultOwnerSnapshot(slot: 2 | 3, profileId: string): string {
  const config = getConfig();
  return JSON.stringify([
    config.tunnel.profileId ?? 'default',
    config.setupProfiles?.some(profile => profile.id === profileId) === true,
    ([2, 3] as const).map(candidate => {
      const choice = config.ui.slots?.[candidate];
      return [candidate, choice?.setupProfileId ?? null, choice?.enabled === true,
        choice?.vaultResetPending === true];
    }),
    slot
  ]);
}

export function registerSlotVaultConsent(
  getWindow: () => BrowserWindow | null,
  state: () => Promise<unknown>,
  afterProfileCommit: () => Promise<void>,
  afterSecondaryCredentialCommit: (slot: 2 | 3) => Promise<void>
): void {
  // One native credential confirmation per slot at a time, independently of
  // DOM remounts or a second genuine click while the first dialog is open.
  const pendingSlots = new Set<2 | 3>();
  let legacyKeyPending = false;
  const owner = (event: IpcMainInvokeEvent): BrowserWindow => {
    requireMarkspanelAccess();
    const window = getWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame) throw new Error('Window not authorized');
    return window;
  };
  const handle = (channel: string, op: (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>): void => {
    registerMarkspanelProtectedIpc(channel, async (event, payload) => {
      if (channel === 'secret:setup:trusted-click') {
        if (legacyKeyPending)
          return { ok: false, error: mainText('Slot settings could not be saved.') };
        legacyKeyPending = true;
      }
      const candidate = payload && typeof payload === 'object' && 'slot' in payload
        ? (payload as { slot?: unknown }).slot : null;
      const slot = channel.startsWith('slots:') && (candidate === 2 || candidate === 3)
        ? candidate : null;
      if (slot !== null) {
        if (pendingSlots.has(slot))
          return { ok: false, error: mainText('Slot settings could not be saved.') };
        pendingSlots.add(slot);
      }
      try { return { ok: true, data: await op(event, payload) }; }
      catch (error) {
        // Credential-bearing payloads must never be reflected by Zod, Electron,
        // storage providers, or a plugin's own error message into renderer IPC.
        if (channel.startsWith('slots:'))
          return { ok: false, error: mainText('Slot settings could not be saved.') };
        return { ok: false, error: error instanceof Error ? error.message : 'Setup change refused' };
      } finally {
        if (slot !== null) pendingSlots.delete(slot);
        if (channel === 'secret:setup:trusted-click') legacyKeyPending = false;
      }
    });
  };

  handle('setup:profile:trusted-click', async (event, payload) => {
    const request = profileAction.parse(payload);
    const window = owner(event);
    const expected = profileSnapshot();
    const before = getConfig();
    const previousName = before.tunnel.profileName ?? 'Default';
    const target = request.action === 'add' ? request.name :
      request.id === (before.tunnel.profileId ?? 'default') ? previousName :
      before.setupProfiles?.find(profile => profile.id === request.id)?.name;
    if (!target) throw new Error('Setup profile not found');
    // Existing F0 slot associations cannot be erased by a legacy Slot 1 mutation.
    if (request.action === 'remove') {
      for (const slot of [2, 3] as const) {
        const binding = before.ui.slots?.[slot] as { setupProfileId?: string } | undefined;
        if (binding?.setupProfileId === request.id) throw new Error('Setup profile is linked to another slot');
      }
    }
    const decision = await dialog.showMessageBox(window, {
      type: 'warning', title: mainText('Confirm'),
      message: mainText('Apply slot settings'),
      detail: `Slot 1 · ${previousName} → ${target}. Setup profile and active connections may change.`,
      buttons: [mainText('Cancel'), mainText('Apply slot settings')], defaultId: 0, cancelId: 0, noLink: true
    });
    if (decision.response !== 1) throw new Error('Cancelled');
    owner(event);
    if (profileSnapshot() !== expected) throw new Error('Setup profile changed during confirmation');
    await updateConfig(latest => {
      owner(event);
      if (profileSnapshot() !== expected) throw new Error('Setup profile changed before commit');
      return request.action === 'add' ? addSetupProfile(latest, request.name) :
        request.action === 'remove' ? removeSetupProfile(latest, request.id) :
          switchSetupProfile(latest, request.id);
    }, async () => {
      // The old Slot 1 consent and binding must not survive a profile switch.
      revokeSlotVaultGrants(1);
      try {
        if (request.action === 'remove') await setSecretWithFence(setupApiKeySlot(request.id), '', () => owner(event));
      } finally { await afterProfileCommit(); }
    });
    owner(event);
    return state();
  });

  handle('secret:setup:trusted-click', async (event, payload) => {
    const { value, profileId } = keyAction.parse(payload);
    const window = owner(event);
    const expected = profileSnapshot();
    if (profileId !== (getConfig().tunnel.profileId ?? 'default'))
      throw new Error('Setup profile changed; choose the key owner again');
    if (!(await isEncryptionAvailable())) throw new Error('Secure credential storage unavailable');
    const decision = await dialog.showMessageBox(window, {
      type: 'warning', title: mainText('Confirm'), message: mainText('Save'),
      detail: `Slot 1 · ${getConfig().tunnel.profileName ?? 'Default'} · ${value ? 'Replace saved API key' : 'Clear saved API key'}. The key value is not shown.`,
      buttons: [mainText('Cancel'), mainText('Save')], defaultId: 0, cancelId: 0, noLink: true
    });
    if (decision.response !== 1) throw new Error('Cancelled');
    let revoked = false;
    const assertCurrent = () => {
      owner(event);
      if (profileSnapshot() !== expected || profileId !== (getConfig().tunnel.profileId ?? 'default'))
        throw new Error('Setup profile changed before key commit');
      // Never let a prior grant reuse the old content after a key change.
      if (!revoked) { revokeSlotVaultGrants(1); revoked = true; }
    };
    await setSecretWithFence(setupApiKeySlot(profileId), value, assertCurrent);
    owner(event);
    return state();
  });

  /** Secondary key is never addressed by the legacy profile-global Setup key. */
  handle('slots:setupKey:trusted-click', async (event, payload) => {
    const request = z.object({ slot: z.union([z.literal(2), z.literal(3)]),
      profileId: z.string().min(1).max(64), value: z.string().max(500) }).strict().parse(payload);
    const window = owner(event);
    const epoch = markspanelAdmissionEpoch();
    const config = getConfig();
    const profileId = config.ui.slots?.[request.slot]?.setupProfileId;
    if (!profileId || profileId !== request.profileId ||
        config.ui.slots?.[request.slot]?.vaultResetPending ||
        profileId === (config.tunnel.profileId ?? 'default') ||
        !config.setupProfiles?.some(profile => profile.id === profileId) ||
        ([1, 2, 3] as const).some(slot => slot !== request.slot && config.ui.slots?.[slot]?.setupProfileId === profileId))
      throw new Error('Slot Setup changed during confirmation');
    const expected = secondaryVaultOwnerSnapshot(request.slot, profileId);
    if (!(await isEncryptionAvailable())) throw new Error('Secure credential storage unavailable');
    const decision = await dialog.showMessageBox(window, {
      type: 'warning', title: mainText('Confirm'), message: mainText('Save'),
      detail: `Slot ${request.slot} · ${request.value ? mainText('Save API key for this slot?') : mainText('Remove API key for this slot?')} ` +
        mainText('The API key value will not be shown.'),
      buttons: [mainText('Cancel'), mainText('Save')], defaultId: 0, cancelId: 0, noLink: true
    });
    if (decision.response !== 1) throw new Error('Cancelled');
    let fenced = false;
    const check = (): void => {
      owner(event);
      if (markspanelAdmissionEpoch() !== epoch ||
          secondaryVaultOwnerSnapshot(request.slot, profileId) !== expected)
        throw new Error('Slot Setup changed during confirmation');
      if (!fenced) { revokeSlotVaultGrants(request.slot); fenced = true; }
    };
    check();
    await setSecretWithFence(slotSetupApiKeyRef(request.slot, profileId), request.value, check);
    check();
    await afterSecondaryCredentialCommit(request.slot);
    // Never send the plaintext back; only a main-verified presence bit.
    return { slot: request.slot, profileId, saved: request.value.length > 0 };
  });

  handle('slots:pluginSecret:trusted-click', async (event, payload) => {
    const request = z.object({slot:z.union([z.literal(2),z.literal(3)]),
      profileId:z.string().min(1).max(64), pluginId:z.string().uuid(),
      field:z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]{0,100}$/),
      value:z.string().max(16384)}).strict().parse(payload);
    const window=owner(event);
    const epoch=markspanelAdmissionEpoch();
    const config=getConfig();
    const selected=config.ui.slots?.[request.slot];
    if (!selected || selected.vaultResetPending || selected.setupProfileId!==request.profileId ||
        request.profileId===(config.tunnel.profileId??'default') ||
        !config.setupProfiles?.some(profile=>profile.id===request.profileId) ||
        !selected.allowedPlugins?.includes(request.pluginId) ||
        ([1,2,3] as const).some(slot=>slot!==request.slot && config.ui.slots?.[slot]?.setupProfileId===request.profileId))
      throw new Error('Slot Setup changed during confirmation');
    const installed=pluginManager.snapshot().plugins.find(plugin=>plugin.id===request.pluginId && plugin.enabled);
    if (!installed || !new Set([...installed.credentialKeys,...(installed.fields??[])
      .filter(field=>field.secret).map(field=>field.key)]).has(request.field))
      throw new Error('Plugin credential field unavailable');
    const expected=secondaryVaultOwnerSnapshot(request.slot,request.profileId);
    const expectedPlugin = JSON.stringify([installed.credentialKeys, installed.fields, installed.enabled]);
    if (!(await isEncryptionAvailable())) throw new Error('Secure credential storage unavailable');
    const decision=await dialog.showMessageBox(window,{
      type:'warning',title:mainText('Confirm'), message:mainText('Save'),
      detail:`Slot ${request.slot} · ${installed.name.slice(0,80)} · `+
        (request.value?mainText('Save plugin secret for this slot?'):mainText('Remove plugin secret for this slot?'))+
        ' '+mainText('The secret value will not be shown.'),
      buttons:[mainText('Cancel'),mainText('Save')],defaultId:0,cancelId:0,noLink:true
    });
    if (decision.response!==1) throw new Error('Cancelled');
    let fenced=false;
    const check=():void=>{
      owner(event);
      if(markspanelAdmissionEpoch()!==epoch||
          secondaryVaultOwnerSnapshot(request.slot,request.profileId)!==expected ||
          !getConfig().ui.slots?.[request.slot]?.allowedPlugins?.includes(request.pluginId) ||
          !pluginManager.snapshot().plugins.some(plugin=>plugin.id===request.pluginId && plugin.enabled &&
            JSON.stringify([plugin.credentialKeys,plugin.fields,plugin.enabled])===expectedPlugin))
        throw new Error('Slot Setup changed during confirmation');
      if(!fenced){revokeSlotVaultGrants(request.slot);fenced=true;}
    };
    check();
    await setSecretWithFence(slotPluginSecretRef(request.slot,request.profileId,request.pluginId,request.field),
      request.value,check);
    check();
    await afterSecondaryCredentialCommit(request.slot);
    return {slot:request.slot,profileId:request.profileId,pluginId:request.pluginId,field:request.field,
      saved:request.value.length>0};
  });
}
