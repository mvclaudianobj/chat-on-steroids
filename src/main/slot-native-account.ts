/** Main-owned, non-secret sign-in observations for a specific native browser.
 * A bearer route, plugin result or model field may never create one. Only a
 * running Electron partition's host installs its read-side cookie-name probe.
 */
import { createHash, randomBytes } from 'node:crypto';
import { nativeEmbeddedSlotBinding, nativeEmbeddedSlotClaimProof } from './cos-browser/slot-connection.js';
import { getConfig } from './config.js';
import { slotVaultGeneration } from './marks-vault-approval.js';
import { markspanelAccessBlocked, markspanelAdmissionEpoch } from './markspanel-auth.js';

type SecondarySlot = 2 | 3;
interface InternalAccountReceipt {
  slot: SecondarySlot; browserId: string; bindingId: string; bindingEpoch: number;
  setupProfileId: string; policyEpoch: number; vaultEpoch: number; authEpoch: number;
  identity: string; verifiedAt: number; expiresAt: number;
}
const salt = randomBytes(32);
const receipts = new Map<SecondarySlot, InternalAccountReceipt>();
const probes = new Map<SecondarySlot, () => Promise<void>>();
const signInObservations = new Map<SecondarySlot, {
  browserId: string; bindingId: string; bindingEpoch: number; setupProfileId: string;
  policyEpoch: number; authEpoch: number; signedIn: boolean; observedAt: number;
}>();
const TTL = 120_000;

export function installEmbeddedSlotSignInProbe(slot: SecondarySlot, probe: (() => Promise<void>) | null): void {
  if (probe) probes.set(slot, probe);
  else { probes.delete(slot); receipts.delete(slot); signInObservations.delete(slot); }
}

/** Called by the actual Electron partition host AFTER looking up only cookie
 * names, never cookie values, and matching the partition's native binding. */
export function observeEmbeddedSlotSignIn(slot: SecondarySlot, browserId: string | null,
  signedIn: boolean): void {
  const binding = nativeEmbeddedSlotBinding(slot, browserId);
  const config = getConfig();
  const owner = config.ui.slots?.[slot];
  if (binding && nativeEmbeddedSlotClaimProof(slot, browserId) && owner?.setupProfileId &&
      !owner.vaultResetPending && !markspanelAccessBlocked()) {
    signInObservations.set(slot, {
      browserId: binding.browserId, bindingId: binding.bindingId, bindingEpoch: binding.bindingEpoch,
      setupProfileId: owner.setupProfileId, policyEpoch: owner.pluginPolicyEpoch ?? 0,
      authEpoch: markspanelAdmissionEpoch(), signedIn, observedAt: Date.now()
    });
  } else signInObservations.delete(slot);
  if (!signedIn || !binding || !nativeEmbeddedSlotClaimProof(slot, browserId) ||
      !owner?.enabled || !owner.setupProfileId ||
      owner.vaultResetPending || markspanelAccessBlocked()) {
    receipts.delete(slot);
    return;
  }
  const previous = receipts.get(slot);
  const same = previous?.browserId === browserId && previous.bindingId === binding.bindingId &&
    previous.bindingEpoch === binding.bindingEpoch && previous.setupProfileId === owner.setupProfileId &&
    previous.policyEpoch === (owner.pluginPolicyEpoch ?? 0) &&
    previous.vaultEpoch === slotVaultGeneration(slot) &&
    previous.authEpoch === markspanelAdmissionEpoch();
  const now = Date.now();
  receipts.set(slot, {
    slot, browserId: browserId!, bindingId: binding.bindingId, bindingEpoch: binding.bindingEpoch,
    setupProfileId: owner.setupProfileId, policyEpoch: owner.pluginPolicyEpoch ?? 0,
    vaultEpoch: slotVaultGeneration(slot), authEpoch: markspanelAdmissionEpoch(),
    identity: same ? previous!.identity : createHash('sha256').update(salt)
      .update(JSON.stringify([slot, browserId, binding.bindingId, binding.bindingEpoch, now]))
      .digest('base64url'),
    verifiedAt: now, expiresAt: now + TTL
  });
}

/** Whether the exact running native partition was observed with a ChatGPT
 * session cookie. Null means no current observation; this is not account proof. */
export function currentNativeSlotSignInState(slot: SecondarySlot): boolean | null {
  const observed = signInObservations.get(slot);
  if (!observed) return null;
  const owner = getConfig().ui.slots?.[slot];
  const binding = nativeEmbeddedSlotBinding(slot, observed.browserId);
  if (!binding || !nativeEmbeddedSlotClaimProof(slot, observed.browserId) ||
      binding.bindingId !== observed.bindingId || binding.bindingEpoch !== observed.bindingEpoch ||
      !owner?.setupProfileId || owner.vaultResetPending || owner.setupProfileId !== observed.setupProfileId ||
      (owner.pluginPolicyEpoch ?? 0) !== observed.policyEpoch ||
      markspanelAccessBlocked() || markspanelAdmissionEpoch() !== observed.authEpoch ||
      Date.now() - observed.observedAt > TTL || Date.now() < observed.observedAt) {
    signInObservations.delete(slot);
    return null;
  }
  return observed.signedIn;
}

/** A failed cookie probe is unknown, never evidence that the previous session is still present. */
export function clearEmbeddedSlotSignInObservation(slot: SecondarySlot): void {
  signInObservations.delete(slot);
}

export async function probeNativeSlotAccount(slot: SecondarySlot): Promise<void> {
  const probe = probes.get(slot);
  if (probe) {
    try { await probe(); } catch { receipts.delete(slot); clearEmbeddedSlotSignInObservation(slot); }
  }
}

export function currentNativeSlotAccount(slot: SecondarySlot): Readonly<InternalAccountReceipt> | null {
  const receipt = receipts.get(slot);
  if (!receipt) return null;
  const owner = getConfig().ui.slots?.[slot];
  const binding = nativeEmbeddedSlotBinding(slot, receipt.browserId);
  if (!binding || !nativeEmbeddedSlotClaimProof(slot, receipt.browserId) ||
      binding.bindingId !== receipt.bindingId ||
      binding.bindingEpoch !== receipt.bindingEpoch ||
      owner?.enabled !== true || owner.vaultResetPending ||
      owner.setupProfileId !== receipt.setupProfileId ||
      (owner.pluginPolicyEpoch ?? 0) !== receipt.policyEpoch ||
      slotVaultGeneration(slot) !== receipt.vaultEpoch ||
      markspanelAccessBlocked() || markspanelAdmissionEpoch() !== receipt.authEpoch ||
      receipt.expiresAt <= Date.now()) {
    receipts.delete(slot);
    return null;
  }
  return receipt;
}

export function clearNativeSlotAccount(slot: SecondarySlot): void { receipts.delete(slot); }
