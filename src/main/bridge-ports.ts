import { BROWSER_BRIDGE_AUTO_PORTS, BROWSER_BRIDGE_FALLBACK_PORTS, BROWSER_BRIDGE_PORTS, type BrowserBridgePort } from '../shared/browser-bridge.js';
import type { Config } from '../shared/types.js';

/**
 * Auto's order for a `npm run dev` profile (dev-profile.ts): the first fallback range before the
 * primary one, so an installed app started later still gets its usual 8765. The extension scans
 * every Auto port and tells the two apart by their `/hello` instance.
 */
export const DEV_PROFILE_AUTO_PORTS = [
  ...BROWSER_BRIDGE_FALLBACK_PORTS.slice(0, 5), ...BROWSER_BRIDGE_PORTS, ...BROWSER_BRIDGE_FALLBACK_PORTS.slice(5)
] as const;
let devProfileOrder = false;
/** Set once by dev-profile.ts when it moved this process to the dev profile. */
export function preferDevProfileBridgePorts(on = true): void { devProfileOrder = on; }

/** Keep the existing environment/test override, including OS-assigned port 0. */
export function bridgePortSelection(choice: BrowserBridgePort = 'auto', raw = process.env.CLF_BRIDGE_PORTS): {
  candidates: readonly number[]; overridden: boolean;
} {
  const parsed = (raw ?? '').split(',').map(part => Number.parseInt(part.trim(), 10))
    .filter(value => Number.isInteger(value) && value >= 0 && value <= 65535);
  if (parsed.length) return { candidates: parsed, overridden: true };
  if (choice !== 'auto') return { candidates: [choice], overridden: false };
  return { candidates: devProfileOrder ? DEV_PROFILE_AUTO_PORTS : BROWSER_BRIDGE_AUTO_PORTS, overridden: false };
}

/** Reserve fixed ports for configured external slots before selecting the primary listener. */
export function bridgePortSelectionForSlots(config: Config, primaryBrowser?: string,
  raw = process.env.CLF_BRIDGE_PORTS): { candidates: readonly number[]; overridden: boolean; error?: string } {
  const selection = bridgePortSelection(config.ui.browserBridgePort, raw);
  const slots = (config.ui as typeof config.ui & { slots?: Partial<Record<1 | 2 | 3, { browser?: string; enabled?: boolean }>> }).slots;
  const primary = slots?.[1]?.browser ?? primaryBrowser ?? config.ui.chatBrowser ?? 'cos';
  const reserved = new Set<number>();
  for (const slot of [2, 3] as const) {
    const row = slots?.[slot];
    if (row?.browser && row.browser !== 'cos') reserved.add(8765 + slot - 1);
  }
  if (primary !== 'cos') {
    const fixed = 8765;
    if (typeof config.ui.browserBridgePort === 'number' && config.ui.browserBridgePort !== fixed)
      return { candidates: [], overridden: selection.overridden, error: `External Slot 1 requires Browser Bridge port ${fixed}; configured port ${config.ui.browserBridgePort} conflicts.` };
    if (reserved.has(fixed)) return { candidates: [], overridden: selection.overridden, error: `External Slot 1 port ${fixed} is reserved by another slot.` };
    if (selection.overridden && !selection.candidates.includes(fixed))
      return { candidates: [], overridden: true, error: `External Slot 1 requires Browser Bridge port ${fixed}; CLF_BRIDGE_PORTS conflicts.` };
    return { candidates: [fixed], overridden: selection.overridden };
  }
  if (typeof config.ui.browserBridgePort === 'number' && reserved.has(config.ui.browserBridgePort))
    return { candidates: [], overridden: selection.overridden, error: `Browser Bridge port ${config.ui.browserBridgePort} is reserved for a configured external slot.` };
  const candidates = selection.candidates.filter(port => !reserved.has(port));
  return { candidates, overridden: selection.overridden,
    ...(candidates.length === 0 ? { error: 'No Browser Bridge port remains after reserving configured external slots.' } : {}) };
}
