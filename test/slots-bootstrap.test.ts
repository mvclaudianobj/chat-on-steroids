import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';

const data = vi.hoisted(() => ({
  sessions: new Map<string, { id: string; slot: 1 | 2; conversationId: string | null;
    archivedAt: number | null; origin: { kind: 'desktop'; fromSessionId: string | null } | null }>(),
  created: vi.fn()
}));
vi.mock('../src/main/config.js', () => ({
  getConfig: () => ({ ui: { slots: {
    1: { slot: 1, enabled: true, browser: 'chrome', label: 'Main' },
    2: { slot: 2, enabled: false, browser: 'cos', label: 'Secondary' },
    3: { slot: 3, enabled: false, browser: 'cos', label: 'Third' }
  } } })
}));
vi.mock('../src/main/session/store.js', () => ({
  getSession: async (id: string) => data.sessions.get(id) ?? null,
  slotOfSession: async (id: string) => data.sessions.get(id)?.slot ?? null,
  createSession: async (options: { reservedId: string; slot: 1 | 2; origin: { kind: 'desktop'; fromSessionId: string } }) => {
    data.created(options);
    const row = { id: options.reservedId, slot: options.slot, conversationId: null, archivedAt: null, origin: options.origin };
    data.sessions.set(row.id, row);
    return row;
  }
}));
vi.mock('../src/main/bridge.js', async () => {
  const { installSlotRoutingBackend } = await import('../src/main/slot-routing.js');
  return {
    installBridgeSlotRouting: installSlotRoutingBackend,
    observedExternalSlotConnection: (slot: number) => slot === 1
      ? { slot: 1, state: 'connected', browserId: 'main-browser-id', seenAt: Date.now() }
      : { slot, state: 'disconnected', browserId: null, seenAt: null }
  };
});

import { installProductionSlotRouting } from '../src/main/slots-bootstrap.js';
import { owningSlot, slotConnection, slotRoutingReady, prepareRescueSlot, resetSlotRoutingForTests } from '../src/main/slot-routing.js';

afterEach(() => {
  resetSlotRoutingForTests();
  data.sessions.clear();
  data.created.mockClear();
});

it('main installs production routing after config load and before restoring chats or starting the bridge', async () => {
  const source = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  const loadAt = source.indexOf('await loadConfig();');
  const installAt = source.indexOf('installProductionSlotRouting();');
  const restoreAt = source.indexOf('await restoreContinuations(');
  const bridgeAt = source.indexOf('trackAuthTask(startBridge())');
  expect(loadAt).toBeGreaterThan(-1);
  expect(installAt).toBeGreaterThan(loadAt);
  expect(restoreAt).toBeGreaterThan(installAt);
  expect(bridgeAt).toBeGreaterThan(installAt);
  expect(slotRoutingReady()).toBe(false);
  data.sessions.set('source-2', { id: 'source-2', slot: 2, archivedAt: null, conversationId: 'c-2', origin: null });
  installProductionSlotRouting();
  expect(slotRoutingReady()).toBe(true);
  expect(await owningSlot('source-2')).toBe(2);
  expect(slotConnection(2).state).toBe('disconnected');
  expect(slotConnection(3).state).toBe('disconnected');
  expect(slotConnection(1).browserId).toBe('main-browser-id');
});

it('stages rescue B in the exact durable owner slot and refuses a different source slot', async () => {
  data.sessions.set('source-2', { id: 'source-2', slot: 2, archivedAt: null, conversationId: 'c-2', origin: null });
  installProductionSlotRouting();
  expect(await prepareRescueSlot('source-2', 'dest-b', 1)).toBe(false);
  expect(data.created).not.toHaveBeenCalled();
  expect(await prepareRescueSlot('source-2', 'dest-b', 2)).toBe(true);
  expect(data.created).toHaveBeenCalledWith(expect.objectContaining({
    reservedId: 'dest-b', slot: 2, origin: expect.objectContaining({ fromSessionId: 'source-2' })
  }));
  expect(await owningSlot('dest-b')).toBe(2);
});
