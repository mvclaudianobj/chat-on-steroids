import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as durable from '../src/main/durable.js';
import * as requestPlans from '../src/main/session/request-plans.js';
import * as agents from '../src/main/agents.js';
import * as logger from '../src/main/logger.js';
import { providerSessionDiagnostic, providerSessionKey } from '../src/main/mcp/provider-session.js';
import { observeProviderSessionRequest, observeRequestCorrelation, requestCorrelation,
  awaitRequestCorrelation, resetCorrelationRegistryForTests, restoreRequestCorrelations } from '../src/main/session/correlation.js';
import { createSession, flushSessions, initSessionStore, moveSessionToSlot, rebindSession, resetSessionStoreForTests,
  unsetSessionRootForTests } from '../src/main/session/store.js';
import type { SurfaceId } from '../src/main/mcp/surfaces.js';
import { flushRecorder, resetRecorderForTests } from '../src/main/session/recorder.js';
import * as sessionStore from '../src/main/session/store.js';

let directory: string;
const meta = (session = 'opaque-chat-a', subject = 'opaque-user') => ({ params: {
  _meta: { 'openai/session': session, 'openai/subject': subject }
} });
const routeScope = { slot: 1 as const, endpointGeneration: 'a'.repeat(32) };
const scopedKey = (surface: SurfaceId, profile: string | null, headers: Parameters<typeof providerSessionKey>[2],
  body: unknown, scope: Parameters<typeof providerSessionKey>[4] = routeScope) =>
  providerSessionKey(surface, profile, headers, body, scope);
const key = (surface: SurfaceId = 'core', session = 'opaque-chat-a', profile = 'profile-a') =>
  scopedKey(surface, profile, {}, meta(session))!;
async function prove(requestId = 'native-a', conversationId = 'chat-a') {
  const session = await createSession({ conversationId });
  observeRequestCorrelation({ requestId, conversationId, sessionId: session.id,
    messageId: `message-${requestId}`, tool: '', observedAt: Date.now() });
  return session;
}
beforeEach(async () => {
  resetCorrelationRegistryForTests();
  directory = await mkdtemp(path.join(tmpdir(), 'cos-provider-session-'));
  durable.initDurableStore(directory);
  initSessionStore(directory);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await flushRecorder();
  await flushSessions();
  await durable.flushDurable();
  resetCorrelationRegistryForTests();
  resetRecorderForTests();
  resetSessionStoreForTests();
  unsetSessionRootForTests();
  durable.resetDurableForTests();
  await rm(directory, { recursive: true, force: true });
});

it('accepts only host metadata and isolates the Setup, surface, subject and conversation', () => {
  const base = key();
  expect(base).toMatch(/^[a-f0-9]{64}$/);
  expect(new Set([base, key('plugins'), key('desktop'), key('core', 'opaque-chat-b'),
    key('core', 'opaque-chat-a', 'profile-b'), scopedKey('core', 'profile-a', {}, meta('opaque-chat-a', 'other-user'))]).size).toBe(6);
  expect(scopedKey('core', 'profile-a', {}, { params: { arguments: meta().params } })).toBeNull();
  expect(scopedKey('core', 'profile-a', {}, { params: { _meta: { sessionId: 'generic-id' } } })).toBeNull();
  expect(scopedKey('core', 'profile-a', { 'x-openai-session': 'different' }, meta())).toBeNull();
  expect(scopedKey('core', 'profile-a', { 'x-openai-subject': ['opaque-user', 'opaque-user'] }, meta())).toBeNull();
  expect(scopedKey('core', 'profile-a', {}, meta('x'.repeat(513)))).toBeNull();
});

it('isolates identical provider conversation metadata by slot and endpoint generation', () => {
  const source = meta('same-conversation', 'same-user');
  const one = scopedKey('core', 'shared-setup', {}, source, routeScope);
  const two = scopedKey('core', 'shared-setup', {}, source,
    { slot: 2, endpointGeneration: routeScope.endpointGeneration });
  const restarted = scopedKey('core', 'shared-setup', {}, source,
    { slot: 1, endpointGeneration: 'b'.repeat(32) });
  expect(new Set([one, two, restarted]).size).toBe(3);
  expect(scopedKey('core', 'shared-setup', {}, source,
    { slot: 1, endpointGeneration: 'wrong' })).toBeNull();
});

it('does not learn another slot from the same native request id and provider metadata', async () => {
  const slotOne = await prove('native-shared', 'conversation-shared');
  const slotTwo = await createSession({ conversationId: 'conversation-slot-2' });
  await moveSessionToSlot(slotTwo.id, 1, 2, 'conversation-slot-2');
  const one = scopedKey('core', 'shared-setup', {}, meta('shared-provider'), routeScope)!;
  const two = scopedKey('core', 'shared-setup', {}, meta('shared-provider'),
    { slot: 2, endpointGeneration: routeScope.endpointGeneration })!;
  expect(await observeProviderSessionRequest('native-shared', one, 1)).toBe('known');
  expect(await observeProviderSessionRequest('native-shared', two, 2)).toBe('refused');
  expect(await observeProviderSessionRequest('unproved-slot-2', two, 2)).toBe('unbound');
  expect(requestCorrelation('unproved-slot-2')).toBeNull();
  observeRequestCorrelation({ requestId: 'native-slot-2', conversationId: 'conversation-slot-2',
    sessionId: slotTwo.id, messageId: 'message-slot-2', tool: '', observedAt: Date.now() });
  expect(await observeProviderSessionRequest('native-slot-2', two, 2)).toBe('known');
  expect(await observeProviderSessionRequest('derived-slot-2', two, 2)).toBe('known');
  expect(requestCorrelation('derived-slot-2')?.sessionId).toBe(slotTwo.id);
  expect(await observeProviderSessionRequest('derived-slot-1', two, 1)).toBe('refused');
  expect(await observeProviderSessionRequest('derived-slot-1', one, 1)).toBe('known');
  expect(requestCorrelation('derived-slot-1')?.sessionId).toBe(slotOne.id);
});

it.each([1, 2] as const)('learns slot %i metadata after the native proof arrives late', async slot => {
  const conversationId = `late-slot-${slot}`;
  const nativeRequest = `native-late-${slot}`;
  const hiddenRequest = `hidden-late-${slot}`;
  const session = await createSession({ conversationId });
  if (slot === 2) await moveSessionToSlot(session.id, 1, 2, conversationId);
  const scoped = scopedKey('core', 'shared-setup', {}, meta('same-conversation'),
    { slot, endpointGeneration: routeScope.endpointGeneration })!;
  expect(await observeProviderSessionRequest(nativeRequest, scoped, slot)).toBe('unbound');
  expect(await observeProviderSessionRequest(hiddenRequest, scoped, slot)).toBe('unbound');
  expect(requestCorrelation(hiddenRequest)).toBeNull();
  const waiting = awaitRequestCorrelation(hiddenRequest, 5_000);
  observeRequestCorrelation({
    requestId: nativeRequest, conversationId, sessionId: session.id,
    messageId: `message-${nativeRequest}`, tool: '', observedAt: Date.now()
  });
  expect((await waiting)?.sessionId).toBe(session.id);
  expect(requestCorrelation(hiddenRequest)).toMatchObject({
    conversationId, sessionId: session.id, providerSessionAnchor: nativeRequest, providerSessionKey: scoped
  });
});

it('does not promote provisional Slot 2 metadata when Slot 1 provides the late native proof', async () => {
  const scopedTwo = scopedKey('core', 'shared-setup', {}, meta('same-conversation'),
    { slot: 2, endpointGeneration: routeScope.endpointGeneration })!;
  expect(await observeProviderSessionRequest('native-other-slot', scopedTwo, 2)).toBe('unbound');
  await prove('native-other-slot', 'slot-one-owner');
  expect(await observeProviderSessionRequest('native-other-slot', scopedTwo, 2)).toBe('refused');
  expect(await observeProviderSessionRequest('hidden-other-slot', scopedTwo, 2)).toBe('unbound');
  expect(requestCorrelation('hidden-other-slot')).toBeNull();
  expect(requestCorrelation('native-other-slot')?.providerSessionKeys ?? []).not.toContain(scopedTwo);
});

it('does not promote a slot-scoped derived alias into legacy authority on native proof', async () => {
  const session = await prove('scoped-native-anchor', 'scoped-native-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('derived-to-native'), routeScope)!;
  expect(await observeProviderSessionRequest('scoped-native-anchor', scoped, 1)).toBe('known');
  expect(await observeProviderSessionRequest('scoped-derived', scoped, 1)).toBe('known');
  expect(requestCorrelation('scoped-derived')?.providerSessionAnchor).toBe('scoped-native-anchor');
  observeRequestCorrelation({ requestId: 'scoped-derived', conversationId: 'scoped-native-chat',
    sessionId: session.id, messageId: 'new-native-proof', tool: '', observedAt: Date.now() });
  expect(requestCorrelation('scoped-derived')?.providerSessionAnchor).toBeUndefined();
  expect(requestCorrelation('scoped-derived')?.providerSessionKeys ?? []).not.toContain(scoped);
  await moveSessionToSlot(session.id, 1, 2, 'scoped-native-chat');
  await moveSessionToSlot(session.id, 2, 1, 'scoped-native-chat');
  expect(requestCorrelation('scoped-derived')?.sessionId).toBe(session.id);
  expect(requestCorrelation('scoped-derived')?.providerSessionKeys ?? []).not.toContain(scoped);
  await durable.flushDurable();
  resetCorrelationRegistryForTests();
  await restoreRequestCorrelations();
  expect(requestCorrelation('scoped-derived')?.sessionId).toBe(session.id);
  expect(requestCorrelation('scoped-derived')?.providerSessionKeys ?? []).not.toContain(scoped);
  expect(await observeProviderSessionRequest('unproved-promoted', scoped, 1)).toBe('unbound');
});

it('invalidates an unanchored pending scoped key across Slot 1→2→1 before late native proof', async () => {
  const session = await createSession({ conversationId: 'pending-aba-chat' });
  const scoped = scopedKey('core', 'profile-a', {}, meta('pending-aba'), routeScope)!;
  expect(await observeProviderSessionRequest('pending-native-aba', scoped, 1)).toBe('unbound');
  expect(await observeProviderSessionRequest('pending-hidden-aba', scoped, 1)).toBe('unbound');
  await moveSessionToSlot(session.id, 1, 2, 'pending-aba-chat');
  await moveSessionToSlot(session.id, 2, 1, 'pending-aba-chat');
  observeRequestCorrelation({ requestId: 'pending-native-aba', conversationId: 'pending-aba-chat',
    sessionId: session.id, messageId: 'late-native-after-move', tool: '', observedAt: Date.now() });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(requestCorrelation('pending-native-aba')?.providerSessionKeys ?? []).not.toContain(scoped);
  expect(requestCorrelation('pending-hidden-aba')).toBeNull();
  expect(requestCorrelation('pending-native-aba')?.sessionId).toBe(session.id);
});

it('rechecks the session slot after a stale asynchronous lookup during a move', async () => {
  const session = await prove('native-moving', 'moving-conversation');
  const scoped = scopedKey('core', 'profile-a', {}, meta('moving-provider'), routeScope)!;
  const real = sessionStore.slotOfSession;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const lookup = vi.spyOn(sessionStore, 'slotOfSession').mockImplementationOnce(async id => {
    const stale = await real(id);
    entered();
    await resume;
    return stale;
  });
  let pending: ReturnType<typeof observeProviderSessionRequest> | undefined;
  try {
    pending = observeProviderSessionRequest('native-moving', scoped, 1);
    await started;
    await moveSessionToSlot(session.id, 1, 2, 'moving-conversation');
  } finally {
    release();
  }
  expect(await pending).toBe('refused');
  lookup.mockRestore();
  expect(requestCorrelation('native-moving')?.providerSessionKeys ?? []).not.toContain(scoped);
  expect(await observeProviderSessionRequest('new-slot-request', scoped, 1)).toBe('unbound');
});

it('keeps the pending key when native evidence arrives during an awaited anchor lookup', async () => {
  const session = await prove('race-anchor', 'race-conversation');
  const scoped = scopedKey('core', 'profile-a', {}, meta('race-provider'), routeScope)!;
  expect(await observeProviderSessionRequest('race-anchor', scoped, 1)).toBe('known');
  const real = sessionStore.slotAuthorityOfSession;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const lookup = vi.spyOn(sessionStore, 'slotAuthorityOfSession').mockImplementationOnce(async id => {
    entered();
    await resume;
    return real(id);
  });
  let first: ReturnType<typeof observeProviderSessionRequest> | undefined;
  try {
    first = observeProviderSessionRequest('native-in-flight', scoped, 1);
    await started;
    observeRequestCorrelation({
      requestId: 'native-in-flight', conversationId: 'race-conversation', sessionId: session.id,
      messageId: 'native-mid-await', tool: '', observedAt: Date.now()
    });
  } finally {
    release();
  }
  expect(await first).toBe('refused');
  lookup.mockRestore();
  await vi.waitFor(() =>
    expect(requestCorrelation('native-in-flight')?.providerSessionKeys ?? []).toContain(scoped));
});

it('does not publish an old slot binding if the session moves during the durable commit', async () => {
  const session = await prove('native-commit-move', 'commit-move-conversation');
  const scoped = scopedKey('core', 'profile-a', {}, meta('commit-moving-provider'), routeScope)!;
  const actualWrite = durable.writeDurableNow;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (name, value) => {
    entered();
    await resume;
    return actualWrite(name, value);
  });
  let pending: ReturnType<typeof observeProviderSessionRequest> | undefined;
  try {
    pending = observeProviderSessionRequest('native-commit-move', scoped, 1);
    await started;
    await moveSessionToSlot(session.id, 1, 2, 'commit-move-conversation');
  } finally {
    release();
  }
  expect(await pending).toBe('refused');
  expect(requestCorrelation('native-commit-move')?.providerSessionKeys ?? []).not.toContain(scoped);
  expect(await observeProviderSessionRequest('new-commit-request', scoped, 1)).toBe('unbound');
  const saved = await durable.readDurable<{ entries: Array<{ providerSessionKeys?: string[] }> }>('request-correlations');
  expect(saved?.entries.some(item => item.providerSessionKeys?.includes(scoped))).toBe(false);
});

it('keeps a scoped alias provisional while native re-observation interleaves with the durable barrier', async () => {
  const session = await prove('native-provisional-race', 'provisional-race-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('provisional-race'), routeScope)!;
  const write = durable.writeDurableNow;
  let entered!: () => void, release!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (name, value) => {
    entered();
    await resume;
    return write(name, value);
  });
  const binding = observeProviderSessionRequest('native-provisional-race', scoped, 1);
  try {
    await paused;
    expect(observeRequestCorrelation({
      requestId: 'native-provisional-race', conversationId: 'provisional-race-chat',
      sessionId: session.id, messageId: 're-observed-native', tool: '', observedAt: Date.now() + 1
    })).toBe('same');
    expect(requestCorrelation('native-provisional-race')?.providerSessionKeys ?? []).not.toContain(scoped);
    const before = await durable.readDurable<{ entries: Array<{ providerSessionKeys?: string[] }> }>('request-correlations');
    expect(before?.entries.some(item => item.providerSessionKeys?.includes(scoped)) ?? false).toBe(false);
  } finally {
    release();
  }
  expect(await binding).toBe('known');
  expect(requestCorrelation('native-provisional-race')?.providerSessionKeys).toContain(scoped);
  expect(await observeProviderSessionRequest('derived-provisional-race', scoped, 1)).toBe('known');
});

it('restores no scoped alias after a restart between the durable barrier and owner validation', async () => {
  await prove('native-restart-pending', 'restart-pending-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('restart-pending'), routeScope)!;
  const write = durable.writeDurableNow;
  let entered!: () => void, release!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (name, value) => {
    await write(name, value);
    entered();
    await resume;
  });
  const binding = observeProviderSessionRequest('native-restart-pending', scoped, 1);
  try {
    await paused;
    const disk = await durable.readDurable<{ entries: Array<{ providerSessionKeys?: string[] }> }>('request-correlations');
    expect(disk?.entries.some(item => item.providerSessionKeys?.includes(scoped))).toBe(false);
    resetCorrelationRegistryForTests();
    await restoreRequestCorrelations();
    expect(requestCorrelation('native-restart-pending')?.providerSessionKeys ?? []).not.toContain(scoped);
    expect(await observeProviderSessionRequest('unproved-after-restart', scoped, 1)).toBe('unbound');
    expect(requestCorrelation('unproved-after-restart')).toBeNull();
  } finally {
    release();
  }
  expect(await binding).toBe('refused');
  expect(requestCorrelation('native-restart-pending')?.providerSessionKeys ?? []).not.toContain(scoped);
});

it('scrubs a staged scoped alias on restart when its native owner changed slot during the write', async () => {
  const session = await prove('native-staged-restart', 'staged-restart-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('staged-restart-provider'), routeScope)!;
  const actualWrite = durable.writeDurableNow;
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  let writes = 0;
  vi.spyOn(durable, 'writeDurableNow').mockImplementation(async (name, value) => {
    writes += 1;
    await actualWrite(name, value);
    if (writes === 2) { entered(); await resume; }
  });
  const pending = observeProviderSessionRequest('native-staged-restart', scoped, 1);
  try {
    await started;
    // The staged durable record has a slot attestation, but the live native
    // request has not received the key and cannot have indexed it.
    expect(requestCorrelation('native-staged-restart')?.providerSessionKeys ?? []).not.toContain(scoped);
    await moveSessionToSlot(session.id, 1, 2, 'staged-restart-chat');
    resetCorrelationRegistryForTests();
    await restoreRequestCorrelations();
    expect(requestCorrelation('native-staged-restart')?.providerSessionKeys ?? []).not.toContain(scoped);
    expect(await observeProviderSessionRequest('cross-slot-recovery', scoped, 2)).toBe('unbound');
    expect(requestCorrelation('cross-slot-recovery')).toBeNull();
  } finally {
    release();
  }
  expect(await pending).toBe('refused');
});

it('never restores a provisional alias after crash before validation when its slot is unchanged', async () => {
  const session = await prove('native-same-slot-crash', 'same-slot-crash-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('same-slot-crash'), routeScope)!;
  const actualWrite = durable.writeDurableNow;
  let entered!: () => void, release!: () => void;
  const stagedWritten = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  let writes = 0;
  vi.spyOn(durable, 'writeDurableNow').mockImplementation(async (name, value) => {
    writes++;
    await actualWrite(name, value);
    if (writes === 2) { entered(); await resume; }
  });
  const pending = observeProviderSessionRequest('native-same-slot-crash', scoped, 1);
  try {
    await stagedWritten;
    // The crash point: the provisional record is on disk, yet the native
    // session still belongs to the SAME slot. Slot equality is not commitment.
    const staged = await durable.readDurable<{ entries: Array<{
      requestId: string;
      providerSessionKeys?: string[];
      providerSessionKeyStates?: Record<string, string>;
    }> }>('request-correlations');
    const owner = staged?.entries.find(item => item.requestId === 'native-same-slot-crash');
    expect(owner?.providerSessionKeys).toContain(scoped);
    expect(owner?.providerSessionKeyStates?.[scoped]).toBe('provisional');
    expect(await sessionStore.slotOfSession(session.id)).toBe(1);
    expect(requestCorrelation('native-same-slot-crash')?.providerSessionKeys ?? []).not.toContain(scoped);
    resetCorrelationRegistryForTests();
    await restoreRequestCorrelations();
    expect(requestCorrelation('native-same-slot-crash')?.providerSessionKeys ?? []).not.toContain(scoped);
    expect(await observeProviderSessionRequest('unproved-same-slot-crash', scoped, 1)).toBe('unbound');
    expect(requestCorrelation('unproved-same-slot-crash')).toBeNull();
    const recovered = await durable.readDurable<{ entries: Array<{
      providerSessionKeys?: string[];
    }> }>('request-correlations');
    expect(recovered?.entries.some(item => item.providerSessionKeys?.includes(scoped))).toBe(false);
  } finally {
    release();
  }
  expect(await pending).toBe('refused');
});

it('repersists committed authority after a concurrent native snapshot overwrites its staged write', async () => {
  const session = await prove('native-commit-overwrite', 'commit-overwrite-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('commit-overwrite'), routeScope)!;
  const write = durable.writeDurableNow;
  let writes = 0;
  vi.spyOn(durable, 'writeDurableNow').mockImplementation(async (name, value) => {
    writes++;
    await write(name, value);
    if (writes === 3) {
      // Simulate an older native observation snapshot reaching the disk after
      // the committed candidate write, before its in-memory publication.
      const older = await durable.readDurable<{ entries: Array<{
        requestId: string;
        providerSessionKeys?: string[];
        providerSessionKeySlots?: Record<string, number>;
        providerSessionKeyStates?: Record<string, string>;
      }> }>('request-correlations');
      const row = older?.entries.find(item => item.requestId === 'native-commit-overwrite');
      if (row) {
        delete row.providerSessionKeys;
        delete row.providerSessionKeySlots;
        delete row.providerSessionKeyStates;
        await write(name, older);
      }
    }
  });
  expect(await observeProviderSessionRequest('native-commit-overwrite', scoped, 1)).toBe('known');
  expect(writes).toBeGreaterThanOrEqual(4);
  resetCorrelationRegistryForTests();
  await restoreRequestCorrelations();
  expect(requestCorrelation('native-commit-overwrite')?.sessionId).toBe(session.id);
  expect(requestCorrelation('native-commit-overwrite')?.providerSessionKeys ?? []).not.toContain(scoped);
  expect(await observeProviderSessionRequest('after-commit-overwrite', scoped, 1)).toBe('unbound');
});

it('does not expose a scoped alias when its durable promotion write fails', async () => {
  await prove('native-write-failure', 'write-failure-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('write-failure-provider'), routeScope)!;
  const actualWrite = durable.writeDurableNow;
  let writes = 0;
  vi.spyOn(durable, 'writeDurableNow').mockImplementation(async (name, value) => {
    writes += 1;
    if (writes === 2) throw new Error('staged write unavailable');
    return actualWrite(name, value);
  });
  await expect(observeProviderSessionRequest('native-write-failure', scoped, 1))
    .rejects.toThrow('staged write unavailable');
  expect(requestCorrelation('native-write-failure')?.providerSessionKeys ?? []).not.toContain(scoped);
  expect(await observeProviderSessionRequest('derived-after-failure', scoped, 1)).toBe('unbound');
  resetCorrelationRegistryForTests();
  await restoreRequestCorrelations();
  expect(requestCorrelation('native-write-failure')?.providerSessionKeys ?? []).not.toContain(scoped);
  expect(requestCorrelation('derived-after-failure')).toBeNull();
});

it('revokes a formerly committed scoped association after a new process starts', async () => {
  const native = await prove('native-validated-restart', 'validated-restart-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('validated-restart'), routeScope)!;
  expect(await observeProviderSessionRequest('native-validated-restart', scoped, 1)).toBe('known');
  const durableState = await durable.readDurable<{ entries: Array<{
    requestId: string;
    providerSessionKeyStates?: Record<string, string>;
  }> }>('request-correlations');
  expect(durableState?.entries.find(owner => owner.requestId === 'native-validated-restart')
    ?.providerSessionKeyStates?.[scoped]).toBe('committed');
  expect(await observeProviderSessionRequest('derived-validated-restart', scoped, 1)).toBe('known');
  await durable.flushDurable();
  resetCorrelationRegistryForTests();
  await restoreRequestCorrelations();
  expect(requestCorrelation('native-validated-restart')?.sessionId).toBe(native.id);
  expect(requestCorrelation('native-validated-restart')?.providerSessionKeys ?? []).not.toContain(scoped);
  expect(requestCorrelation('derived-validated-restart')).toBeNull();
  expect(await observeProviderSessionRequest('next-validated-restart', scoped, 1)).toBe('unbound');
});

it.each([false, true])('does not promote a restored revoked derived alias into legacy authority (ABA=%s)', async aba => {
  const session = await prove(`native-restore-anchor-${aba}`, `restore-chat-${aba}`);
  const alias = scopedKey('core', 'profile-a', {}, meta(`restore-provider-${aba}`), routeScope)!;
  const derivedId = `derived-restore-revoked-${aba}`;
  expect(await observeProviderSessionRequest(`native-restore-anchor-${aba}`, alias, 1)).toBe('known');
  expect(await observeProviderSessionRequest(derivedId, alias, 1)).toBe('known');
  expect(requestCorrelation(derivedId)?.providerSessionAnchor).toBe(`native-restore-anchor-${aba}`);
  await durable.flushDurable();
  const originalDisk = await durable.readDurable<{ version: number; complete: boolean;
    entries: Array<{ requestId: string; providerSessionAnchor?: string; providerSessionKey?: string }> }>('request-correlations');
  expect(originalDisk?.entries.find(row => row.requestId === derivedId)?.providerSessionKey).toBe(alias);
  // Restore must be order-independent: a saved derived row may precede its
  // original anchor in the on-disk ledger after compaction or migration.
  originalDisk!.entries.sort((a, b) => Number(b.requestId === derivedId) - Number(a.requestId === derivedId));
  if (aba) {
    await moveSessionToSlot(session.id, 1, 2, `restore-chat-${aba}`);
    await moveSessionToSlot(session.id, 2, 1, `restore-chat-${aba}`);
    // Simulate a disk snapshot written before the live move invalidated the
    // derived alias. Deliberately restore that exact older disk snapshot to
    // prove startup discards the derived row instead of trusting move cleanup.
    await durable.flushDurable();
  }
  await durable.writeDurableNow('request-correlations', originalDisk);
  resetCorrelationRegistryForTests();
  await restoreRequestCorrelations();
  expect(requestCorrelation(`native-restore-anchor-${aba}`)?.sessionId).toBe(session.id);
  expect(requestCorrelation(derivedId)).toBeNull();
  // Native proof for the same request remains legitimate and independent, but
  // it MUST NOT inherit the former scoped key as an unscoped provider alias.
  observeRequestCorrelation({ requestId: derivedId, conversationId: `restore-chat-${aba}`,
    sessionId: session.id, messageId: 'independent-native-proof', tool: '', observedAt: Date.now() });
  expect(requestCorrelation(derivedId)?.sessionId).toBe(session.id);
  expect(requestCorrelation(derivedId)?.providerSessionKeys ?? []).not.toContain(alias);
  expect(await observeProviderSessionRequest(`reused-provider-after-restore-${aba}`, alias, 1)).toBe('unbound');
  expect(requestCorrelation(`reused-provider-after-restore-${aba}`)).toBeNull();
  await durable.flushDurable();
  resetCorrelationRegistryForTests();
  await restoreRequestCorrelations();
  expect(requestCorrelation(derivedId)?.providerSessionKeys ?? []).not.toContain(alias);
  expect(requestCorrelation(`reused-provider-after-restore-${aba}`)).toBeNull();
});

it('refuses a committed alias after a durable 1→2→1 move in the same process', async () => {
  const session = await prove('native-aba-owner', 'aba-owner-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('aba-provider'), routeScope)!;
  expect(await observeProviderSessionRequest('native-aba-owner', scoped, 1)).toBe('known');
  const initial = await sessionStore.slotAuthorityOfSession(session.id);
  await moveSessionToSlot(session.id, 1, 2, 'aba-owner-chat');
  const middle = await sessionStore.slotAuthorityOfSession(session.id);
  await moveSessionToSlot(session.id, 2, 1, 'aba-owner-chat');
  const final = await sessionStore.slotAuthorityOfSession(session.id);
  expect([initial?.slot, middle?.slot, final?.slot]).toEqual([1, 2, 1]);
  expect(new Set([initial?.epoch, middle?.epoch, final?.epoch]).size).toBe(3);
  expect(await observeProviderSessionRequest('stale-aba-derived', scoped, 1)).toBe('unbound');
  expect(requestCorrelation('stale-aba-derived')).toBeNull();
});

it('immediately withdraws a live derived owner on both slot moves but keeps native proof', async () => {
  const session = await prove('native-live-revoke', 'live-revoke-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('live-revoke'), routeScope)!;
  expect(await observeProviderSessionRequest('native-live-revoke', scoped, 1)).toBe('known');
  expect(await observeProviderSessionRequest('derived-live-revoke', scoped, 1)).toBe('known');
  expect(requestCorrelation('derived-live-revoke')?.sessionId).toBe(session.id);
  await moveSessionToSlot(session.id, 1, 2, 'live-revoke-chat');
  expect(requestCorrelation('derived-live-revoke')).toBeNull();
  expect(requestCorrelation('native-live-revoke')?.sessionId).toBe(session.id);
  expect(requestCorrelation('native-live-revoke')?.providerSessionKeys ?? []).not.toContain(scoped);
  await moveSessionToSlot(session.id, 2, 1, 'live-revoke-chat');
  expect(requestCorrelation('derived-live-revoke')).toBeNull();
  expect(await observeProviderSessionRequest('derived-again-live-revoke', scoped, 1)).toBe('unbound');
  expect(requestCorrelation('derived-again-live-revoke')).toBeNull();
  expect(requestCorrelation('native-live-revoke')?.sessionId).toBe(session.id);
});

it('revokes an in-flight derived request during a slot move without restoring old authority', async () => {
  const session = await prove('native-pending-revoke', 'pending-revoke-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('pending-revoke'), routeScope)!;
  expect(await observeProviderSessionRequest('native-pending-revoke', scoped, 1)).toBe('known');
  const write = durable.writeDurableNow;
  let entered!: () => void, release!: () => void;
  const stopped = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (name, value) => {
    entered();
    await resume;
    return write(name, value);
  });
  const pending = observeProviderSessionRequest('derived-pending-revoke', scoped, 1);
  try {
    await stopped;
    expect(requestCorrelation('derived-pending-revoke')).toBeNull();
    await moveSessionToSlot(session.id, 1, 2, 'pending-revoke-chat');
    expect(requestCorrelation('derived-pending-revoke')).toBeNull();
    await moveSessionToSlot(session.id, 2, 1, 'pending-revoke-chat');
    expect(requestCorrelation('derived-pending-revoke')).toBeNull();
    expect(requestCorrelation('native-pending-revoke')?.sessionId).toBe(session.id);
  } finally {
    release();
  }
  expect(await pending).toBe('refused');
  expect(requestCorrelation('derived-pending-revoke')).toBeNull();
});

it('rejects committed disk state after a crash during 1→2→1 before compensation', async () => {
  const session = await prove('native-committed-crash', 'committed-crash-chat');
  const scoped = scopedKey('core', 'profile-a', {}, meta('committed-crash'), routeScope)!;
  const write = durable.writeDurableNow;
  let writes = 0;
  let committed!: () => void, release!: () => void;
  const atRename = new Promise<void>(resolve => { committed = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(durable, 'writeDurableNow').mockImplementation(async (name, value) => {
    writes++;
    await write(name, value);
    if (writes === 3) { committed(); await resume; }
  });
  const pending = observeProviderSessionRequest('native-committed-crash', scoped, 1);
  try {
    await atRename;
    const diskBefore = await durable.readDurable<{ entries: Array<{
      requestId: string;
      providerSessionKeyStates?: Record<string, string>;
      providerSessionKeyEpochs?: Record<string, string>;
      providerSessionSlotEpochs?: Record<string, string>;
    }> }>('request-correlations');
    const owner = diskBefore?.entries.find(item => item.requestId === 'native-committed-crash');
    expect(owner?.providerSessionKeyStates?.[scoped]).toBe('committed');
    expect(owner?.providerSessionKeyEpochs?.[scoped]).toMatch(/^[0-9a-f-]{36}$/);
    const originalSlotEpoch = owner?.providerSessionSlotEpochs?.[scoped];
    await moveSessionToSlot(session.id, 1, 2, 'committed-crash-chat');
    await moveSessionToSlot(session.id, 2, 1, 'committed-crash-chat');
    const afterMove = await sessionStore.slotAuthorityOfSession(session.id);
    expect(afterMove?.slot).toBe(1);
    expect(afterMove?.epoch).not.toBe(originalSlotEpoch);
    // Equivalent to a crash immediately after rename, before the old process's
    // compensation. The new process cannot trust the old committed epoch.
    resetCorrelationRegistryForTests();
    await restoreRequestCorrelations();
    expect(requestCorrelation('native-committed-crash')?.providerSessionKeys ?? []).not.toContain(scoped);
    expect(await observeProviderSessionRequest('after-aba-crash', scoped, 1)).toBe('unbound');
    expect(requestCorrelation('after-aba-crash')).toBeNull();
  } finally {
    release();
  }
  expect(await pending).toBe('refused');
});

it('rejects a new slot key when native ownership changes during an awaited slot lookup', async () => {
  const anchorSession = await prove('native-race-anchor', 'race-owner-one');
  const slotTwo = await createSession({ conversationId: 'race-owner-two' });
  await moveSessionToSlot(slotTwo.id, 1, 2, 'race-owner-two');
  const originalKey = scopedKey('core', 'profile-a', {}, meta('original-provider'), routeScope)!;
  const newKey = scopedKey('core', 'profile-a', {}, meta('new-provider'), routeScope)!;
  expect(await observeProviderSessionRequest('native-race-anchor', originalKey, 1)).toBe('known');
  expect(await observeProviderSessionRequest('race-derived', originalKey, 1)).toBe('known');
  expect(requestCorrelation('race-derived')?.sessionId).toBe(anchorSession.id);

  const actualSlotAuthority = sessionStore.slotAuthorityOfSession;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const lookup = vi.spyOn(sessionStore, 'slotAuthorityOfSession').mockImplementationOnce(async id => {
    entered();
    await resume;
    return actualSlotAuthority(id);
  });
  let pending: ReturnType<typeof observeProviderSessionRequest> | undefined;
  try {
    pending = observeProviderSessionRequest('race-derived', newKey, 1);
    await started;
    expect(observeRequestCorrelation({
      requestId: 'race-derived', conversationId: 'race-owner-two', sessionId: slotTwo.id,
      messageId: 'native-replacement', tool: '', observedAt: Date.now()
    })).toBe('stored');
  } finally {
    release();
  }
  expect(await pending).toBe('refused');
  lookup.mockRestore();
  expect(requestCorrelation('race-derived')?.sessionId).toBe(slotTwo.id);
  expect(requestCorrelation('race-derived')?.providerSessionKeys).not.toContain(newKey);
  expect(await observeProviderSessionRequest('another-slot-request', newKey, 2)).toBe('unbound');
});

it('reports only presence-level provider metadata for agents and never echoes opaque values', () => {
  const session = 'opaque-private-conversation-value';
  const subject = 'opaque-private-subject-value';
  const userAgent = 'ChatGPT/26.1120.50957 (Linux; x86_64)';
  const body = { method: 'tools/call', params: { name: 'agents', arguments: { action: 'status' }, _meta: {
    'openai/session': session, 'openai/subject': subject, 'openai/userAgent': userAgent
  } } };
  const line = providerSessionDiagnostic('core', body, 'request-id-private', providerSessionKey('core', 'profile-a', {}, body, { slot: 1, endpointGeneration: 'a'.repeat(32) }));
  expect(line).toContain('surface=core request_id=present openai_session=present openai_subject=present');
  expect(line).toContain('provider_key=valid user_agent_hint=chatgpt');
  expect(line).toContain('provider session is a scoped principal, not a transcript mapping');
  for (const raw of [session, subject, userAgent, 'request-id-private']) expect(line).not.toContain(raw);
});

it('reports missing, malformed and header-conflicting provider metadata without logging its values', () => {
  const body = { method: 'tools/call', params: { name: 'agents', arguments: { action: 'status' }, _meta: {
    'openai/session': 'opaque-private-session', 'openai/subject': 'opaque-private-subject',
    'openai/userAgent': 'Codex/1.0'
  } } };
  const line = providerSessionDiagnostic('core', body, null, providerSessionKey('core', 'profile-a', {
    'x-openai-session': 'contradictory-private-session'
  }, body, { slot: 1, endpointGeneration: 'a'.repeat(32) }));
  expect(line).toContain('request_id=missing openai_session=present openai_subject=present');
  expect(line).toContain('provider_key=unavailable user_agent_hint=codex');
  for (const raw of ['opaque-private-session', 'opaque-private-subject', 'contradictory-private-session']) expect(line).not.toContain(raw);
});

it('does not produce provider identity diagnostics for other tools or non-call messages', () => {
  const body = { method: 'tools/call', params: { name: 'read', _meta: {
    'openai/session': 'opaque-chat-a', 'openai/subject': 'opaque-user'
  } } };
  expect(providerSessionDiagnostic('core', body, 'request-id', key())).toBeNull();
  expect(providerSessionDiagnostic('core', { method: 'tools/list', params: {} }, null, null)).toBeNull();
});

it.each<[string, unknown]>([
  ['missing body', undefined], ['null body', null], ['empty body', {}], ['array body', []],
  ['empty params', { params: {} }], ['null metadata', { params: { _meta: null } }],
  ...['', ' ', '\t', '\n', '\r', '\u0000', '\u001f', '\u007f', 'embedded space'].flatMap<[string, unknown]>(value => [
    [`invalid session ${JSON.stringify(value)}`, meta(value)],
    [`invalid subject ${JSON.stringify(value)}`, meta('opaque-chat-a', value)]
  ])
])('rejects %s without creating a provider key', (_label, body) => {
  expect(scopedKey('core', 'profile-a', {}, body)).toBeNull();
  expect(requestCorrelation('unknown')).toBeNull();
});

it('keeps durable admission successful and logs a failed plan attachment', async () => {
  await prove();
  await observeProviderSessionRequest('native-a', key());
  const warning = vi.spyOn(logger, 'logWarn');
  vi.spyOn(requestPlans, 'attachRequestPlan').mockRejectedValueOnce(new Error('plan disk unavailable'));
  await expect(observeProviderSessionRequest('plan-failure', key())).resolves.toBe('known');
  expect(requestCorrelation('plan-failure')?.providerSessionAnchor).toBe('native-a');
  expect((await durable.readDurable<{ entries: unknown[] }>('request-correlations'))?.entries).toEqual(
    expect.arrayContaining([expect.objectContaining({ requestId: 'plan-failure', providerSessionAnchor: 'native-a' })]));
  await vi.waitFor(() => expect(warning).toHaveBeenCalledWith(
    'request plan attachment failed for plan-failure: plan disk unavailable'), { timeout: 10_000 });
});

it.each(['plan', 'worker'] as const)('does not block subsequent admissions on %s reconciliation', async kind => {
  await prove();
  await observeProviderSessionRequest('native-a', key());
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  if (kind === 'plan') vi.spyOn(requestPlans, 'attachRequestPlan').mockImplementationOnce(async () => {
    entered(); await resume; return 'missing';
  });
  else vi.spyOn(agents, 'reconcileAgentRequestOwners').mockImplementationOnce(async () => {
    entered(); await resume;
  });
  let admitted = false;
  const first = observeProviderSessionRequest('slow-reconciliation', key()).then(value => { admitted = true; return value; });
  let second: ReturnType<typeof observeProviderSessionRequest> | undefined;
  try {
    await started;
    second = observeProviderSessionRequest('next-admission', key());
    await vi.waitFor(() => expect(admitted).toBe(true), { timeout: 10_000 });
    expect(await second).toBe('known');
    expect(requestCorrelation('next-admission')?.providerSessionAnchor).toBe('native-a');
  } finally {
    release();
    await first;
    await second;
  }
});

it.each(['core', 'desktop', 'plugins'] as const)('lets a known native %s request bypass a slow commit while new bindings and derivations stay queued', async surface => {
  await prove();
  const b = await prove('fast-native-b', 'fast-chat-b');
  const firstKey = key(surface), secondKey = key(surface, 'fast-provider-b');
  const newKey = key(surface, 'fast-provider-new');
  await observeProviderSessionRequest('native-a', firstKey);
  await observeProviderSessionRequest('fast-native-b', secondKey);
  await observeProviderSessionRequest('known-derived-b', secondKey);
  const write = durable.writeDurableNow;
  let entered!: () => void, release!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const commit = vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (name, value) => {
    entered(); await resume; return write(name, value);
  });
  const slow = observeProviderSessionRequest('slow-derived-a', firstKey);
  let fast: ReturnType<typeof observeProviderSessionRequest> | undefined;
  let binding: ReturnType<typeof observeProviderSessionRequest> | undefined;
  let derived: ReturnType<typeof observeProviderSessionRequest> | undefined;
  let knownDerived: ReturnType<typeof observeProviderSessionRequest> | undefined;
  try {
    await paused;
    // Put mutating admissions ahead of the known request to prove it skips the whole queue.
    binding = observeProviderSessionRequest('fast-native-b', newKey);
    derived = observeProviderSessionRequest('queued-derived-b', secondKey);
    let derivedCompleted = false;
    knownDerived = observeProviderSessionRequest('known-derived-b', secondKey).then(status => { derivedCompleted = true; return status; });
    let completed = false;
    fast = observeProviderSessionRequest('fast-native-b', secondKey).then(status => { completed = true; return status; });
    await vi.waitFor(() => expect(completed).toBe(true), { timeout: 10_000 });
    expect(await fast).toBe('known');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(requestCorrelation('fast-native-b')).toMatchObject({ conversationId: 'fast-chat-b', sessionId: b.id });
    expect(requestCorrelation('fast-native-b')?.providerSessionKeys).not.toContain(newKey);
    expect(requestCorrelation('slow-derived-a')).toBeNull();
    expect(requestCorrelation('queued-derived-b')).toBeNull();
    expect(derivedCompleted).toBe(false);
  } finally {
    release();
    await Promise.all([slow, fast, binding, derived, knownDerived]);
  }
  expect(requestCorrelation('queued-derived-b')).toMatchObject({ sessionId: b.id, providerSessionAnchor: 'fast-native-b' });
  expect(requestCorrelation('fast-native-b')?.providerSessionKeys).toContain(newKey);
  expect(commit).toHaveBeenCalledTimes(3);
});

it.each(['core', 'desktop', 'plugins'] as const)('identifies a new %s request only after native proof established that surface binding', async surface => {
  const session = await prove();
  expect(await observeProviderSessionRequest('unbound', key(surface))).toBe('unbound');
  expect(requestCorrelation('unbound')).toBeNull();
  expect(await observeProviderSessionRequest('native-a', key(surface))).toBe('known');
  expect(await observeProviderSessionRequest('later', key(surface))).toBe('known');
  expect(requestCorrelation('later')).toMatchObject({ conversationId: 'chat-a', sessionId: session.id,
    providerSessionAnchor: 'native-a', providerSessionKey: key(surface) });
  expect((await durable.readDurable<{ entries: unknown[] }>('request-correlations'))?.entries).toEqual(
    expect.arrayContaining([expect.objectContaining({ requestId: 'later', providerSessionAnchor: 'native-a' })]));
});

it('cannot use a provider-derived request to establish a new surface or another provider binding', async () => {
  await prove();
  await observeProviderSessionRequest('native-a', key());
  await observeProviderSessionRequest('derived', key());
  expect(await observeProviderSessionRequest('derived', key('plugins'))).toBe('unbound');
  expect(await observeProviderSessionRequest('unbound-plugin', key('plugins'))).toBe('unbound');
  expect(requestCorrelation('unbound-plugin')).toBeNull();
});

it('keeps concurrent chats and their requests separate, including late page evidence', async () => {
  const a = await prove();
  const b = await prove('native-b', 'chat-b');
  await Promise.all([observeProviderSessionRequest('native-a', key()),
    observeProviderSessionRequest('native-b', key('core', 'opaque-chat-b'))]);
  await Promise.all([observeProviderSessionRequest('hidden-a', key()),
    observeProviderSessionRequest('hidden-b', key('core', 'opaque-chat-b'))]);
  expect(requestCorrelation('hidden-a')?.sessionId).toBe(a.id);
  expect(requestCorrelation('hidden-b')?.sessionId).toBe(b.id);
  const warning = vi.spyOn(logger, 'logWarn');
  expect(await observeProviderSessionRequest('hidden-a', key('core', 'opaque-chat-b'))).toBe('refused');
  expect(await observeProviderSessionRequest('hidden-a', key('core', 'opaque-chat-b'))).toBe('refused');
  expect(warning).toHaveBeenCalledExactlyOnceWith(
    'provider session binding ignored for request hidden-a; existing request owner disagrees with native anchor; dispatch uses existing request identity');
  expect(requestCorrelation('hidden-a')?.sessionId).toBe(a.id);
  expect(requestCorrelation('hidden-b')?.sessionId).toBe(b.id);
});

it('wakes a waiting request when native evidence later establishes its already observed provider key', async () => {
  await prove();
  await observeProviderSessionRequest('hidden', key());
  const waiting = awaitRequestCorrelation('hidden', 10_000);
  await observeProviderSessionRequest('native-a', key());
  expect((await waiting)?.providerSessionAnchor).toBe('native-a');
});

it('learns a binding when its first native page proof arrives after MCP ingress', async () => {
  const session = await createSession({ conversationId: 'late-chat' });
  expect(await observeProviderSessionRequest('late-native', key())).toBe('unbound');
  await observeProviderSessionRequest('late-hidden', key());
  const waiting = awaitRequestCorrelation('late-hidden', 10_000);
  observeRequestCorrelation({ requestId: 'late-native', conversationId: 'late-chat', sessionId: session.id,
    messageId: 'late-message', tool: '', observedAt: Date.now() });
  expect((await waiting)?.conversationId).toBe('late-chat');
});

it('persists bindings and provenance across restart without storing provider tokens', async () => {
  await prove();
  await observeProviderSessionRequest('native-a', key());
  await observeProviderSessionRequest('derived', key());
  await durable.flushDurable();
  const saved = await durable.readDurable('request-correlations');
  expect(JSON.stringify(saved)).not.toMatch(/opaque-chat|opaque-user|profile-a/);
  resetCorrelationRegistryForTests();
  await restoreRequestCorrelations();
  expect(requestCorrelation('derived')?.providerSessionAnchor).toBe('native-a');
  expect(await observeProviderSessionRequest('after-restart', key())).toBe('known');
});

it('refuses a provider binding shared by contradictory native owners, including after restart', async () => {
  await prove();
  await prove('native-b', 'chat-b');
  await observeProviderSessionRequest('native-a', key());
  await observeProviderSessionRequest('native-b', key());
  expect(await observeProviderSessionRequest('unknown', key())).toBe('refused');
  expect(requestCorrelation('unknown')).toBeNull();
  resetCorrelationRegistryForTests();
  await restoreRequestCorrelations();
  expect(await observeProviderSessionRequest('unknown-again', key())).toBe('refused');
});

it('keeps old frontend provenance after compaction and requires proof for the successor', async () => {
  const a = await prove();
  await observeProviderSessionRequest('native-a', key());
  await rebindSession(a.id, 'chat-a', 'chat-successor');
  await observeProviderSessionRequest('old-frontend', key());
  expect(requestCorrelation('old-frontend')).toMatchObject({ sessionId: a.id, conversationId: 'chat-a' });
  expect(await observeProviderSessionRequest('unproved-successor', key('core', 'opaque-chat-successor'))).toBe('unbound');
});

it('does not publish a derived owner before commit or retain it when that write fails', async () => {
  await prove();
  await observeProviderSessionRequest('native-a', key());
  const write = durable.writeDurableNow;
  let entered!: () => void, release!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(durable, 'writeDurableNow').mockImplementationOnce(async (name, value) => {
    entered(); await resume; return write(name, value);
  });
  let published = false;
  const waiting = awaitRequestCorrelation('paused', 10_000).then(owner => { published = true; return owner; });
  const pending = observeProviderSessionRequest('paused', key());
  await paused;
  expect(requestCorrelation('paused')).toBeNull();
  expect(published).toBe(false);
  release();
  expect(await pending).toBe('known');
  expect((await waiting)?.conversationId).toBe('chat-a');
  vi.spyOn(durable, 'writeDurableNow').mockRejectedValueOnce(new Error('disk unavailable'));
  await expect(observeProviderSessionRequest('failed', key())).rejects.toThrow('disk unavailable');
  expect(requestCorrelation('failed')).toBeNull();
});

it('gives later native proof precedence and disables a contradictory provider binding', async () => {
  await prove();
  const b = await createSession({ conversationId: 'chat-b' });
  await observeProviderSessionRequest('native-a', key());
  await observeProviderSessionRequest('derived', key());
  observeRequestCorrelation({ requestId: 'derived', conversationId: 'chat-b', sessionId: b.id,
    messageId: 'native-b-message', tool: '', observedAt: Date.now() });
  expect(requestCorrelation('derived')).toMatchObject({ conversationId: 'chat-b', sessionId: b.id });
  expect(requestCorrelation('derived')?.providerSessionAnchor).toBeUndefined();
  expect(await observeProviderSessionRequest('unknown', key())).toBe('refused');
});

it('does not restore an orphaned or damaged derivation as native ownership', async () => {
  await prove();
  await observeProviderSessionRequest('native-a', key());
  await observeProviderSessionRequest('derived', key());
  const saved = await durable.readDurable<{ version: number; complete: boolean; entries: Array<Record<string, unknown>> }>('request-correlations');
  saved!.entries.find(row => row.requestId === 'derived')!.providerSessionAnchor = 'absent-native-proof';
  await durable.writeDurableNow('request-correlations', saved);
  resetCorrelationRegistryForTests();
  await restoreRequestCorrelations();
  expect(requestCorrelation('derived')).toBeNull();
  expect(requestCorrelation('native-a')?.conversationId).toBe('chat-a');
});

it('drops damaged auxiliary keys while preserving the independently valid native owner', async () => {
  await prove();
  await observeProviderSessionRequest('native-a', key());
  const saved = await durable.readDurable<{ version: number; complete: boolean; entries: Array<Record<string, unknown>> }>('request-correlations');
  saved!.entries[0]!.providerSessionKeys = ['damaged'];
  await durable.writeDurableNow('request-correlations', saved);
  resetCorrelationRegistryForTests();
  await restoreRequestCorrelations();
  expect(requestCorrelation('native-a')?.conversationId).toBe('chat-a');
  expect(await observeProviderSessionRequest('unknown', key())).toBe('unbound');
});
