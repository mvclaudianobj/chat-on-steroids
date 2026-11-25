import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../src/main/notification-center.js', () => ({}));

vi.mock('../src/main/session/recorder.js', async original => ({
  ...await original<typeof import('../src/main/session/recorder.js')>(),
  freshCallOrigin: (_tool: string, _at: number, id: string) => requestCorrelation(id)?.conversationId ?? null,
  awaitFreshCallOrigin: async (_tool: string, _at: number, _wait: number, opts: { requestId: string }) =>
    requestCorrelation(opts.requestId)?.conversationId ?? null,
  recordToolCall: vi.fn(async () => null)
}));
vi.mock('../src/main/session/input.js', () => ({
  onInputChange: () => () => {}, setProjectHomeResumeProbe: () => undefined, offerToolInput: async () => ({ messages: [], reminder: '' }),
  acknowledgeToolInput: vi.fn(async () => {}), TOOL_INPUT_HEADER: ''
}));
vi.mock('../src/main/session/store.js', async original => ({
  ...await original<typeof import('../src/main/session/store.js')>(),
  conversationAttachment: async () => 'current'
}));
vi.mock('../src/main/durable.js', async original => ({
  ...await original<typeof import('../src/main/durable.js')>(), writeDurableSnapshotSoon: () => {}
}));

import { dispatch, MCP_SLOT_PROOF_REQUIRED, ok } from '../src/main/mcp/kernel.js';
import { acknowledgeToolInput } from '../src/main/session/input.js';
import { currentCall } from '../src/main/mcp/call-context.js';
import { observeRequestCorrelation, requestCorrelation, resetCorrelationRegistryForTests } from '../src/main/session/correlation.js';
import { installSlotRoutingBackend, resetSlotRoutingForTests } from '../src/main/slot-routing.js';
import { observeNativeSlotRequest, resetNativeSlotRequestProofsForTests } from '../src/main/slot-request-proof.js';
import { bindEmbeddedSlotBrowser, nativeEmbeddedSlotBinding, revalidateEmbeddedSlotBrowser,
  suspendEmbeddedSlotClaimProof, resetEmbeddedSlotBindingsForTests } from '../src/main/cos-browser/slot-connection.js';
import { withInboundRequestId } from '../src/main/mcp/inbound.js';
import { getConfig } from '../src/main/config.js';
import * as logger from '../src/main/logger.js';
import { createSession, initSessionStore, moveSessionToSlot, resetSessionStoreForTests,
  slotOfSession, unsetSessionRootForTests } from '../src/main/session/store.js';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import * as sessionStore from '../src/main/session/store.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ChatSlot, SlotConfig } from '../src/shared/slots.js';

let slot: ChatSlot | null = 2;
const BROWSER_ID = '1234567890123456';
const configs: Record<ChatSlot, SlotConfig> = Object.fromEntries([1, 2, 3].map(id => [id, {
  slot: id, enabled: true, label: `Slot ${id}`, browser: 'chrome',
  tabsToKeepOpen: null, closeIdleTabsMinutes: 30, historyReadBudgetPerMinute: 3
}])) as Record<ChatSlot, SlotConfig>;

beforeEach(() => {
  slot = 2;
  resetCorrelationRegistryForTests();
  resetNativeSlotRequestProofsForTests();
  installSlotRoutingBackend({ getSlotConfig: id => configs[id],
    slotOfSession: async () => slot, connection: id => ({ slot: id, state: 'connected',
      browserId: id === slot ? BROWSER_ID : null, seenAt: Date.now() }) });
});
afterEach(() => { resetSlotRoutingForTests(); resetNativeSlotRequestProofsForTests(); });

it('admits Slot 2 only when the native browser binding and exact MCP route generation agree', async () => {
  const config = getConfig();
  const savedProfile = config.ui.slots?.[2]?.setupProfileId;
  const savedBrowser = configs[2].browser;
  const profileId = 'slot-2-setup-test';
  config.ui.slots![2].setupProfileId = profileId;
  configs[2].browser = 'cos';
  resetEmbeddedSlotBindingsForTests();
  expect(bindEmbeddedSlotBrowser(2, BROWSER_ID, true)).toBe(true);
  const binding = nativeEmbeddedSlotBinding(2, BROWSER_ID)!;
  expect(binding).not.toBeNull();
  const observed = observeRequestCorrelation({ requestId: 'native-request', conversationId: 'native-chat',
    sessionId: 'native-session', messageId: 'native-message', tool: 'read', observedAt: Date.now() });
  expect(observed).toBeTruthy();
  expect(observeNativeSlotRequest({ requestId: 'native-request', conversationId: 'native-chat',
    sessionId: 'native-session', slot: 2, browserId: BROWSER_ID,
    bindingId: binding.bindingId, bindingEpoch: binding.bindingEpoch })).toBe(true);
  let validRoute = true;
  let route: { slot: 1 | 2; setupProfileId: string; endpointGeneration: string; isCurrent: () => boolean } = {
    slot: 2, setupProfileId: profileId, endpointGeneration: 'endpoint-generation-2',
    isCurrent: () => validRoute };
  const executed = vi.fn(async () => {
    expect(currentCall()?.slotIdentity).toEqual({
      slot: 2, bindingId: binding.bindingId, bindingEpoch: binding.bindingEpoch,
      endpoint: 'endpoint-generation-2'
    });
    return ok('native secondary call');
  });
  const call = () => withInboundRequestId('native-request',
    () => dispatch('read', {}, null, 'native-request', 'core', executed, undefined, profileId),
    undefined, undefined, true, route);
  try {
    const admitted = await call();
    expect(admitted.isError, JSON.stringify(admitted)).not.toBe(true);
    expect(executed).toHaveBeenCalledOnce();
    suspendEmbeddedSlotClaimProof(2);
    expect(nativeEmbeddedSlotBinding(2, BROWSER_ID)).toEqual(binding);
    expect(revalidateEmbeddedSlotBrowser(2, BROWSER_ID, true)).toBe(true);
    const recovered = await call();
    expect(recovered.isError, JSON.stringify(recovered)).not.toBe(true);
    expect(executed).toHaveBeenCalledTimes(2);
    validRoute = false;
    const stale = await call();
    expect(stale.isError).toBe(true);
    expect(JSON.stringify(stale)).toContain(MCP_SLOT_PROOF_REQUIRED);
    expect(executed).toHaveBeenCalledTimes(2);
    validRoute = true;
    route = { ...route, slot: 1 as const };
    const crossed = await call();
    expect(JSON.stringify(crossed)).toContain('This chat is bound to Slot 2, but the request arrived through Slot 1');
    expect(executed).toHaveBeenCalledTimes(2);
  } finally {
    if (savedProfile === undefined) delete config.ui.slots![2].setupProfileId;
    else config.ui.slots![2].setupProfileId = savedProfile;
    configs[2].browser = savedBrowser;
    resetEmbeddedSlotBindingsForTests();
  }
});

const prove = () => {
  const observed = observeRequestCorrelation({ requestId: 'native-request', conversationId: 'native-chat',
    sessionId: 'native-session', messageId: 'native-message', tool: 'read', observedAt: Date.now() });
  if (slot !== null) observeNativeSlotRequest({ requestId: 'native-request', conversationId: 'native-chat',
    sessionId: 'native-session', slot, browserId: BROWSER_ID, bindingId: null, bindingEpoch: null });
  return observed;
};

it('waits for the exact Slot 1 provisional-to-native proof arriving after 1.5 seconds', async () => {
  slot = 1;
  const handler = vi.fn(async () => ok('late native proof admitted'));
  const timer = setTimeout(() => { prove(); }, 1_500);
  try {
    const result = await dispatch('read', {}, null, 'native-request', 'core', handler);
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  } finally { clearTimeout(timer); }
});

it('times out without native proof and logs a sanitized exact reason and surface', async () => {
  slot = 1;
  const log = vi.spyOn(logger, 'logWarn');
  const handler = vi.fn(async () => ok('must not run'));
  try {
    const result = await dispatch('read', {}, null, 'native-request', 'core', handler);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain(MCP_SLOT_PROOF_REQUIRED);
    expect(handler).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining(
      'MCP_SLOT_PROOF_REQUIRED reason=no-correlation surface=core slot=unknown'));
    const diagnostic = log.mock.calls.map(([line]) => String(line)).find(line => line.includes('MCP_SLOT_PROOF_REQUIRED'))!;
    expect(diagnostic).not.toContain('native-request');
    expect(diagnostic).not.toContain('native-session');
    expect(diagnostic).not.toContain(BROWSER_ID);
  } finally { log.mockRestore(); }
});

it('fails closed for a secondary slot even with exact session proof and model-forged browser/endpoint fields', async () => {
  prove();
  const handler = vi.fn(async () => ok('would have mutated'));
  const argumentsFromModel = { slot: 1, profile: 'primary', browserId: 'primary-browser', endpoint: 'core',
    requestId: 'other-request', bindingId: 'fake', bindingEpoch: 9999 };
  const result = await dispatch('apply_patch', argumentsFromModel, null, 'native-request', 'core', handler);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain(MCP_SLOT_PROOF_REQUIRED);
  expect(handler).not.toHaveBeenCalled();
});

it('rejects unattributed calls and missing native session proof even when arguments claim slot 1', async () => {
  const handler = vi.fn(async () => ok('unexpected'));
  const result = await dispatch('exec_command', { slot: 1, requestId: 'native-request' }, null,
    'native-request', 'core', handler);
  expect(result.isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
});

it('refuses a valid request correlation with no authenticated native browser witness', async () => {
  slot = 1;
  prove();
  resetNativeSlotRequestProofsForTests();
  const handler = vi.fn(async () => ok('must not run'));
  const result = await dispatch('read', { browserId: BROWSER_ID, slot: 1 }, null,
    'native-request', 'core', handler);
  expect(result.isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
});

it('refuses a real Slot 1 caller routed through a secondary MCP endpoint', async () => {
  slot = 1;
  prove();
  const handler = vi.fn(async () => ok('wrong endpoint'));
  const route = { slot: 2 as const, setupProfileId: 'secondary-profile',
    endpointGeneration: 'slot-2-generation', isCurrent: () => true };
  const result = await withInboundRequestId('native-request',
    () => dispatch('read', {}, null, 'native-request', 'core', handler, undefined, 'secondary-profile'),
    undefined, undefined, true, route);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain(MCP_SLOT_PROOF_REQUIRED);
  expect(handler).not.toHaveBeenCalled();
});

it('revokes a contradictory native request witness rather than transferring its owner', async () => {
  slot = 1;
  prove();
  expect(observeNativeSlotRequest({ requestId: 'native-request', conversationId: 'native-chat',
    sessionId: 'native-session', slot: 1, browserId: 'otherbrowser123456',
    bindingId: null, bindingEpoch: null })).toBe(false);
  const handler = vi.fn(async () => ok('must not run'));
  expect((await dispatch('read', {}, null, 'native-request', 'core', handler)).isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
});

it('refuses a replayed request id whose native witness belongs to another session epoch', async () => {
  slot = 1;
  prove();
  resetNativeSlotRequestProofsForTests();
  expect(observeNativeSlotRequest({ requestId: 'native-request', conversationId: 'native-chat',
    sessionId: 'older-session', slot: 1, browserId: BROWSER_ID,
    bindingId: null, bindingEpoch: null })).toBe(true);
  const handler = vi.fn(async () => ok('replayed'));
  const result = await dispatch('read', { sessionId: 'older-session', slot: 1 }, null,
    'native-request', 'core', handler);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain(MCP_SLOT_PROOF_REQUIRED);
  expect(handler).not.toHaveBeenCalled();
});

it('refuses when the session slot no longer matches a valid old native request witness', async () => {
  slot = 1;
  prove();
  slot = 2;
  const handler = vi.fn(async () => ok('wrong slot'));
  const result = await dispatch('read', { slot: 2 }, null, 'native-request', 'core', handler);
  expect(result.isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
});

it('refuses slot 2 even if a valid native binding is supplied: F1 per-slot endpoint proof is absent', async () => {
  prove();
  // The native witness may be valid, but the existing endpoint has no trusted
  // (slot, setup profile, endpoint generation) custody from F1.
  const handler = vi.fn(async () => ok('cross-account'));
  const result = await dispatch('read', { endpoint: 'mcp-slot-2', bindingEpoch: 1 }, null,
    'native-request', 'core', handler);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain(MCP_SLOT_PROOF_REQUIRED);
  expect(handler).not.toHaveBeenCalled();
});

it('does not execute a nested functions.exec child that claims a different slot', async () => {
  prove();
  const outer = vi.fn(async () => {
    const child = await dispatch('read', { slot: 1, endpoint: 'core' }, null,
      'native-request', 'core', async () => ok('nested changed'), currentCall()!);
    return child;
  });
  const result = await dispatch('exec', {}, null, 'native-request', 'core', outer);
  expect(result.isError).toBe(true);
  expect(outer).not.toHaveBeenCalled();
});

it('preserves the existing primary-slot path and freezes internal provenance', async () => {
  slot = 1;
  prove();
  const result = await dispatch('read', { slot: 3 }, null, 'native-request', 'core', async () => {
    const identity = currentCall()?.slotIdentity;
    expect(identity).toEqual({ slot: 1, bindingId: null, bindingEpoch: null, endpoint: null });
    expect(Object.isFrozen(identity)).toBe(true);
    return ok('primary');
  });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
});

it('inherits the same frozen slot authority in nested calls despite hostile child arguments', async () => {
  slot = 1;
  prove();
  const child = vi.fn(async () => {
    expect(currentCall()?.slotIdentity).toEqual({ slot: 1, bindingId: null, bindingEpoch: null, endpoint: null });
    expect(Object.isFrozen(currentCall()?.slotIdentity)).toBe(true);
    return ok('child ran in primary slot');
  });
  const result = await dispatch('exec', {}, null, 'native-request', 'core', async () => {
    const outerIdentity = currentCall()!.slotIdentity;
    const nested = await dispatch('read', { slot: 3, bindingEpoch: 123, endpoint: 'foreign',
      profile: 'foreign', browserId: 'fake', requestId: 'fake' }, null, 'native-request', 'core', child, currentCall()!);
    expect(currentCall()!.slotIdentity).toBe(outerIdentity);
    return nested;
  });
  expect(result.isError).not.toBe(true);
  expect(child).toHaveBeenCalledOnce();
});

it('rechecks native ownership for each nested child after the outer functions.exec was admitted', async () => {
  slot = 1;
  prove();
  const child = vi.fn(async () => ok('must not run'));
  const result = await dispatch('exec', {}, null, 'native-request', 'core', async () => {
    // A browser/request conflict after the parent was admitted must revoke the
    // next child before any of its local side effects.
    expect(observeNativeSlotRequest({ requestId: 'native-request', conversationId: 'native-chat',
      sessionId: 'native-session', slot: 1, browserId: 'otherbrowser123456',
      bindingId: null, bindingEpoch: null })).toBe(false);
    return dispatch('read', {}, null, 'native-request', 'core', child, currentCall()!);
  });
  expect(result.isError).toBe(true);
  expect(child).not.toHaveBeenCalled();
});

it('refuses a nested child if the authenticated session moves slots after the parent starts', async () => {
  slot = 1;
  prove();
  const child = vi.fn(async () => ok('must not run'));
  const result = await dispatch('exec', {}, null, 'native-request', 'core', async () => {
    slot = 2;
    return dispatch('read', {}, null, 'native-request', 'core', child, currentCall()!);
  });
  expect(result.isError).toBe(true);
  expect(child).not.toHaveBeenCalled();
});

it('refuses after a slot switch between initial admission and final handler admission', async () => {
  slot = 1;
  prove();
  const handler = vi.fn(async () => ok('ran'));
  // The session store is consulted again after async policy and recovery work.
  let checks = 0;
  installSlotRoutingBackend({ getSlotConfig: id => configs[id],
    slotOfSession: async () => (++checks === 1 ? 1 : 2),
    connection: id => ({ slot: id, state: 'connected', browserId: id === 1 ? BROWSER_ID : null, seenAt: Date.now() }) });
  const result = await dispatch('read', {}, null, 'native-request', 'core', handler);
  expect(result.isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
});

it('refuses a native witness revoked while the session owner lookup is awaiting', async () => {
  slot = 1;
  prove();
  const handler = vi.fn(async () => ok('must not run'));
  installSlotRoutingBackend({ getSlotConfig: id => configs[id],
    slotOfSession: async () => {
      observeNativeSlotRequest({ requestId: 'native-request', conversationId: 'native-chat',
        sessionId: 'native-session', slot: 1, browserId: 'otherbrowser123456',
        bindingId: null, bindingEpoch: null });
      return 1;
    },
    connection: id => ({ slot: id, state: 'connected', browserId: id === 1 ? BROWSER_ID : null, seenAt: Date.now() }) });
  const result = await dispatch('read', {}, null, 'native-request', 'core', handler);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain(MCP_SLOT_PROOF_REQUIRED);
  expect(handler).not.toHaveBeenCalled();
});

it('admits a native in-process API/CLI call without claiming browser identity', async () => {
  slot = 1;
  observeRequestCorrelation({ requestId: 'api-owned-request', conversationId: 'native-chat',
    sessionId: 'native-session', messageId: 'api-message', tool: 'api-chat', observedAt: Date.now() });
  const handler = vi.fn(async () => ok('local API tool'));
  const result = await dispatch('read', {}, null, 'api-owned-request', 'core', handler,
    undefined, null, { local: true });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(handler).toHaveBeenCalledOnce();
});

it('refuses an unverified local API caller even with a local engine flag', async () => {
  const handler = vi.fn(async () => ok('untrusted local'));
  const result = await dispatch('read', {}, null, 'api-forged', 'core', handler,
    undefined, null, { local: true });
  expect(result.isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
});

it('withholds a local engine result after its authenticated session changes slots', async () => {
  slot = 1;
  observeRequestCorrelation({ requestId: 'api-owned-request', conversationId: 'native-chat',
    sessionId: 'native-session', messageId: 'api-message', tool: 'api-chat', observedAt: Date.now() });
  const handler = vi.fn(async () => { slot = 2; return ok('LOCAL_PRIVATE_RESULT'); });
  const result = await dispatch('read', {}, null, 'api-owned-request', 'core', handler,
    undefined, null, { local: true });
  expect(handler).toHaveBeenCalledOnce();
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain('LOCAL_PRIVATE_RESULT');
});

it('does not acknowledge prior tool input after native authorization fails before ACK', async () => {
  slot = 1;
  prove();
  const ack = vi.mocked(acknowledgeToolInput);
  ack.mockClear();
  let ownerReads = 0;
  installSlotRoutingBackend({ getSlotConfig: id => configs[id],
    slotOfSession: async () => (++ownerReads === 1 ? 1 : 2),
    connection: id => ({ slot: id, state: 'connected', browserId: id === 1 ? BROWSER_ID : null, seenAt: Date.now() }) });
  const handler = vi.fn(async () => ok('must not run'));
  const result = await dispatch('read', {}, null, 'native-request', 'core', handler);
  expect(result.isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
  expect(ack).not.toHaveBeenCalled();
});

it('waits briefly for delayed exact native request evidence before admitting primary-slot work', async () => {
  slot = 1;
  const handler = vi.fn(async () => ok('late native witness'));
  const timer = setTimeout(() => prove(), 70);
  try {
    const result = await dispatch('read', {}, null, 'native-request', 'core', handler);
    expect(result.isError).not.toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  } finally { clearTimeout(timer); }
});

it('waits for the native browser witness after an earlier exact correlation', async () => {
  slot = 1;
  observeRequestCorrelation({ requestId: 'native-request', conversationId: 'native-chat',
    sessionId: 'native-session', messageId: 'native-message', tool: 'read', observedAt: Date.now() });
  const handler = vi.fn(async () => ok('exact delayed proof'));
  const timer = setTimeout(() => observeNativeSlotRequest({ requestId: 'native-request',
    conversationId: 'native-chat', sessionId: 'native-session', slot: 1,
    browserId: BROWSER_ID, bindingId: null, bindingEpoch: null }), 65);
  try {
    const result = await dispatch('read', {}, null, 'native-request', 'core', handler);
    expect(result.isError).not.toBe(true);
    expect(handler).toHaveBeenCalledOnce();
  } finally { clearTimeout(timer); }
});

it('times out without executing if the extension never produces native proof', async () => {
  slot = 1;
  const log = vi.spyOn(logger, 'logWarn');
  observeRequestCorrelation({ requestId: 'native-request', conversationId: 'native-chat',
    sessionId: 'native-session', messageId: 'native-message', tool: 'read', observedAt: Date.now() });
  const handler = vi.fn(async () => ok('unauthorized'));
  const started = Date.now();
  const result = await dispatch('read', {}, null, 'native-request', 'core', handler);
  // The longer Slot 1 provisional-to-exact window is bounded, not indefinite.
  expect(Date.now() - started).toBeLessThan(3_200);
  expect(result.isError).toBe(true);
  expect(handler).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledWith(expect.stringContaining(
    'MCP_SLOT_PROOF_REQUIRED reason=no-native-proof surface=core slot=unknown'));
  log.mockRestore();
});

it('withholds the completed handler result and subsequent inbox when slot authority is revoked', async () => {
  slot = 1;
  prove();
  const handler = vi.fn(async () => {
    slot = 2;
    return ok('SECRET_RESULT_MUST_NOT_LEAK');
  });
  const result = await dispatch('read', {}, null, 'native-request', 'core', handler);
  expect(handler).toHaveBeenCalledOnce();
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain('MCP_SLOT_AUTHORITY_REVOKED');
  expect(JSON.stringify(result)).not.toContain('SECRET_RESULT_MUST_NOT_LEAK');
});

it('does not execute a mutating handler after a durable slot move during F2 admission bookkeeping', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'marks-f1-f2-kernel-'));
  initDurableStore(dir);
  initSessionStore(dir);
  try {
    const session = await createSession({ conversationId: 'native-chat' });
    observeRequestCorrelation({ requestId: 'native-mutating-request', conversationId: 'native-chat',
      sessionId: session.id, messageId: 'mutation-message', tool: 'apply_patch', observedAt: Date.now() });
    expect(observeNativeSlotRequest({ requestId: 'native-mutating-request', conversationId: 'native-chat',
      sessionId: session.id, slot: 1, browserId: BROWSER_ID,
      bindingId: null, bindingEpoch: null })).toBe(true);
    slot = 1;
    installSlotRoutingBackend({ getSlotConfig: id => configs[id],
      slotOfSession: id => slotOfSession(id),
      connection: id => ({ slot: id, state: 'connected',
        browserId: id === 1 ? BROWSER_ID : null, seenAt: Date.now() }) });
    const ack = vi.mocked(acknowledgeToolInput);
    ack.mockImplementationOnce(async () => {
      await moveSessionToSlot(session.id, 1, 2, 'native-chat');
    });
    const mutation = vi.fn(async () => ok('must never mutate'));
    const result = await dispatch('apply_patch', { patch: 'test' }, null,
      'native-mutating-request', 'core', mutation);
    expect(result.isError).toBe(true);
    expect(mutation).not.toHaveBeenCalled();
    expect((await slotOfSession(session.id))).toBe(2);
    expect(requestCorrelation('native-mutating-request')?.sessionId).toBe(session.id);
  } finally {
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
    await rm(dir, { recursive: true, force: true });
  }
});

it('blocks the handler when a final awaited owner lookup returns stale Slot 1 after revocation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'marks-f1-f2-stale-admission-'));
  initDurableStore(dir);
  initSessionStore(dir);
  try {
    const session = await createSession({ conversationId: 'native-chat' });
    observeRequestCorrelation({ requestId: 'stale-final-gate', conversationId: 'native-chat',
      sessionId: session.id, messageId: 'mutation-message', tool: 'apply_patch', observedAt: Date.now() });
    expect(observeNativeSlotRequest({ requestId: 'stale-final-gate', conversationId: 'native-chat',
      sessionId: session.id, slot: 1, browserId: BROWSER_ID,
      bindingId: null, bindingEpoch: null })).toBe(true);
    slot = 1;
    let armed = false;
    let moved = false;
    const originalRevision = sessionStore.sessionSlotAuthorityRevision;
    vi.spyOn(sessionStore, 'sessionSlotAuthorityRevision').mockImplementation(id => {
      armed = true;
      return originalRevision(id);
    });
    installSlotRoutingBackend({ getSlotConfig: id => configs[id],
      slotOfSession: async () => {
        if (armed && !moved) {
          moved = true;
          await moveSessionToSlot(session.id, 1, 2, 'native-chat');
        }
        // Deliberately stale cached answer: source slot was 1 before await.
        return 1;
      },
      connection: id => ({ slot: id, state: 'connected',
        browserId: id === 1 ? BROWSER_ID : null, seenAt: Date.now() }) });
    const mutation = vi.fn(async () => ok('MUTATION_SHOULD_NOT_RUN'));
    const result = await dispatch('apply_patch', {}, null, 'stale-final-gate', 'core', mutation);
    expect(moved).toBe(true);
    expect(await slotOfSession(session.id)).toBe(2);
    expect(result.isError).toBe(true);
    expect(mutation).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('MUTATION_SHOULD_NOT_RUN');
  } finally {
    vi.restoreAllMocks();
    resetSessionStoreForTests();
    unsetSessionRootForTests();
    resetDurableForTests();
    await rm(dir, { recursive: true, force: true });
  }
});
