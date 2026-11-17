import type { Config } from '../../shared/types.js';
import type { ChatSlot } from '../../shared/slots.js';
import { slotVaultGeneration } from '../marks-vault-approval.js';

/** Internal-only witness supplied by the native F2 admission layer, never tool arguments. */
export interface PluginSlotProof {
  slot: ChatSlot;
  setupProfileId: string;
  bindingId: string;
  bindingEpoch: number;
  /** Main-owned lifecycle generation: the current opaque MCP endpoint generation
   * is sufficient when the slot runtime has not separately supplied its counter. */
  connectionGeneration: number | string;
  endpoint: string;
}

/** Main-only native test receipt; never constructed from tool arguments or a
 * successful tunnel probe. The owner must first correlate the actual provider
 * request with the native session and frozen endpoint generation. */
export interface NativePluginSlotVerification {
  readonly proof: Readonly<PluginSlotProof>;
  /** Opaque, non-secret account identity from native session evidence. */
  readonly identity: string;
  readonly pluginPolicyEpoch: number;
  readonly vaultGeneration: number;
  readonly requestId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly verifiedAt: number;
  readonly expiresAt: number;
}

/** The native bridge installs the independent request/session witness for a
 * positive test. Without it, a receipt containing plausible IDs is not proof. */
let verifyNativePluginTest: ((receipt: NativePluginSlotVerification) => boolean) | null = null;
let verifyNativePluginLease: ((receipt: NativePluginSlotVerification) => boolean) | null = null;
export function installNativePluginSlotTestVerifier(
  verifier: ((receipt: NativePluginSlotVerification) => boolean) | null): void {
  verifyNativePluginTest = verifier;
}
/** Read-side lease checker: past success is not current authority after a
 * route, profile, browser-binding or native-session change. */
export function installNativePluginSlotLeaseVerifier(
  verifier: ((receipt: NativePluginSlotVerification) => boolean) | null): void {
  verifyNativePluginLease = verifier;
}

export function nativePluginSlotVerificationAdmitted(config: Config, proof: PluginSlotProof,
  receipt: NativePluginSlotVerification): boolean {
  if (!currentPluginSlotVerification(config, proof, receipt) || !verifyNativePluginTest) return false;
  try { return verifyNativePluginTest(receipt) === true; }
  catch { return false; }
}

/** No permanent verified flag: only an exact current identity, generation and
 * time-bounded native receipt can produce this projection. */
export function currentPluginSlotVerification(config: Config, proof: PluginSlotProof | null,
  receipt: NativePluginSlotVerification | null, now = Date.now()): boolean {
  if (!proof || !receipt || (proof.slot !== 2 && proof.slot !== 3) ||
      !verifyNativePluginLease || !verifyNativePluginLease(receipt) ||
      config.ui.slots?.[proof.slot]?.enabled !== true ||
      config.ui.slots[proof.slot].vaultResetPending === true ||
      config.ui.slots[proof.slot].setupProfileId !== proof.setupProfileId ||
      receipt.proof.slot !== proof.slot ||
      receipt.proof.setupProfileId !== proof.setupProfileId ||
      receipt.proof.bindingId !== proof.bindingId ||
      receipt.proof.bindingEpoch !== proof.bindingEpoch ||
      receipt.proof.connectionGeneration !== proof.connectionGeneration ||
      receipt.proof.endpoint !== proof.endpoint ||
      receipt.pluginPolicyEpoch !== (config.ui.slots?.[proof.slot]?.pluginPolicyEpoch ?? 0) ||
      receipt.vaultGeneration !== slotVaultGeneration(proof.slot) ||
      !/^[a-zA-Z0-9_-]{16,128}$/.test(receipt.identity) ||
      !receipt.requestId || !receipt.sessionId || !receipt.conversationId ||
      !Number.isSafeInteger(receipt.verifiedAt) || !Number.isSafeInteger(receipt.expiresAt) ||
      receipt.verifiedAt > now || receipt.expiresAt <= now ||
      receipt.expiresAt <= receipt.verifiedAt ||
      receipt.expiresAt - receipt.verifiedAt > 5 * 60_000)
    return false;
  return true;
}

/** F2 installs a verifier for its own native binding/endpoint generation.
 * Without it secondary-account plugin calls remain unavailable. */
let verifyNative: ((proof: PluginSlotProof) => boolean) | null = null;
export function installPluginSlotVerifier(verify: ((proof: PluginSlotProof) => boolean) | null): void {
  verifyNative = verify;
}

/** Rechecked on each dispatch, after awaits, and when projecting native verification. */
export function slotPluginIdentityAdmission(config: Config, proof: PluginSlotProof | null): string | null {
  const slots = config.ui.slots;
  // Old one-account installs have no slots object. That compatibility path is
  // Slot 1 only; an injected secondary identity must never inherit it.
  if (!slots) return proof?.slot === 2 || proof?.slot === 3
    ? 'PLUGIN_SLOT_DISABLED' : null;
  const multi = ([2, 3] as const).some(slot => slots[slot].enabled === true);
  // Preserve the established Slot 1 connector on the legacy one-account install,
  // but never inherit it after a secondary account has been activated.
  if (!multi && !proof) {
    // Existing single-account installations have no native per-slot witness.
    // A CEO-created Slot 1 allowlist must still take effect without turning off
    // every legacy plugin while secondary slots remain disabled.
    return null;
  }
  if (!proof || !verifyNative) return 'PLUGIN_SLOT_PROOF_REQUIRED';
  try {
    if (!verifyNative(proof)) return 'PLUGIN_SLOT_PROOF_REQUIRED';
  } catch {
    // Native verification can be revoked or torn down during endpoint shutdown.
    return 'PLUGIN_SLOT_PROOF_REQUIRED';
  }
  const choice = slots[proof.slot];
  if (!choice || (proof.slot !== 1 && choice.enabled !== true)) return 'PLUGIN_SLOT_DISABLED';
  if (choice.vaultResetPending) return 'PLUGIN_SLOT_VAULT_RESET_PENDING';
  if (!proof.bindingId || !Number.isSafeInteger(proof.bindingEpoch) || proof.bindingEpoch < 0 ||
      !(typeof proof.connectionGeneration === 'string'
        ? /^[a-f0-9]{32}$/.test(proof.connectionGeneration)
        : Number.isSafeInteger(proof.connectionGeneration) && proof.connectionGeneration >= 0) ||
      !proof.endpoint || !proof.setupProfileId) return 'PLUGIN_SLOT_PROOF_REQUIRED';
  const selected = choice.setupProfileId ?? (proof.slot === 1 ? config.tunnel.profileId ?? 'default' : null);
  if (selected !== proof.setupProfileId) return 'PLUGIN_SLOT_PROFILE_MISMATCH';
  return null;
}

export function slotPluginAdmission(config: Config, proof: PluginSlotProof | null, pluginId: string): string | null {
  const blocked = slotPluginIdentityAdmission(config, proof);
  if (blocked) return blocked;
  const slots = config.ui.slots;
  if (!slots) return null; // Only legacy Slot 1 reaches this branch.
  if (!proof) {
    const legacy = slots[1].allowedPlugins;
    return legacy && !legacy.includes(pluginId) ? 'PLUGIN_SLOT_PERMISSION_DENIED' : null;
  }
  const choice = slots[proof.slot];
  if (!choice) return 'PLUGIN_SLOT_DISABLED';
  if (choice.allowedPlugins ? !choice.allowedPlugins.includes(pluginId) : proof.slot !== 1)
    return 'PLUGIN_SLOT_PERMISSION_DENIED';
  return null;
}
