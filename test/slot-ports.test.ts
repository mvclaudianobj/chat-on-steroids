import { describe, expect, it } from 'vitest';
import type { Config } from '../src/shared/types.js';
import { defaultSecondarySlotPorts, secondarySlotPortCandidates } from '../src/main/slot-ports.js';
import { CHROME_ACCESSORY_BRIDGE_PORT } from '../src/shared/browser-bridge.js';

function config(slots: Partial<NonNullable<Config['ui']['slots']>> | undefined): Config {
  return { ui: { browserBridgePort: 'auto', slots } } as unknown as Config;
}

describe('dedicated secondary slot ports', () => {
  it('keeps the external Chrome accessory on one fixed port, separate from chat listeners', () => {
    expect(CHROME_ACCESSORY_BRIDGE_PORT).toBe(8701);
    expect(CHROME_ACCESSORY_BRIDGE_PORT).not.toBe(defaultSecondarySlotPorts(2).bridgePort);
    expect(CHROME_ACCESSORY_BRIDGE_PORT).not.toBe(defaultSecondarySlotPorts(3).bridgePort);
  });
  it('assigns stable, distinct bridge and MCP defaults to each slot', () => {
    expect(defaultSecondarySlotPorts(2)).toEqual({ bridgePort: 8766, mcpPort: 49_760 });
    expect(defaultSecondarySlotPorts(3)).toEqual({ bridgePort: 8767, mcpPort: 49_761 });
  });

  it('moves from an occupied saved port to the next free slot-owned port', () => {
    const current = config({
      2: { slot: 2, label: '2', browser: 'cos', bridgePort: 48_761, mcpPort: 49_760,
        tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 6 },
      3: { slot: 3, label: '3', browser: 'cos', bridgePort: 48_761, mcpPort: 49_761,
        tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 6 }
    });
    expect(secondarySlotPortCandidates(current, 2, 'bridgePort').slice(0, 2)).toEqual([48_760, 48_762]);
  });

  it('uses adjacent extension-visible bridge ports and keeps MCP in its separate range', () => {
    const current = config(undefined);
    expect(secondarySlotPortCandidates(current, 2, 'bridgePort')[0]).toBe(8766);
    expect(secondarySlotPortCandidates(current, 3, 'bridgePort')[0]).toBe(8767);
    expect(secondarySlotPortCandidates(current, 2, 'mcpPort')[0]).toBe(49_760);
  });

  it('keeps external browser profiles on their exact slot port even when a fallback is available', () => {
    const current = config({
      2: { slot: 2, label: '2', browser: 'chrome', bridgePort: 48_761, mcpPort: 49_760,
        tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 6 },
      3: { slot: 3, label: '3', browser: 'cos', bridgePort: 48_762, mcpPort: 49_761,
        tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 6 }
    });
    expect(secondarySlotPortCandidates(current, 2, 'bridgePort')).toEqual([8766]);
  });

  it('keeps a separately opted-in Chrome extension on the slot port beside the built-in browser', () => {
    const current = config({
      2: { slot: 2, label: '2', browser: 'cos', externalBrowserEnabled: true, bridgePort: 48_761, mcpPort: 49_760,
        tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 6 },
      3: { slot: 3, label: '3', browser: 'cos', externalBrowserEnabled: false, bridgePort: 48_762, mcpPort: 49_761,
        tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 6 }
    });
    expect(secondarySlotPortCandidates(current, 2, 'bridgePort')).toEqual([8766]);
    expect(secondarySlotPortCandidates(current, 3, 'bridgePort')[0]).toBe(48_762);
  });

  it('skips the primary port when the user fixed it to the slot default', () => {
    const current = { ...config(undefined), ui: { browserBridgePort: 8766 } } as Config;
    expect(secondarySlotPortCandidates(current, 2, 'bridgePort')[0]).not.toBe(8766);
  });
});
