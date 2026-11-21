/** Main-owned slot/browser observation boundary. Browser identities are opaque
 * extension installation IDs, NOT a ChatGPT account or a profile label.
 *
 * The B routing backend resolves a browser after its connection handshake;
 * client /status bodies never choose a slot.
 */
import { getConfig } from './config.js';
import { slotRoutingReady, slotOfObservedBrowser } from './slot-routing.js';
import type { ChatSlot } from '../shared/slots.js';

export function observedSlotForTabPolicy(browserId: string | null): ChatSlot | null {
  if (slotRoutingReady()) return slotOfObservedBrowser(browserId);
  // Legacy slot-1 bridge. As soon as any other slot owns an explicit profile,
  // the old global browser preference is insufficient authority for ANY tab.
  const slots = getConfig().ui.slots;
  return slots?.[2]?.profileId || slots?.[3]?.profileId ? null : 1;
}

/** The old, single-slot browser host can observe transient worker/helper tabs
 * before they have a SessionSummary. Preserve that path only while no multi-slot
 * connection resolver or secondary profile has been established. */
export function legacySingleSlotTabPolicy(): boolean {
  return !slotRoutingReady() && !getConfig().ui.slots?.[2]?.profileId &&
    !getConfig().ui.slots?.[3]?.profileId;
}

/** Exact owner of an already mapped conversation, or null if ambiguous. */
export function visibleConversationsForSlot(
  rows: readonly { conversationId?: string | null; slot?: ChatSlot | null;
    committedResumeHandoffBySource?: Record<string, unknown> }[],
  visible: ReadonlySet<string>, slot: ChatSlot | null,
  supersededSources: ReadonlySet<string> = new Set()
): Set<string> {
  if (slot === null) return new Set();
  const seen = new Map<string, ChatSlot | null>();
  for (const row of rows) {
    const candidate = row.slot === undefined ? 1 : row.slot;
    const owned = new Set<string>();
    if (row.conversationId) owned.add(row.conversationId);
    for (const source of Object.keys(row.committedResumeHandoffBySource ?? {}))
      if (supersededSources.has(source)) owned.add(source);
    for (const id of owned) {
      if (!visible.has(id)) continue;
      const prior = seen.get(id);
      if (prior !== undefined && prior !== candidate) seen.set(id, null);
      else if (prior === undefined) seen.set(id, candidate);
    }
  }
  return new Set([...seen].filter(([, owner]) => owner === slot).map(([id]) => id));
}
