/** Native browser identity shared by embedded partitions and explicitly paired
 * external Companion profiles. Slot selection and model arguments are never authority. */
import { slotAllowsExternalBrowser, type ChatSlot } from '../shared/slots.js';
import { getSlotRoutingConfig } from './slot-routing.js';
import { nativeEmbeddedSlotBinding, nativeEmbeddedSlotClaimProof } from './cos-browser/slot-connection.js';
import { externalBrowserSlotBinding, externalBrowserSlotBindingMatches } from './external-browser-slot.js';

export function nativeSlotBrowserBinding(slot: ChatSlot, browserId: string | null): Readonly<{
  slot: ChatSlot; browserId: string; bindingId: string; bindingEpoch: number
}> | null {
  const browser = getSlotRoutingConfig(slot)?.browser;
  if (browser === 'cos') return nativeEmbeddedSlotBinding(slot, browserId) ??
    (slotAllowsExternalBrowser(getSlotRoutingConfig(slot)) ? externalBrowserSlotBinding(slot, browserId) : null);
  if (!browser) return null;
  return externalBrowserSlotBinding(slot, browserId);
}

export function nativeSlotBrowserBindingMatches(slot: ChatSlot, browserId: string | null,
  bindingId: string | null, bindingEpoch: number | null): boolean {
  const browser = getSlotRoutingConfig(slot)?.browser;
  if (browser === 'cos') {
    const binding = nativeEmbeddedSlotBinding(slot, browserId);
    if (binding && binding.bindingId === bindingId && binding.bindingEpoch === bindingEpoch) return true;
    return slotAllowsExternalBrowser(getSlotRoutingConfig(slot)) &&
      externalBrowserSlotBindingMatches(slot, browserId, bindingId, bindingEpoch);
  }
  return !!browser && externalBrowserSlotBindingMatches(slot, browserId, bindingId, bindingEpoch);
}

export function nativeSlotBrowserClaimProofMatches(slot: ChatSlot, browserId: string | null): boolean {
  const browser = getSlotRoutingConfig(slot)?.browser;
  if (browser === 'cos') return nativeEmbeddedSlotClaimProof(slot, browserId) !== null ||
    (slotAllowsExternalBrowser(getSlotRoutingConfig(slot)) && nativeSlotBrowserBinding(slot, browserId) !== null);
  return !!browser && nativeSlotBrowserBinding(slot, browserId) !== null;
}
