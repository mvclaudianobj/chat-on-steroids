import { afterEach, describe, expect, it } from 'vitest';
import type { ChatSlot, SlotConfig, SlotConnection } from '../src/shared/slots.js';
import {
  installSlotRoutingBackend, resetSlotRoutingForTests,
  owningSlot, browserAllowedInSlot, slotConnection, prepareRescueSlot, getConfiguredSlotBrowserConfig, getSlotRoutingConfig
} from '../src/main/slot-routing.js';
import { historyGovernor } from '../src/main/history-governor.js';
import { recordHistoryTelemetry, slotHistoryOperationalTotals, resetHistoryTelemetryForTests }
  from '../src/main/history-telemetry.js';
import { bindEmbeddedSlotBrowser, clearEmbeddedSlotBrowser, resetEmbeddedSlotBindingsForTests } from
  '../src/main/cos-browser/slot-connection.js';

const first = '1111111111111111', second = '2222222222222222';
const config = (slot: ChatSlot): SlotConfig => ({
  slot, enabled: true, label: 'Slot ' + slot, browser: 'chrome', profileId: 'profile-' + slot,
  tabsToKeepOpen: 12, closeIdleTabsMinutes: 10, historyReadBudgetPerMinute: 2
});
const sessionSlots = new Map([['session-A', 1], ['session-B', 2], ['session-C', 3]] as const);
const connections = new Map<ChatSlot, SlotConnection>([
  [1, { slot: 1, state: 'connected', browserId: first, seenAt: Date.now() }],
  [2, { slot: 2, state: 'connected', browserId: second, seenAt: Date.now() }],
  [3, { slot: 3, state: 'disconnected', browserId: null, seenAt: null }]
]);
const staged: Array<{ from: string; to: string; slot: ChatSlot }> = [];
function install() {
  staged.length = 0;
  installSlotRoutingBackend({
    getSlotConfig: slot => config(slot),
    slotOfSession: async id => (sessionSlots.get(id as 'session-A' | 'session-B' | 'session-C') ?? null),
    connection: slot => connections.get(slot) ?? null,
    prepareRescueDestinationSlot: async (from, to, slot) => {
      staged.push({ from, to, slot });
      return true;
    }
  });
}
afterEach(() => {
  resetSlotRoutingForTests();
  historyGovernor.resetForTests();
  resetHistoryTelemetryForTests();
  resetEmbeddedSlotBindingsForTests();
  connections.set(1, { slot: 1, state: 'connected', browserId: first, seenAt: Date.now() });
  connections.set(2, { slot: 2, state: 'connected', browserId: second, seenAt: Date.now() });
  connections.set(3, { slot: 3, state: 'disconnected', browserId: null, seenAt: null });
});

describe('three slot browser identity ownership', () => {
  it('allows an explicit browser preference lookup while a slot is disabled without admitting slot routing', () => {
    installSlotRoutingBackend({
      getSlotConfig: slot => ({ ...config(slot), enabled: slot === 1 }),
      slotOfSession: async () => null,
      connection: slot => connections.get(slot) ?? null
    });
    expect(getConfiguredSlotBrowserConfig(2)).toMatchObject({ slot: 2, enabled: false, browser: 'chrome' });
    expect(getSlotRoutingConfig(2)).toBeNull();
  });
  it('for an embedded slot requires native partition-worker binding AND observed connection', () => {
    const id = second;
    installSlotRoutingBackend({
      getSlotConfig: slot => ({ ...config(slot), browser: 'cos' }),
      slotOfSession: async sessionId => sessionId === 'session-B' ? 2 : null,
      connection: slot => connections.get(slot) ?? null
    });
    expect(browserAllowedInSlot(2, id)).toBe(false);
    expect(bindEmbeddedSlotBrowser(2, id, false)).toBe(false);
    expect(bindEmbeddedSlotBrowser(2, id, true)).toBe(true);
    expect(browserAllowedInSlot(2, id)).toBe(true);
    expect(bindEmbeddedSlotBrowser(1, id, true)).toBe(false);
    expect(browserAllowedInSlot(1, id)).toBe(false);
    clearEmbeddedSlotBrowser(2);
    expect(browserAllowedInSlot(2, id)).toBe(false);
  });
  it('chooses an exact observed browser, not a selected UI slot or a matching URL', async () => {
    install();
    expect(await owningSlot('session-A')).toBe(1);
    expect(await owningSlot('session-B')).toBe(2);
    expect(await owningSlot('session-C')).toBe(3);
    expect(await owningSlot('missing')).toBeNull();
    expect(browserAllowedInSlot(1, second)).toBe(false);
    expect(browserAllowedInSlot(2, first)).toBe(false);
    expect(browserAllowedInSlot(2, second)).toBe(true);
    expect(browserAllowedInSlot(3, first)).toBe(false);
    expect(slotConnection(3).state).toBe('disconnected');
  });
  it('fences a browser observed in two slots, disconnected slot, and stale evidence', () => {
    install();
    connections.set(1, { slot: 1, state: 'connected', browserId: second, seenAt: Date.now() });
    expect(browserAllowedInSlot(2, second)).toBe(false);
    connections.set(1, { slot: 1, state: 'disconnected', browserId: null, seenAt: null });
    expect(browserAllowedInSlot(2, second)).toBe(true);
    connections.set(2, { slot: 2, state: 'connected', browserId: second, seenAt: Date.now() - 120_000 });
    expect(browserAllowedInSlot(2, second)).toBe(false);
  });
  it('stages B in the exact original slot before permitting new-chat admission', async () => {
    install();
    expect(await prepareRescueSlot('session-B', 'new-session', 2)).toBe(true);
    expect(staged).toEqual([{ from: 'session-B', to: 'new-session', slot: 2 }]);
  });
  it('keeps per-slot budgets and warnings independent alongside global totals', () => {
    install();
    const now = Date.now();
    for (const conversationId of ['slot1-a', 'slot1-b']) {
      const admission = historyGovernor.admit(conversationId, 1, config(1).historyReadBudgetPerMinute);
      expect(admission.ok).toBe(true);
      if (admission.ok) admission.release();
    }
    expect(historyGovernor.admit('slot1-c', 1, 2)).toMatchObject({ ok: false, reason: 'bucket' });
    const secondary = historyGovernor.admit('slot2-a', 2, config(2).historyReadBudgetPerMinute);
    expect(secondary.ok).toBe(true);
    if (secondary.ok) secondary.release();
    recordHistoryTelemetry('provider-limit-observed', { at: now, slot: 1, eventKey: 'limit-1' });
    recordHistoryTelemetry('provider-limit-observed', { at: now, slot: 1, eventKey: 'limit-1' });
    recordHistoryTelemetry('provider-limit-observed', { at: now, slot: 2, eventKey: 'limit-2' });
    recordHistoryTelemetry('resume-abandoned', { at: now, slot: 2, eventKey: 'ticket-B' });
    recordHistoryTelemetry('resume-abandoned', { at: now, slot: 2, eventKey: 'ticket-B' });
    expect(historyGovernor.countersBySlot()).toMatchObject({
      1: { admitted: 2, deniedBucket: 1 }, 2: { admitted: 1, deniedBucket: 0 }
    });
    expect(slotHistoryOperationalTotals()).toMatchObject({
      1: { limitWarnings: 1, abandonedResumes: 0 },
      2: { limitWarnings: 1, abandonedResumes: 1 }
    });
    expect(historyGovernor.counters().admitted).toBe(3);
  });
});
