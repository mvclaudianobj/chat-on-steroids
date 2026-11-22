import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { McpEndpoint } from '../src/main/mcp/server.js';
import type { Config } from '../src/shared/types.js';

const fixtures = vi.hoisted(() => ({
  config: null as unknown as Config,
  secret: 'slot-two-only-secret' as string | null,
  vaultGeneration: 0,
  authEpoch: 1,
  blocked: false,
  account: null as null | { slot: 2 | 3; setupProfileId: string; browserId: string; bindingId: string;
    bindingEpoch: number; identity: string; verifiedAt: number; expiresAt: number },
  plugin: null as null | { state: 'verified'; identity: string; bindingEpoch: number;
    verifiedAt: number; expiresAt: number },
  witness: null as null | { browserId: string; bindingId: string; bindingEpoch: number;
    setupProfileId: string; endpoint: string; identity: string; verifiedAt: number; expiresAt: number },
  accountProbes: vi.fn(async (_slot: number) => undefined),
  witnessListener: null as null | ((slot: 2 | 3) => void),
  listenersStarted: [] as Array<{ dedicatedSlot?: number; additionalSlots?: Array<{ slot: number }> }>,
  listenersStopped: 0,
  listenerStopGate: null as Promise<void> | null,
  listenerStopReached: vi.fn(),
  listenerStartGate: null as Promise<void> | null,
  listenerStartReached: vi.fn(),
  starts: [] as Array<{ localUrl: string; settings: { tunnelId: string }; apiKey: string | null;
    label: string; report: (value: { state: string; detail: string }) => void }>,
  stops: [] as string[],
  failStopLabels: new Set<string>(),
  logInfo: vi.fn((..._args: unknown[]) => undefined),
  logWarn: vi.fn((..._args: unknown[]) => undefined),
  getSecret: vi.fn(async (_key: string) => 'slot-two-only-secret' as string | null)
}));
vi.mock('../src/main/config.js', () => ({
  getConfig: () => fixtures.config, effectiveCapabilities: () => ({}),
  // Dedicated Slot ports are persisted on first start; apply the update to the fixture config.
  updateConfig: async (fn: (latest: any) => any) => { fixtures.config = fn(fixtures.config); }
}));
// The dedicated per-slot Browser Bridge socket has its own tests (bridge.test.ts); here it is a
// stand-in so Slot 2/3 lifetimes are exercised without the shared bridge process.
vi.mock('../src/main/bridge.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/main/bridge.js')>()),
  startSecondarySlotBridge: async (_slot: 2 | 3, candidates: readonly number[]) => candidates[0] ?? 48760,
  stopSecondarySlotBridge: async () => undefined
}));
vi.mock('../src/main/secrets.js', () => ({
  getSecret: (key: string) => fixtures.getSecret(key)
}));
vi.mock('../src/main/slot-setup-profiles.js', () => ({ activeSlotSetupProblem: () => null }));
vi.mock('../src/main/marks-vault-approval.js', () => ({
  slotVaultGeneration: () => fixtures.vaultGeneration
}));
vi.mock('../src/main/markspanel-auth.js', () => ({
  markspanelAccessBlocked: () => fixtures.blocked,
  markspanelAdmissionEpoch: () => fixtures.authEpoch
}));
vi.mock('../src/main/slot-native-account.js', () => ({
  currentNativeSlotAccount: () => fixtures.account,
  probeNativeSlotAccount: (slot: number) => fixtures.accountProbes(slot)
}));
vi.mock('../src/main/mcp/plugin-native-authority.js', () => ({
  nativePluginWitnessForSlot: () => fixtures.witness,
  onNativePluginWitnessChanged: (listener: (slot: 2 | 3) => void) => {
    fixtures.witnessListener = listener;
    return () => { if (fixtures.witnessListener === listener) fixtures.witnessListener = null; };
  }
}));
vi.mock('../src/main/plugins/manager.js', () => ({
  pluginManager: {
    onChanged: () => () => undefined,
    verificationForSlot: (_slot: number, connected: boolean) => connected && fixtures.plugin
      ? fixtures.plugin : { state: 'unverified', identity: null, bindingEpoch: null,
        verifiedAt: null, expiresAt: null }
  }
}));
vi.mock('../src/main/mcp/server.js', () => ({
  tunnelProbeHeaders: () => ({}),
  startMcpServer: vi.fn(async (_context: unknown, _kept: unknown,
    options: { dedicatedSlot?: number; additionalSlots?: Array<{ slot: number }> }) => {
    fixtures.listenersStarted.push(options);
    fixtures.listenerStartReached();
    if (fixtures.listenerStartGate) await fixtures.listenerStartGate;
    const slot = options.dedicatedSlot ?? 2;
    return {
      slotUrls: { [slot]: {
        core: `http://127.0.0.1:1234/mcp/slot-${slot}/core/token-${slot}`,
        desktop: `http://127.0.0.1:1234/mcp/slot-${slot}/desktop/token-${slot}-desktop`,
        plugins: `http://127.0.0.1:1234/mcp/slot-${slot}/plugins/token-${slot}-plugins`
      } },
      probeHeaders: { 'x-slot-probe': 'native' },
      stop: async () => {
        fixtures.listenerStopReached();
        if (fixtures.listenerStopGate) await fixtures.listenerStopGate;
        fixtures.listenersStopped += 1;
      }
    };
  })
}));
vi.mock('../src/main/logger.js', () => ({
  logInfo: (...args: unknown[]) => fixtures.logInfo(...args),
  logWarn: (...args: unknown[]) => fixtures.logWarn(...args)
}));
vi.mock('../src/main/tunnel/index.js', () => ({
  TUNNEL_ID_PATTERN: /^tunnel_[0-9a-f]{32}$/,
  startTunnel: vi.fn(async (options: (typeof fixtures.starts)[number]) => {
    fixtures.starts.push(options);
    options.report({ state: 'connected', detail: 'connected' });
    return { stop: async () => {
      if (fixtures.failStopLabels.has(options.label)) throw new Error('stop failed');
      fixtures.stops.push(options.label);
    } };
  })
}));

import {
  secondarySlotRoutes, connectSecondarySlot, disconnectSecondarySlot, stopAllSecondarySlots,
  getSecondarySlotConnectionState, startIsolatedSecondarySlot, stopIsolatedSecondarySlot,
  testSecondarySlot
} from '../src/main/slot-runtime.js';

const tid = (char: string): string => 'tunnel_' + char.repeat(32);
const endpoint = { slotUrls: {
  2: { core: 'http://127.0.0.1:1234/mcp/slot-2/core/token-2',
    desktop: 'http://127.0.0.1:1234/mcp/slot-2/desktop/token-2-desktop',
    plugins: 'http://127.0.0.1:1234/mcp/slot-2/plugins/token-2-plugins' }
} } as unknown as McpEndpoint;
const endpointFor = (slot: 2 | 3): McpEndpoint => ({ slotUrls: { [slot]: {
  core: `http://127.0.0.1:1234/mcp/slot-${slot}/core/token-${slot}`,
  desktop: `http://127.0.0.1:1234/mcp/slot-${slot}/desktop/token-${slot}-desktop`,
  plugins: `http://127.0.0.1:1234/mcp/slot-${slot}/plugins/token-${slot}-plugins`
} } } as unknown as McpEndpoint);

beforeEach(() => {
  fixtures.config = {
    tunnel: { kind: 'openai', profileId: 'default', tunnelId: tid('a'),
      desktopTunnelId: tid('b'), pluginsTunnelId: tid('c'), binaryPath: '' },
    ui: { slots: {
      1: { slot: 1, enabled: true, label: 'Primary', browser: 'chrome',
        setupProfileId: 'default', historyReadBudgetPerMinute: 6, tabsToKeepOpen: null, closeIdleTabsMinutes: 30 },
      2: { slot: 2, enabled: true, label: 'Secondary', browser: 'brave',
        setupProfileId: 'secondary', pluginPolicyEpoch: 1,
        historyReadBudgetPerMinute: 6, tabsToKeepOpen: null, closeIdleTabsMinutes: 30 },
      3: { slot: 3, enabled: false, label: 'Third', browser: 'chrome',
        historyReadBudgetPerMinute: 6, tabsToKeepOpen: null, closeIdleTabsMinutes: 30 }
    } },
    setupProfiles: [{ id: 'secondary', name: 'Secondary',
      tunnelId: tid('d'), desktopTunnelId: tid('e'), pluginsTunnelId: tid('f') }],
    roots: [], readOnly: true
  } as unknown as Config;
  fixtures.secret = 'slot-two-only-secret';
  fixtures.getSecret.mockImplementation(async () => fixtures.secret);
  fixtures.vaultGeneration = 0;
  fixtures.authEpoch = 1;
  fixtures.blocked = false;
  fixtures.account = null;
  fixtures.plugin = null;
  fixtures.witness = null;
  fixtures.accountProbes.mockClear();
  fixtures.listenersStarted.length = 0;
  fixtures.listenersStopped = 0;
  fixtures.listenerStopGate = null;
  fixtures.listenerStopReached.mockClear();
  fixtures.listenerStartGate = null;
  fixtures.listenerStartReached.mockClear();
  fixtures.starts.length = 0;
  fixtures.stops.length = 0;
  fixtures.failStopLabels.clear();
  fixtures.logInfo.mockClear();
  fixtures.logWarn.mockClear();
});
afterEach(async () => {
  await stopIsolatedSecondarySlot(2);
  await stopIsolatedSecondarySlot(3);
  await stopAllSecondarySlots();
});

it('starts Slot 2 on an independent listener even without a Slot 1 connection', async () => {
  fixtures.config.tunnel.kind = 'cloudflared';
  fixtures.config.tunnel.tunnelId = 'invalid-slot-one-tunnel';
  await startIsolatedSecondarySlot(2);
  expect(fixtures.listenersStarted).toHaveLength(1);
  expect(fixtures.listenersStarted[0]).toMatchObject({ dedicatedSlot: 2,
    additionalSlots: [{ slot: 2 }] });
  expect(fixtures.starts).toHaveLength(3);
  expect(fixtures.starts.every(row => row.settings.tunnelId !== tid('a'))).toBe(true);
  expect(fixtures.starts.every(row => row.apiKey === 'slot-two-only-secret')).toBe(true);
  expect(getSecondarySlotConnectionState(2).tunnels.core.state).toBe('connected');
  await stopIsolatedSecondarySlot(2);
  expect(fixtures.listenersStopped).toBe(1);
  expect(fixtures.stops).toEqual(['slot 2 core', 'slot 2 desktop', 'slot 2 plugins']);
});

it('reuses the same slot-owned key for a new lifetime after disconnect and reconnect', async () => {
  await startIsolatedSecondarySlot(2);
  await stopIsolatedSecondarySlot(2);
  await startIsolatedSecondarySlot(2);

  expect(fixtures.getSecret).toHaveBeenNthCalledWith(1,
    'slots/2/profiles/secondary/setup/openai-api-key');
  expect(fixtures.getSecret).toHaveBeenNthCalledWith(2,
    'slots/2/profiles/secondary/setup/openai-api-key');
  expect(fixtures.starts.filter(row => row.label === 'slot 2 core').map(row => row.apiKey))
    .toEqual(['slot-two-only-secret', 'slot-two-only-secret']);
});

it('testSlot is Ready only after independent native login AND successful scoped plugin evidence', async () => {
  await startIsolatedSecondarySlot(2);
  expect((await testSecondarySlot(2)).lastTest?.ok).toBe(false);
  const now = Date.now();
  fixtures.witness = { browserId: 'browser2', bindingId: 'binding2', bindingEpoch: 7,
    setupProfileId: 'secondary', endpoint: 'endpoint2', identity: 'plugin-identity',
    verifiedAt: now, expiresAt: now + 60_000 };
  fixtures.plugin = { state: 'verified', identity: 'plugin-identity', bindingEpoch: 7,
    verifiedAt: now, expiresAt: now + 60_000 };
  expect((await testSecondarySlot(2)).lastTest?.ok).toBe(false);
  fixtures.account = { slot: 2, browserId: 'browser2', bindingId: 'binding2',
    bindingEpoch: 7, setupProfileId: 'secondary', identity: 'native-signin-identity',
    verifiedAt: now, expiresAt: now + 60_000 };
  const ready = await testSecondarySlot(2);
  expect(ready).toMatchObject({ account: { state: 'verified' }, plugin: { state: 'verified' },
    lastTest: { ok: true, bindingEpoch: 7 } });
  // The browser binding epoch and the main-owned transport lifetime are
  // independent; the successful native receipt must attest both.
  expect(ready.lastTest?.connectionGeneration).toBe(ready.connectionGeneration);
  expect(fixtures.accountProbes).toHaveBeenCalledWith(2);
  // A new native plugin request with another browser cannot inherit Ready.
  fixtures.witness = { ...fixtures.witness, browserId: 'other-browser' };
  expect(getSecondarySlotConnectionState(2).lastTest?.ok).toBe(false);
  expect((await testSecondarySlot(2)).lastTest?.ok).toBe(false);
  // A new request with the original browser cannot reuse an expired login.
  fixtures.witness.browserId = 'browser2';
  fixtures.account.expiresAt = now - 1;
  expect((await testSecondarySlot(2)).lastTest?.ok).toBe(false);
});

it('uses a fresh attributed Plugins ingress as plugin proof alongside the independent native account receipt', async () => {
  await startIsolatedSecondarySlot(2);
  const now = Date.now();
  fixtures.witness = { browserId: 'browser2', bindingId: 'binding2', bindingEpoch: 7,
    setupProfileId: 'secondary', endpoint: 'endpoint2', identity: 'attributed-plugin-ingress',
    verifiedAt: now, expiresAt: now + 60_000 };
  fixtures.account = { slot: 2, browserId: 'browser2', bindingId: 'binding2',
    bindingEpoch: 7, setupProfileId: 'secondary', identity: 'native-signin-identity',
    verifiedAt: now, expiresAt: now + 60_000 };
  const ready = await testSecondarySlot(2);
  expect(ready).toMatchObject({ plugin: { state: 'verified', identity: 'attributed-plugin-ingress' },
    account: { state: 'verified' }, lastTest: { ok: true } });
});

it('runs the generation test automatically on the first current plugin ingress', async () => {
  await startIsolatedSecondarySlot(2);
  const now = Date.now();
  fixtures.witness = { browserId: 'browser2', bindingId: 'binding2', bindingEpoch: 7,
    setupProfileId: 'secondary', endpoint: 'endpoint2', identity: 'first-ingress',
    verifiedAt: now, expiresAt: now + 60_000 };
  fixtures.account = { slot: 2, browserId: 'browser2', bindingId: 'binding2',
    bindingEpoch: 7, setupProfileId: 'secondary', identity: 'native-signin-identity',
    verifiedAt: now, expiresAt: now + 60_000 };

  fixtures.witnessListener?.(2);
  fixtures.witnessListener?.(2);
  await vi.waitFor(() => expect(getSecondarySlotConnectionState(2).lastTest).toMatchObject({
    ok: true, bindingEpoch: 7, pluginIdentity: 'first-ingress'
  }));

  expect(fixtures.accountProbes).toHaveBeenCalledExactlyOnceWith(2);
});

it('keeps the Slot 2 Browser Bridge reachable when its MCP key is missing', async () => {
  fixtures.secret = null;
  await startIsolatedSecondarySlot(2);
  expect(fixtures.listenersStopped).toBe(0);
  expect(fixtures.starts).toHaveLength(0);
  expect(getSecondarySlotConnectionState(2).tunnels.core).toMatchObject({
    state: 'error', detail: 'Slot API key unavailable'
  });
  expect(await secondarySlotRoutes(fixtures.config)[0]!.admit('core')).toBe(false);

  await stopIsolatedSecondarySlot(2);
  fixtures.secret = 'slot-two-only-secret';
  await startIsolatedSecondarySlot(2);
  expect(fixtures.listenersStarted).toHaveLength(2);
  expect(fixtures.starts).toHaveLength(3);
  expect(getSecondarySlotConnectionState(2).tunnels.core.state).toBe('connected');
});

it('starts three isolated Slot 2 handles with its own vault ref, Setup IDs and endpoint URLs', async () => {
  const routes = secondarySlotRoutes(fixtures.config);
  expect(routes.map(route => route.slot)).toEqual([2]);
  expect(routes[0]!.admit('core')).toBe(false);
  await connectSecondarySlot(2, endpoint);
  expect(fixtures.getSecret).toHaveBeenCalledWith('slots/2/profiles/secondary/setup/openai-api-key');
  expect(fixtures.starts).toHaveLength(3);
  expect(fixtures.starts.map(row => row.settings.tunnelId)).toEqual([tid('d'), tid('e'), tid('f')]);
  expect(fixtures.starts.map(row => row.localUrl)).toEqual([
    endpoint.slotUrls![2]!.core, endpoint.slotUrls![2]!.desktop, endpoint.slotUrls![2]!.plugins
  ]);
  expect(fixtures.starts.every(row => row.apiKey === 'slot-two-only-secret')).toBe(true);
  expect(fixtures.starts.every(row => !row.localUrl.includes('/mcp/core/'))).toBe(true);
  expect(getSecondarySlotConnectionState(2).tunnels.core.state).toBe('connected');
  expect(routes[0]!.admit('core')).toBe(true);
  expect(fixtures.logInfo).toHaveBeenCalledWith('slot 2 core tunnel connected');
  expect(JSON.stringify(fixtures.logInfo.mock.calls)).not.toContain('slot-two-only-secret');
});

it('gives Slot 3 its own listener, three tunnel routes, and vault key without borrowing Slot 2 or Slot 1', async () => {
  fixtures.config.ui.slots![3] = { ...fixtures.config.ui.slots![3], enabled: true,
    setupProfileId: 'third-owner', pluginPolicyEpoch: 4 };
  fixtures.config.setupProfiles!.push({ id: 'third-owner', name: 'Third owner',
    tunnelId: tid('7'), desktopTunnelId: tid('8'), pluginsTunnelId: tid('9') });
  const slot2Before = structuredClone(fixtures.config.ui.slots![2]);
  const routes = secondarySlotRoutes(fixtures.config, 3);
  expect(routes.map(route => route.slot)).toEqual([3]);
  await startIsolatedSecondarySlot(3);
  expect(fixtures.listenersStarted.at(-1)).toMatchObject({ dedicatedSlot: 3,
    additionalSlots: [{ slot: 3 }] });
  expect(fixtures.getSecret).toHaveBeenCalledWith('slots/3/profiles/third-owner/setup/openai-api-key');
  expect(fixtures.starts.map(row => row.settings.tunnelId)).toEqual([tid('7'), tid('8'), tid('9')]);
  expect(fixtures.starts.map(row => row.localUrl)).toEqual([
    endpointFor(3).slotUrls![3]!.core, endpointFor(3).slotUrls![3]!.desktop, endpointFor(3).slotUrls![3]!.plugins
  ]);
  expect(fixtures.starts.every(row => row.label.startsWith('slot 3 '))).toBe(true);
  expect(getSecondarySlotConnectionState(3)).toMatchObject({ slot: 3, setupProfileId: 'third-owner',
    tunnels: { core: { state: 'connected' }, desktop: { state: 'connected' }, plugins: { state: 'connected' } } });
  expect(fixtures.config.ui.slots![2]).toEqual(slot2Before);
  expect(getSecondarySlotConnectionState(2).tunnels.core.state).toBe('off');
  await stopIsolatedSecondarySlot(3);
  expect(fixtures.stops).toEqual(['slot 3 core', 'slot 3 desktop', 'slot 3 plugins']);
});

it('waits for the old listener and all three tunnel handles to stop before a new-ID lifetime can start', async () => {
  await startIsolatedSecondarySlot(2);
  const oldHandles = [...fixtures.stops];
  let release!: () => void;
  fixtures.listenerStopGate = new Promise<void>(resolve => { release = resolve; });
  const stopping = stopIsolatedSecondarySlot(2);
  await vi.waitFor(() => expect(fixtures.listenerStopReached).toHaveBeenCalledOnce());
  expect(fixtures.listenersStopped).toBe(0);
  expect(fixtures.stops).toEqual(oldHandles);
  let restarted = false;
  const restart = stopping.then(async () => {
    fixtures.config.setupProfiles![0] = { id: 'secondary', name: 'Secondary',
      tunnelId: tid('7'), desktopTunnelId: tid('8'), pluginsTunnelId: tid('9') };
    await startIsolatedSecondarySlot(2);
    restarted = true;
  });
  await Promise.resolve();
  expect(restarted).toBe(false);
  release();
  await restart;
  expect(fixtures.listenersStopped).toBe(1);
  expect(fixtures.starts.slice(3).map(row => row.settings.tunnelId)).toEqual([tid('7'), tid('8'), tid('9')]);
  expect(fixtures.listenersStarted).toHaveLength(2);
});

it('stops a listener whose start becomes stale while awaiting native listener admission', async () => {
  const slot1Before = structuredClone(fixtures.config.ui.slots![1]);
  const primaryBefore = structuredClone(fixtures.config.tunnel);
  let current = true;
  let release!: () => void;
  fixtures.listenerStartGate = new Promise<void>(resolve => { release = resolve; });
  const starting = startIsolatedSecondarySlot(2, () => current);
  await vi.waitFor(() => expect(fixtures.listenerStartReached).toHaveBeenCalledOnce());
  current = false; // Models Stop/profile epoch fencing while startMcpServer is awaiting.
  release();
  await expect(starting).rejects.toThrow(/authority changed/);
  expect(fixtures.listenersStopped).toBe(1);
  expect(fixtures.starts).toHaveLength(0);
  expect(fixtures.config.ui.slots![1]).toEqual(slot1Before);
  expect(fixtures.config.tunnel).toEqual(primaryBefore);
});

it('fails closed and refuses a new lifetime when any old tunnel stop is unconfirmed', async () => {
  await startIsolatedSecondarySlot(2);
  fixtures.failStopLabels.add('slot 2 core');
  // A replacement is not allowed to proceed when native teardown cannot be confirmed.
  await expect(stopIsolatedSecondarySlot(2)).rejects.toThrow(/teardown was not confirmed/);
  await expect(startIsolatedSecondarySlot(2)).rejects.toThrow(/start unavailable/);
  expect(fixtures.listenersStopped).toBe(1);
});

it('logs connected only on state transitions, including a genuine reconnect', async () => {
  secondarySlotRoutes(fixtures.config);
  await connectSecondarySlot(2, endpoint);
  const core = fixtures.starts.find(row => row.label === 'slot 2 core')!;
  core.report({ state: 'connected', detail: 'poll refreshed' });
  core.report({ state: 'connected', detail: 'poll refreshed again' });
  expect(fixtures.logInfo.mock.calls.filter(([line]) => line === 'slot 2 core tunnel connected')).toHaveLength(1);
  core.report({ state: 'offline', detail: 'lost' });
  core.report({ state: 'connected', detail: 'recovered' });
  expect(fixtures.logInfo.mock.calls.filter(([line]) => line === 'slot 2 core tunnel connected')).toHaveLength(2);
});

it('projects a monotonic generation and invalidates prior test receipts on disconnect', async () => {
  secondarySlotRoutes(fixtures.config);
  await connectSecondarySlot(2, endpoint);
  const connected = getSecondarySlotConnectionState(2);
  expect(connected.connectionGeneration).toEqual(expect.any(Number));
  expect(connected.connectionGeneration).toBeGreaterThan(0);
  const tested = await testSecondarySlot(2);
  expect(tested.lastTest?.bindingEpoch).toBeNull();
  expect(tested.lastTest?.connectionGeneration).toBe(connected.connectionGeneration);
  expect(tested.lastTest?.ok).toBe(false);
  // A transport-only test must not manufacture account/plugin verification.
  expect(tested.account.identity).toBeNull();
  expect(tested.plugin.identity).toBeNull();
  await disconnectSecondarySlot(2);
  const disconnected = getSecondarySlotConnectionState(2);
  expect(disconnected.connectionGeneration).toBeGreaterThan(connected.connectionGeneration!);
  expect(disconnected.lastTest).toBeNull();
  expect(disconnected.account.state).toBe('unverified');
  expect(disconnected.plugin.state).not.toBe('verified');
});

it('revokes route admission immediately on vault-epoch change and stops only the owner handles', async () => {
  const route = secondarySlotRoutes(fixtures.config)[0]!;
  await connectSecondarySlot(2, endpoint);
  expect(route.admit('core')).toBe(true);
  fixtures.vaultGeneration += 1;
  expect(route.admit('core')).toBe(false);
  await disconnectSecondarySlot(2);
  expect(fixtures.stops).toEqual(['slot 2 core', 'slot 2 desktop', 'slot 2 plugins']);
  expect(getSecondarySlotConnectionState(2).tunnels.core.state).toBe('off');
});

it('blocks route reuse across MarksPanel logout and a new login epoch', async () => {
  const route = secondarySlotRoutes(fixtures.config)[0]!;
  await connectSecondarySlot(2, endpoint);
  expect(route.admit('core')).toBe(true);
  fixtures.blocked = true;
  expect(route.admit('core')).toBe(false);
  fixtures.blocked = false;
  fixtures.authEpoch += 1;
  expect(route.admit('core')).toBe(false);
});

it('never re-admits an old route after disconnect and reconnect with an identical Setup owner', async () => {
  const oldRoute = secondarySlotRoutes(fixtures.config)[0]!;
  await connectSecondarySlot(2, endpoint);
  expect(oldRoute.admit('core')).toBe(true);
  await disconnectSecondarySlot(2);
  expect(oldRoute.admit('core')).toBe(false);
  await connectSecondarySlot(2, endpoint);
  expect(oldRoute.admit('core')).toBe(false);
  expect(fixtures.starts).toHaveLength(3); // No reused bearer on the same endpoint.
  const newRoute = secondarySlotRoutes(fixtures.config)[0]!;
  await connectSecondarySlot(2, endpoint);
  expect(newRoute.admit('core')).toBe(true);
  expect(oldRoute.admit('core')).toBe(false);
});

it('fails closed when the slot-scoped key is missing, never falling back to Slot 1', async () => {
  fixtures.secret = null;
  const route = secondarySlotRoutes(fixtures.config)[0]!;
  await connectSecondarySlot(2, endpoint);
  expect(fixtures.starts).toHaveLength(0);
  expect(route.admit('core')).toBe(false);
  expect(getSecondarySlotConnectionState(2).tunnels.core.state).toBe('error');
  expect(fixtures.logWarn.mock.calls.flat().join(' ')).not.toContain(tid('d'));
});

it('refuses duplicate IDs within a secondary profile, even without another slot using them', () => {
  fixtures.config.setupProfiles![0]!.desktopTunnelId = fixtures.config.setupProfiles![0]!.tunnelId;
  expect(secondarySlotRoutes(fixtures.config)).toEqual([]);
});
