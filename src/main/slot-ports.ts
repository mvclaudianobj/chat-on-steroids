import type { Config } from '../shared/types.js';
import { slotAllowsExternalBrowser, type SlotConfig } from '../shared/slots.js';
import { BROWSER_BRIDGE_AUTO_PORTS } from '../shared/browser-bridge.js';

export type SecondarySlot = 2 | 3;
export type SlotPortKind = 'bridgePort' | 'mcpPort';

const RANGES: Record<SlotPortKind, readonly [number, number]> = {
  bridgePort: [48_760, 48_779],
  mcpPort: [49_760, 49_779]
};

export function defaultSecondarySlotPorts(slot: SecondarySlot): Pick<SlotConfig, SlotPortKind> {
  return { bridgePort: 8765 + slot - 1, mcpPort: 49_760 + slot - 2 };
}

export function externalBrowserBridgePort(slot: 1 | SecondarySlot): number {
  return 8765 + slot - 1;
}

/** Preferred first, then a bounded slot-owned range; never scan to an OS-assigned port. */
export function secondarySlotPortCandidates(config: Config, slot: SecondarySlot,
  kind: SlotPortKind): number[] {
  const own = config.ui.slots?.[slot];
  // External extension profiles deliberately use one discoverable port per slot.
  // If it is occupied, startup must report that conflict instead of advertising a
  // slot the extension cannot reach or silently moving to a private fallback port.
  if (kind === 'bridgePort' && slotAllowsExternalBrowser(own)) return [externalBrowserBridgePort(slot)];
  const preferred = own?.[kind] ?? defaultSecondarySlotPorts(slot)[kind];
  // The primary Auto listener binds before a secondary listener and rejects
  // collisions at listen(); keep the documented adjacent defaults available.
  // MCP and bridge listeners still use distinct ranges.
  const occupied = new Set<number>(kind === 'bridgePort' ? [] : BROWSER_BRIDGE_AUTO_PORTS);
  const configuredPrimary = config.ui.browserBridgePort;
  if (typeof configuredPrimary === 'number') occupied.add(configuredPrimary);
  for (const candidate of [2, 3] as const) {
    const row = config.ui.slots?.[candidate];
    if (!row) continue;
    for (const field of ['bridgePort', 'mcpPort'] as const) {
      if (typeof row[field] === 'number' && (candidate !== slot || field !== kind))
        occupied.add(row[field]!);
    }
  }
  const [first, last] = RANGES[kind];
  return [preferred, ...Array.from({ length: last - first + 1 }, (_, index) => first + index)]
    .filter((candidate, index, all): candidate is number => typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 1024 &&
      candidate <= 65_535 && !occupied.has(candidate) && all.indexOf(candidate) === index);
}

