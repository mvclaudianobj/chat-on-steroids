/**
 * Session-owned account slot routing.
 *
 * The backend responsible for durable slot configuration/SessionSummary is
 * deliberately injected by the store owner. This module owns NO second config
 * or account inference. Before the store is installed, only the legacy slot 1
 * exists; a missing slot 2/3 connection never borrows slot 1's browser.
 */
import { getConfig } from './config.js';
import { getSession } from './session/store.js';
import { CHAT_SLOTS, type ChatSlot, type SlotConfig, type SlotConnection } from '../shared/slots.js';
import { embeddedBrowserBindingMatches } from './cos-browser/slot-connection.js';
import { externalBrowserSlotConnected } from './external-browser-slot.js';

export interface SlotRoutingBackend {
  getSlotConfig(slot: ChatSlot): SlotConfig | null;
  slotOfSession(sessionId: string): Promise<ChatSlot | null>;
  /** Observed by the browser host/bridge, not inferred from profile labels. */
  connection(slot: ChatSlot): SlotConnection | null;
  /** Must durably assign the deterministic outbox B id BEFORE admission.
   * Implemented by the session-store owner; never a runtime/UI browser guess. */
  prepareRescueDestinationSlot?(sourceSessionId: string, destinationSessionId: string,
    slot: ChatSlot): Promise<boolean>;
}

let installed: SlotRoutingBackend | null = null;
export function installSlotRoutingBackend(backend: SlotRoutingBackend): void {
  installed = backend;
}
export function slotRoutingReady(): boolean { return installed !== null; }
/** The slot store must stage the deterministic B identity before New chat send;
 * otherwise a slot 2/3 rescue cannot be safely queued and stays blocked. */
export async function prepareRescueSlot(sourceId: string, destinationId: string,
  slot: ChatSlot): Promise<boolean> {
  if (!installed) return slot === 1;
  if (!installed.prepareRescueDestinationSlot) return false;
  return installed.prepareRescueDestinationSlot(sourceId, destinationId, slot);
}
export function resetSlotRoutingForTests(): void { installed = null; }
const valid = (slot: unknown): slot is ChatSlot => CHAT_SLOTS.some(value => value === slot);

/** Legacy absence of slot metadata means slot 1; an invalid explicit owner fails shut. */
export async function owningSlot(sessionId: string): Promise<ChatSlot | null> {
  if (!sessionId) return null;
  if (!installed) {
    // Use the canonical session store even before its typed slot accessor is
    // merged. No in-memory UI selection ever participates.
    const session = await getSession(sessionId).catch(() => null);
    if (!session) return null;
    const assigned = (session as typeof session & { slot?: unknown }).slot;
    return assigned === undefined ? 1 : valid(assigned) ? assigned : null;
  }
  try {
    const slot = await installed.slotOfSession(sessionId);
    return valid(slot) ? slot : null;
  } catch {
    return null;
  }
}

/** The browser choice belongs to the SESSION slot, never the selected UI tab. */
export function getSlotRoutingConfig(slot: ChatSlot): SlotConfig | null {
  if (!installed) {
    const ui = getConfig().ui;
    const slots = (ui as typeof ui & { slots?: Partial<Record<ChatSlot, SlotConfig>> }).slots;
    if (slots) {
      const configured = slots[slot];
      return configured?.slot === slot && (slot === 1 || configured.enabled === true) ? configured : null;
    }
    if (slot !== 1) return null;
    return {
      slot: 1, label: 'Slot 1', browser: ui.chatBrowser ?? 'cos',
      tabsToKeepOpen: ui.tabsToKeepOpen ?? null,
      closeIdleTabsMinutes: ui.closeIdleTabsMinutes === null ? null : ui.closeIdleTabsMinutes ?? 30,
      historyReadBudgetPerMinute: 3
    };
  }
  const config = installed.getSlotConfig(slot);
  return config?.slot === slot && (slot === 1 || config.enabled === true) ? config : null;
}

/** Read-only browser preference for an explicit, native-confirmed browser
 * open. Unlike tunnel/session routing, opening the isolated partition does
 * not enable the slot or admit MCP traffic, so a disabled slot may still open. */
export function getConfiguredSlotBrowserConfig(slot: 2 | 3): SlotConfig | null {
  if (installed) {
    const config = installed.getSlotConfig(slot);
    return config?.slot === slot ? config : null;
  }
  const config = getConfig().ui.slots?.[slot];
  return config?.slot === slot ? config : null;
}

/**
 * Browser IDs are observed opaque extension identities. profileId is NOT
 * browserId, and a slot label/selected browser is never ownership proof.
 * In legacy single-slot mode the existing selected-browser gate remains in
 * charge; a configured multi-slot installation must have a live unique proof.
 */
export function browserCarriesChatsInSlot(slot: ChatSlot, browserId: string | null): boolean {
  if (!browserId || !getSlotRoutingConfig(slot)) return false;
  // A configured embedded browser must be bound by that partition's native
  // worker IPC. A spoofed HTTP browserId alone is insufficient.
  const config = getSlotRoutingConfig(slot);
  if (installed && config?.browser === 'cos') {
    return embeddedBrowserBindingMatches(slot, browserId);
  }
  if (!installed) {
    // Once non-default profiles are configured, no browser may be guessed
    // using the global choice. A host must supply observed connection proof.
    const secondaryConfigured = ([2, 3] as const).some(candidate =>
      !!getSlotRoutingConfig(candidate)?.profileId);
    return slot === 1 && !secondaryConfigured;
  }
  const matches = CHAT_SLOTS.filter(candidate => {
    const row = installed!.connection(candidate);
    return row?.slot === candidate && row.state === 'connected' &&
      row.browserId === browserId && typeof row.seenAt === 'number' &&
      Date.now() - row.seenAt >= 0 && Date.now() - row.seenAt < 60_000;
  });
  return matches.length === 1 && matches[0] === slot;
}

/** A chat is carried only by its configured browser. External Chrome is never
 * promoted to chat ownership when the slot's primary browser is the embedded COS. */
/** Compatibility name for existing callers; all routing code should state chat custody explicitly. */
export const browserAllowedInSlot = browserCarriesChatsInSlot;

/** Navigation tools can use the paired external Chrome as an accessory without
 * granting it any chat, input, approval, repair, or continuation custody. */
export function browserServesToolsInSlot(slot: ChatSlot, browserId: string | null): boolean {
  if (browserCarriesChatsInSlot(slot, browserId)) return true;
  if (!browserId) return false;
  const config = getSlotRoutingConfig(slot);
  if (!config || config.browser !== 'cos' ||
      !externalBrowserSlotConnected(slot, browserId)) return false;
  return !CHAT_SLOTS.some(candidate => candidate !== slot &&
    (embeddedBrowserBindingMatches(candidate, browserId) || externalBrowserSlotConnected(candidate, browserId)));
}

export function slotOfObservedBrowser(browserId: string | null): ChatSlot | null {
  if (!installed) return 1; // Legacy tab-policy projection, not account ownership.
  if (!browserId) return null;
  const matches = CHAT_SLOTS.filter(slot => browserCarriesChatsInSlot(slot, browserId));
  return matches.length === 1 ? matches[0]! : null;
}

export function slotConnection(slot: ChatSlot): SlotConnection {
  if (!installed || !getSlotRoutingConfig(slot))
    return { slot, state: 'disconnected', browserId: null, seenAt: null };
  const row = installed.connection(slot);
  return row?.slot === slot && row.browserId && browserCarriesChatsInSlot(slot, row.browserId)
    ? row : { slot, state: 'disconnected', browserId: null, seenAt: null };
}
