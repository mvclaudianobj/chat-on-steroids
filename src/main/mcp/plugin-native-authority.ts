/** Production-only bridge from the native MCP admission gate to secondary
 * plugin operations. A bearer path, model argument or synthetic request id
 * cannot install a witness: kernel.ts marks the CallContext only AFTER its
 * asynchronous session/slot/native-browser/route admission succeeds.
 */
import { createHash, randomBytes } from 'node:crypto';
import { currentCall, type CallContext } from './call-context.js';
import { inboundSlotRoute, type InboundSlotRoute } from './inbound.js';
import { requestCorrelation } from '../session/correlation.js';
import { nativeSlotRequestProof } from '../slot-request-proof.js';
import { nativeEmbeddedSlotBinding, nativeEmbeddedSlotClaimProof } from '../cos-browser/slot-connection.js';
import { browserAllowedInSlot } from '../slot-routing.js';
import { getConfig } from '../config.js';
import { slotVaultGeneration } from '../marks-vault-approval.js';
import type { PluginSlotProof, NativePluginSlotVerification } from '../plugins/slot-policy.js';
import { installPluginSlotVerifier, installNativePluginSlotTestVerifier,
  installNativePluginSlotLeaseVerifier } from '../plugins/slot-policy.js';
import { verifyNativePluginSlot } from '../plugins/native-slot-verifier.js';
import { owningSlot } from '../slot-routing.js';

const admitted = new WeakSet<CallContext>();
const identitySalt = randomBytes(32);
interface Lease {
  receipt: NativePluginSlotVerification;
  route: Readonly<InboundSlotRoute>;
  browserId: string;
}
const receipts = new Map<string, Lease>();
const ingressListeners = new Set<(slot: 2 | 3) => void>();
type AttributedPluginIngress = {
  slot: 2 | 3; requestId: string; sessionId: string; conversationId: string; browserId: string;
  bindingId: string; bindingEpoch: number; setupProfileId: string; endpoint: string;
  route: Readonly<InboundSlotRoute>; identity: string; verifiedAt: number; expiresAt: number;
  policyEpoch: number; vaultGeneration: number;
};
const ingressReceipts = new Map<number, AttributedPluginIngress>();

/** Called only at the end of kernel's successful native gate. */
export function markPluginNativeCallAdmitted(context: CallContext): void {
  if (context.slotIdentity?.slot === 2 || context.slotIdentity?.slot === 3)
    admitted.add(context);
}

/** A Plugins-surface ingress is evidence only after its exact page request and
 * durable session slot agree with the native browser and listener generation. */
export async function noteAttributedPluginIngress(input: {
  slot: 2 | 3; requestId: string | null; route: Readonly<InboundSlotRoute> | undefined; at: number;
}): Promise<boolean> {
  const { slot, requestId, route, at } = input;
  if (!requestId || !route || route.slot !== slot || !route.setupProfileId || !route.isCurrent()) return false;
  const correlation = requestCorrelation(requestId);
  const native = nativeSlotRequestProof(requestId);
  if (!correlation?.sessionId || !correlation.conversationId || !native ||
      native.requestId !== requestId || native.sessionId !== correlation.sessionId ||
      native.conversationId !== correlation.conversationId || native.slot !== slot) return false;
  if (await owningSlot(correlation.sessionId) !== slot) return false;
  const current = requestCorrelation(requestId);
  const nativeNow = nativeSlotRequestProof(requestId);
  const binding = nativeEmbeddedSlotBinding(slot, native.browserId);
  const owner = getConfig().ui.slots?.[slot];
  if (!route.isCurrent() || current?.sessionId !== correlation.sessionId ||
      current.conversationId !== correlation.conversationId || nativeNow !== native ||
      !browserAllowedInSlot(slot, native.browserId) || !nativeEmbeddedSlotClaimProof(slot, native.browserId) || !binding ||
      binding.bindingId !== native.bindingId || binding.bindingEpoch !== native.bindingEpoch ||
      !owner?.enabled || owner.setupProfileId !== route.setupProfileId) return false;
  const now = Date.now();
  if (!Number.isFinite(at) || at > now || now - at > 2 * 60_000) return false;
  ingressReceipts.set(slot, {
    slot, requestId, sessionId: correlation.sessionId, conversationId: correlation.conversationId,
    browserId: native.browserId, bindingId: binding.bindingId, bindingEpoch: binding.bindingEpoch,
    setupProfileId: route.setupProfileId, endpoint: route.endpointGeneration, route,
    identity: createHash('sha256').update(identitySalt)
      .update(JSON.stringify(['plugin-ingress', slot, native.browserId, correlation.sessionId, route.endpointGeneration]))
      .digest('base64url'),
    verifiedAt: at, expiresAt: now + 2 * 60_000,
    policyEpoch: owner.pluginPolicyEpoch ?? 0, vaultGeneration: slotVaultGeneration(slot)
  });
  for (const listener of ingressListeners) {
    try { listener(slot); } catch { /* A UI projection cannot change ingress authority. */ }
  }
  return true;
}

export function onNativePluginWitnessChanged(listener: (slot: 2 | 3) => void): () => void {
  ingressListeners.add(listener);
  return () => ingressListeners.delete(listener);
}

function witnessed(proof: PluginSlotProof): { route: Readonly<InboundSlotRoute>; browserId: string;
  requestId: string; sessionId: string; conversationId: string } | null {
  const context = currentCall();
  if (!context || !admitted.has(context) || (proof.slot !== 2 && proof.slot !== 3)) return null;
  const route = inboundSlotRoute();
  const identity = context.slotIdentity;
  const { requestId, sessionId, conversationId, setupProfileId } = context.caller;
  if (!route || !route.isCurrent() || route.slot !== proof.slot ||
      route.setupProfileId !== proof.setupProfileId || setupProfileId !== proof.setupProfileId ||
      identity?.slot !== proof.slot || identity.bindingId !== proof.bindingId ||
      identity.bindingEpoch !== proof.bindingEpoch || identity.endpoint !== proof.endpoint ||
      proof.connectionGeneration !== proof.endpoint ||
      !requestId || !sessionId || !conversationId) return null;
  const correlation = requestCorrelation(requestId);
  const native = nativeSlotRequestProof(requestId);
  if (!correlation || !native || correlation.sessionId !== sessionId ||
      correlation.conversationId !== conversationId || native.requestId !== requestId ||
      native.sessionId !== sessionId || native.conversationId !== conversationId ||
      native.slot !== proof.slot || native.bindingId !== proof.bindingId ||
      native.bindingEpoch !== proof.bindingEpoch ||
      !browserAllowedInSlot(proof.slot, native.browserId)) return null;
  const browser = nativeEmbeddedSlotBinding(proof.slot, native.browserId);
  if (!browser || browser.bindingId !== proof.bindingId ||
      browser.bindingEpoch !== proof.bindingEpoch) return null;
  return { route, browserId: native.browserId, requestId, sessionId, conversationId };
}

/** Registered by the real MCP-server bootstrap, never installed by a tool. */
export function verifyNativePluginSlotCall(proof: PluginSlotProof): boolean {
  return witnessed(proof) !== null;
}

/** A successful, native-proven plugin call constitutes plugin-use evidence.
 * It does NOT prove the ChatGPT account's login, which needs separate proof. */
export function issueNativePluginSlotReceipt(proof: PluginSlotProof): NativePluginSlotVerification | null {
  const evidence = witnessed(proof);
  if (!evidence) return null;
  const now = Date.now();
  const receipt: NativePluginSlotVerification = Object.freeze({
    proof: Object.freeze({ ...proof }),
    identity: createHash('sha256').update(identitySalt)
      .update(JSON.stringify([proof.slot, evidence.browserId, evidence.sessionId]))
      .digest('base64url'),
    pluginPolicyEpoch: getConfig().ui.slots?.[proof.slot]?.pluginPolicyEpoch ?? 0,
    vaultGeneration: slotVaultGeneration(proof.slot),
    requestId: evidence.requestId,
    sessionId: evidence.sessionId,
    conversationId: evidence.conversationId,
    verifiedAt: now,
    expiresAt: now + 2 * 60_000
  });
  if (receipts.size >= 512) {
    for (const [key, entry] of receipts) {
      if (entry.receipt.expiresAt <= now || !entry.route.isCurrent()) receipts.delete(key);
    }
    if (receipts.size >= 512) receipts.delete(receipts.keys().next().value!);
  }
  receipts.set(evidence.requestId, { receipt, route: evidence.route, browserId: evidence.browserId });
  return receipt;
}

/** Read-only verification survives the end of the request but never a route,
 * binding, account-profile, vault epoch or time change. */
export function currentNativePluginReceipt(receipt: NativePluginSlotVerification): boolean {
  const lease = receipts.get(receipt.requestId);
  if (!lease || !lease.route.isCurrent() || lease.receipt.expiresAt <= Date.now() ||
      JSON.stringify(lease.receipt) !== JSON.stringify(receipt)) return false;
  const { proof } = receipt;
  if (lease.route.slot !== proof.slot || lease.route.setupProfileId !== proof.setupProfileId ||
      lease.route.endpointGeneration !== proof.endpoint ||
      !browserAllowedInSlot(proof.slot, lease.browserId)) return false;
  const binding = nativeEmbeddedSlotBinding(proof.slot, lease.browserId);
  const correlation = requestCorrelation(receipt.requestId);
  const native = nativeSlotRequestProof(receipt.requestId);
  return !!binding && !!nativeEmbeddedSlotClaimProof(proof.slot, lease.browserId) &&
    binding.bindingId === proof.bindingId &&
    binding.bindingEpoch === proof.bindingEpoch &&
    correlation?.sessionId === receipt.sessionId &&
    correlation.conversationId === receipt.conversationId &&
    native?.sessionId === receipt.sessionId && native.conversationId === receipt.conversationId &&
    native.slot === proof.slot && native.browserId === lease.browserId &&
    native.bindingId === proof.bindingId && native.bindingEpoch === proof.bindingEpoch;
}

/** Read-only identity of the genuinely executed plugin request. The login
 * receipt comes independently from the Electron browser partition; a plugin
 * call can NEVER manufacture evidence of a signed-in ChatGPT account. */
export function nativePluginWitnessForSlot(slot: 2 | 3): Readonly<{
  browserId: string; bindingId: string; bindingEpoch: number;
  setupProfileId: string; endpoint: string; identity: string; verifiedAt: number; expiresAt: number
}> | null {
  for (const lease of [...receipts.values()].reverse()) {
    const { receipt } = lease;
    if (receipt.proof.slot !== slot || !currentNativePluginReceipt(receipt)) continue;
    return { browserId: lease.browserId, bindingId: receipt.proof.bindingId,
      bindingEpoch: receipt.proof.bindingEpoch, setupProfileId: receipt.proof.setupProfileId,
      endpoint: receipt.proof.endpoint, identity: receipt.identity,
      verifiedAt: receipt.verifiedAt, expiresAt: receipt.expiresAt };
  }
  const ingress = ingressReceipts.get(slot);
  if (ingress && ingress.route.isCurrent() && ingress.expiresAt > Date.now() &&
      requestCorrelation(ingress.requestId)?.sessionId === ingress.sessionId &&
      requestCorrelation(ingress.requestId)?.conversationId === ingress.conversationId &&
      nativeSlotRequestProof(ingress.requestId)?.slot === slot &&
      nativeSlotRequestProof(ingress.requestId)?.browserId === ingress.browserId &&
      browserAllowedInSlot(slot, ingress.browserId) &&
      !!nativeEmbeddedSlotClaimProof(slot, ingress.browserId) &&
      nativeEmbeddedSlotBinding(slot, ingress.browserId)?.bindingId === ingress.bindingId &&
      nativeEmbeddedSlotBinding(slot, ingress.browserId)?.bindingEpoch === ingress.bindingEpoch &&
      getConfig().ui.slots?.[slot]?.setupProfileId === ingress.setupProfileId &&
      (getConfig().ui.slots?.[slot]?.pluginPolicyEpoch ?? 0) === ingress.policyEpoch &&
      slotVaultGeneration(slot) === ingress.vaultGeneration)
    return { browserId: ingress.browserId, bindingId: ingress.bindingId,
      bindingEpoch: ingress.bindingEpoch, setupProfileId: ingress.setupProfileId,
      endpoint: ingress.endpoint, identity: ingress.identity,
      verifiedAt: ingress.verifiedAt, expiresAt: ingress.expiresAt };
  return null;
}

export function verifyIssuedNativePluginReceipt(receipt: NativePluginSlotVerification): boolean {
  return currentNativePluginReceipt(receipt) && witnessed(receipt.proof) !== null;
}

/** Invoked only from startMcpServer(); the verifier is not a test fixture. */
export function installPluginMcpNativeAuthority(): void {
  // The two independent owners are conjunctive, never last-writer-wins:
  // Steve's native session revision/binding + Edith's admitted MCP route.
  installPluginSlotVerifier(proof => verifyNativePluginSlot(proof) && verifyNativePluginSlotCall(proof));
  installNativePluginSlotTestVerifier(verifyIssuedNativePluginReceipt);
  installNativePluginSlotLeaseVerifier(currentNativePluginReceipt);
}
