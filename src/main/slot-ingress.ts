import type { SurfaceId } from './mcp/surfaces.js';
import type { ChatSlot } from '../shared/slots.js';
import type { InboundSlotRoute } from './mcp/inbound.js';

export type SlotIngress = { slot: ChatSlot; surface: SurfaceId; at: number; requestId: string | null;
  route?: Readonly<InboundSlotRoute> };
const last = new Map<string, number>();
const listeners = new Set<(ingress: SlotIngress) => void>();
const key = (slot: ChatSlot, surface: SurfaceId): string => `${slot}:${surface}`;

/** Record only validated MCP requests that reached the local listener. */
export function noteSlotIngress(slot: ChatSlot, surface: SurfaceId, at = Date.now(), requestId: string | null = null,
  route?: Readonly<InboundSlotRoute>): void {
  last.set(key(slot, surface), at);
  const ingress = { slot, surface, at, requestId, ...(route ? { route } : {}) };
  for (const listener of listeners) listener(ingress);
}

export function lastSlotIngressAt(slot: ChatSlot, surface: SurfaceId): number | null {
  return last.get(key(slot, surface)) ?? null;
}

export function clearSlotIngress(slot: ChatSlot): void {
  for (const surface of ['core', 'desktop', 'plugins'] as const) last.delete(key(slot, surface));
}

export function onSlotIngress(listener: (ingress: SlotIngress) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
