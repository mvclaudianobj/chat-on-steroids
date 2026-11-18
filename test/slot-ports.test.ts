import { describe, expect, it } from 'vitest';
import type { Config } from '../src/shared/types.js';
import { defaultSecondarySlotPorts, secondarySlotPortCandidates } from '../src/main/slot-ports.js';

function config(slots: Partial<NonNullable<Config['ui']['slots']>> | undefined): Config {
  return { ui: { browserBridgePort: 'auto', slots } } as unknown as Config;
}

describe('dedicated secondary slot ports', () => {
  it('assigns stable, distinct bridge and MCP defaults to each slot', () => {
    expect(defaultSecondarySlotPorts(2)).toEqual({ bridgePort: 48_760, mcpPort: 49_760 });
    expect(defaultSecondarySlotPorts(3)).toEqual({ bridgePort: 48_761, mcpPort: 49_761 });
  });

  it('moves from an occupied saved port to the next free slot-owned port', () => {
    const current = config({
      2: { slot: 2, label: '2', browser: 'chrome', bridgePort: 48_761, mcpPort: 49_760,
        tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 6 },
      3: { slot: 3, label: '3', browser: 'chrome', bridgePort: 48_761, mcpPort: 49_761,
        tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 6 }
    });
    expect(secondarySlotPortCandidates(current, 2, 'bridgePort').slice(0, 2)).toEqual([48_760, 48_762]);
  });

  it('keeps MCP and Browser Bridge listeners in separate dedicated ranges', () => {
    const current = config(undefined);
    expect(secondarySlotPortCandidates(current, 2, 'bridgePort')[0]).toBe(48_760);
    expect(secondarySlotPortCandidates(current, 2, 'mcpPort')[0]).toBe(49_760);
  });
});
