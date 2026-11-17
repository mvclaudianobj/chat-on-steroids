/** Production source of the plugin F3 native slot witness. Plugin tools never
 * trust a model argument, selected UI tab, tunnel token or Setup name alone. */
import { getConfig } from '../config.js';
import { currentCall } from '../mcp/call-context.js';
import { inboundSlotRoute } from '../mcp/inbound.js';
import { nativeSlotRequestProof } from '../slot-request-proof.js';
import { requestCorrelation } from '../session/correlation.js';
import { nativeEmbeddedSlotBinding, nativeEmbeddedSlotClaimProof } from '../cos-browser/slot-connection.js';
import { sessionSlotAuthorityRevision } from '../session/store.js';
import { browserAllowedInSlot } from '../slot-routing.js';
import type { PluginSlotProof } from './slot-policy.js';

export function verifyNativePluginSlot(proof: PluginSlotProof): boolean {
  const ctx = currentCall();
  const identity = ctx?.slotIdentity;
  const requestId = ctx?.caller.requestId;
  const native = nativeSlotRequestProof(requestId);
  const correlated = requestCorrelation(requestId);
  if (!ctx || !identity || !native || !correlated ||
      ctx.slotAuthorityRevision === undefined ||
      sessionSlotAuthorityRevision(ctx.caller.sessionId ?? null) !== ctx.slotAuthorityRevision ||
      identity.slot !== proof.slot || identity.bindingId !== proof.bindingId ||
      identity.bindingEpoch !== proof.bindingEpoch || identity.endpoint !== proof.endpoint ||
      ctx.caller.setupProfileId !== proof.setupProfileId ||
      ctx.caller.sessionId !== native.sessionId || ctx.caller.conversationId !== native.conversationId ||
      native.requestId !== requestId || native.slot !== proof.slot ||
      native.bindingId !== proof.bindingId || native.bindingEpoch !== proof.bindingEpoch ||
      correlated.sessionId !== native.sessionId || correlated.conversationId !== native.conversationId ||
      !browserAllowedInSlot(proof.slot, native.browserId)) return false;

  const choice = getConfig().ui.slots?.[proof.slot];
  const activeSetup = choice?.setupProfileId ?? (proof.slot === 1 ? getConfig().tunnel.profileId ?? 'default' : null);
  if (activeSetup !== proof.setupProfileId || choice?.vaultResetPending ||
      (proof.slot !== 1 && choice?.enabled !== true)) return false;
  const binding = nativeEmbeddedSlotBinding(proof.slot, native.browserId);
  if (!binding || !nativeEmbeddedSlotClaimProof(proof.slot, native.browserId) ||
      binding.bindingId !== proof.bindingId ||
      binding.bindingEpoch !== proof.bindingEpoch) return false;

  // A secondary plugin call requires a route belonging to that exact native
  // endpoint generation. An inherited Slot 1 context may not impersonate it.
  const route = inboundSlotRoute();
  if (proof.slot !== 1 && (!route || route.slot !== proof.slot ||
      route.setupProfileId !== proof.setupProfileId ||
      route.endpointGeneration !== proof.endpoint || !route.isCurrent())) return false;
  if (route && (route.slot !== proof.slot || !route.isCurrent() ||
      route.endpointGeneration !== proof.endpoint)) return false;
  return true;
}

// The ONLY production registration is installPluginMcpNativeAuthority() in the
// MCP server bootstrap. This module supplies its independent check but must
// never replace the other verifier at startup or on listener reconnect.
