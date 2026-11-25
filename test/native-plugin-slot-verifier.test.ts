import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  revision: 3,
  routeCurrent: true,
  sessionSlot: 2 as 1 | 2 | 3,
  owner: {
    caller: { requestId: 'native-request', sessionId: 'session-2', conversationId: 'conversation-2',
      setupProfileId: 'secondary' },
    slotIdentity: { slot: 2, bindingId: 'native-binding', bindingEpoch: 5, endpoint: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    slotAuthorityRevision: 3
  },
  native: { requestId: 'native-request', sessionId: 'session-2', conversationId: 'conversation-2',
    slot: 2, browserId: 'native-browser', bindingId: 'native-binding', bindingEpoch: 5 },
  correlation: { requestId: 'native-request', sessionId: 'session-2', conversationId: 'conversation-2' },
  route: { slot: 2, setupProfileId: 'secondary', endpointGeneration: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  config: { tunnel: { profileId: 'default' }, ui: { slots: {
    1: { enabled: true, setupProfileId: 'default' },
    2: { enabled: true, setupProfileId: 'secondary', allowedPlugins: ['calendar'] },
    3: { enabled: false }
  } } }
}));

vi.mock('../src/main/config.js', () => ({ getConfig: () => fixture.config }));
vi.mock('../src/main/mcp/call-context.js', () => ({ currentCall: () => fixture.owner }));
vi.mock('../src/main/mcp/inbound.js', () => ({ inboundSlotRoute: () => ({
  ...fixture.route, isCurrent: () => fixture.routeCurrent
}) }));
vi.mock('../src/main/slot-request-proof.js', () => ({ nativeSlotRequestProof: () => fixture.native }));
vi.mock('../src/main/session/correlation.js', () => ({ requestCorrelation: () => fixture.correlation }));
vi.mock('../src/main/session/store.js', () => ({ sessionSlotAuthorityRevision: () => fixture.revision }));
vi.mock('../src/main/cos-browser/slot-connection.js', () => ({
  nativeEmbeddedSlotClaimProof: () => 'native-claim',
  nativeEmbeddedSlotBinding: () => ({ slot: 2, browserId: 'native-browser',
    bindingId: 'native-binding', bindingEpoch: 5 })
}));
vi.mock('../src/main/slot-routing.js', () => ({ browserAllowedInSlot: () => true,
  browserCarriesChatsInSlot: () => true,
  getSlotRoutingConfig: (slot: 1 | 2 | 3) => ({ ...fixture.config.ui.slots[slot], browser: 'cos' }),
  owningSlot: async () => fixture.sessionSlot }));

import { installPluginMcpNativeAuthority, markPluginNativeCallAdmitted,
  nativePluginWitnessForSlot, noteAttributedPluginIngress } from '../src/main/mcp/plugin-native-authority.js';
import { installPluginSlotVerifier, slotPluginAdmission } from '../src/main/plugins/slot-policy.js';

const proof = { slot: 2 as const, setupProfileId: 'secondary', bindingId: 'native-binding',
  bindingEpoch: 5, connectionGeneration: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', endpoint: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' };

beforeEach(() => {
  fixture.revision = 3;
  fixture.sessionSlot = 2;
  fixture.owner.slotAuthorityRevision = 3;
  fixture.routeCurrent = true;
});

it('accepts a Plugins-surface ingress only when its request belongs to the session’s own native slot', async () => {
  const route = { ...fixture.route, slot: 2 as const, isCurrent: () => fixture.routeCurrent };
  expect(await noteAttributedPluginIngress({ slot: 2, requestId: 'native-request', route, at: Date.now() })).toBe(true);
  expect(nativePluginWitnessForSlot(2)).toMatchObject({
    browserId: 'native-browser', bindingId: 'native-binding', bindingEpoch: 5,
    setupProfileId: 'secondary', endpoint: fixture.route.endpointGeneration,
    verifiedAt: expect.any(Number), expiresAt: expect.any(Number)
  });
  fixture.sessionSlot = 1;
  expect(await noteAttributedPluginIngress({ slot: 2, requestId: 'native-request', route, at: Date.now() })).toBe(false);
});
afterEach(() => installPluginSlotVerifier(null));

it('keeps both native verifiers after MCP startup, not only the last registered callback', () => {
  expect(slotPluginAdmission(fixture.config as never, proof, 'calendar')).toBe('PLUGIN_SLOT_PROOF_REQUIRED');
  installPluginMcpNativeAuthority();
  expect(slotPluginAdmission(fixture.config as never, proof, 'calendar')).toBe('PLUGIN_SLOT_PROOF_REQUIRED');
  markPluginNativeCallAdmitted(fixture.owner as never);
  expect(slotPluginAdmission(fixture.config as never, proof, 'calendar')).toBeNull();
  expect(slotPluginAdmission(fixture.config as never, proof, 'different-plugin'))
    .toBe('PLUGIN_SLOT_PERMISSION_DENIED');
  // Starting another listener must not replace Steve's session revision gate.
  installPluginMcpNativeAuthority();
  fixture.revision += 1;
  expect(slotPluginAdmission(fixture.config as never, proof, 'calendar')).toBe('PLUGIN_SLOT_PROOF_REQUIRED');
});

it('revokes pending plugins on route change or durable session Slot move', () => {
  installPluginMcpNativeAuthority();
  markPluginNativeCallAdmitted(fixture.owner as never);
  fixture.routeCurrent = false;
  expect(slotPluginAdmission(fixture.config as never, proof, 'calendar')).toBe('PLUGIN_SLOT_PROOF_REQUIRED');
  fixture.routeCurrent = true;
  fixture.revision += 1;
  expect(slotPluginAdmission(fixture.config as never, proof, 'calendar')).toBe('PLUGIN_SLOT_PROOF_REQUIRED');
});
