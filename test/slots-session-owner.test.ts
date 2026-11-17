import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSession, getSession, initSessionStore, moveSessionToSlot,
  resetSessionStoreForTests, slotOfSession } from '../src/main/session/store.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await makeTempDir('marks-slots-session-');
  initSessionStore(dir);
});
afterEach(async () => {
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

describe('durable browser/account owner slots', () => {
  it('keeps legacy/new chat ownership at slot 1 until explicitly assigned', async () => {
    const first = await createSession({ title: 'legacy' });
    expect(first.slot).toBe(1);
    expect(await slotOfSession(first.id)).toBe(1);
    expect(await slotOfSession('absent-id')).toBeNull();
  });

  it('persists an explicit new-chat slot and rechecks exact CAS on moves', async () => {
    const second = await createSession({ title: 'secondary', slot: 2 });
    expect(await slotOfSession(second.id)).toBe(2);
    await expect(moveSessionToSlot(second.id, 1, 3, null)).rejects.toThrow(/Session changed/);
    expect(await slotOfSession(second.id)).toBe(2);
    const moved = await moveSessionToSlot(second.id, 2, 3, null);
    expect(moved.slot).toBe(3);
    resetSessionStoreForTests();
    expect((await getSession(second.id))?.slot).toBe(3);
  });

  it('will not silently move a linked session with a stale conversation identity', async () => {
    const second = await createSession({ title: 'linked', slot: 2, conversationId: 'known-conversation' });
    await expect(moveSessionToSlot(second.id, 2, 1, 'other-conversation')).rejects.toThrow(/Session changed/);
    expect(await slotOfSession(second.id)).toBe(2);
    expect((await moveSessionToSlot(second.id, 2, 1, 'known-conversation')).slot).toBe(1);
  });

  it('inherits the original browser slot for a branch and refuses an inconsistent override', async () => {
    const source = await createSession({ title: 'source', slot: 3 });
    const inherited = await createSession({ title: 'branch', origin: {
      kind: 'desktop', fromSessionId: source.id, agentId: null, task: ''
    } });
    expect(inherited.slot).toBe(3);
    await expect(createSession({ title: 'invalid branch', slot: 2, origin: {
      kind: 'desktop', fromSessionId: source.id, agentId: null, task: ''
    } })).rejects.toThrow(/Branch must keep its source slot/);
  });
});
