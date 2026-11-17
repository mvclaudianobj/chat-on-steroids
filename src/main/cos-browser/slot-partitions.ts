import { CHAT_SLOTS, type ChatSlot } from '../../shared/slots.js';

/**
 * Electron's persist: prefix is essential: reopening a slot uses only its
 * own Chromium storage, never the default session or another slot's jar.
 * Slot 1 MUST keep the historical partition; moving it would sign out users.
 */
export function cosPartitionForSlot(slot: ChatSlot): string {
  if (!CHAT_SLOTS.includes(slot)) throw new Error('Invalid built-in browser slot');
  return slot === 1 ? 'persist:cos-browser' : `persist:cos-browser-slot-${slot}`;
}

/** Chrome extension workers and page tabs use the same persistent partition.
 * The app toolbar has a separate, nonpersistent session in each host. */
export function cosToolbarPartitionForSlot(slot: ChatSlot): string {
  if (!CHAT_SLOTS.includes(slot)) throw new Error('Invalid built-in browser slot');
  return slot === 1 ? 'cos-browser-ui' : `cos-browser-ui-slot-${slot}`;
}

export function additionalCosSlot(slot: ChatSlot): boolean {
  return slot === 2 || slot === 3;
}
