import { mkdtemp, rm, rename as nativeRename } from 'node:fs/promises';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendEvent, createSession, endSession, getSession, initSessionStore, onCommittedTurnEnd, onCommittedTurnStart, readRecentEvents,
  onSessionEnded, onSessionRebound, onSessionReopening, rebindSession, reopenSession,
  resetSessionStoreForTests } from '../src/main/session/store.js';
import { approvalBlanketFor, authorizeApprovalBlanketOnce, grantApprovalBlanket, initApprovalBlanket,
  resetApprovalBlanketForTests } from '../src/main/approval-blanket.js';
import { installApprovalBlanketLifecycle } from '../src/main/approval-blanket-lifecycle.js';

let dir = '';
const disposers: Array<() => void> = [];
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'blanket-lifecycle-'));
  initSessionStore(dir);
  initApprovalBlanket(dir);
});
afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.restoreAllMocks(); resetApprovalBlanketForTests(); resetSessionStoreForTests();
  await rm(dir, { recursive: true, force: true });
});

const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const nextConversationId = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';

/** Fail only Blanket's durable rename, never the session metadata or transcript. */
function failBlanketPersist(): void {
  vi.spyOn(fs, 'rename').mockImplementation(async (...args) => {
    if (String(args[1]).endsWith('/approval-blanket.json')) throw new Error('simulated ENOSPC');
    return nativeRename(...args);
  });
}

async function fencedAfterFailure(sessionId: string, turnId = 'turn-1'): Promise<void> {
  const identity = { sessionId, conversationId, turnId, runId: 'run-1' };
  await expect(approvalBlanketFor(identity)).rejects.toThrow(/fenced/i);
  await expect(grantApprovalBlanket('chat', identity)).rejects.toThrow(/fenced/i);
  await expect(authorizeApprovalBlanketOnce(['Tool: exec_command', 'cmd: npm test'], true, identity, () => true,
    undefined, 'Tool: exec_command cmd: npm test', true))
    .rejects.toThrow(/fenced/i);
}

function deferred(): { entered: Promise<void>; enter: () => void; held: Promise<void>; release: () => void } {
  let enter!: () => void, release!: () => void;
  return { entered: new Promise<void>(resolve => { enter = resolve; }), enter,
    held: new Promise<void>(resolve => { release = resolve; }), release };
}

describe('approval lifecycle durable barriers', () => {
  it('FAIL-FIRST: a failed revoke after committed turn_end neither lies about append nor suppresses Brain', async () => {
    const session = await createSession({ conversationId });
    await grantApprovalBlanket('task', { sessionId: session.id, conversationId, turnId: 'turn-1', runId: 'run-1' });
    disposers.push(installApprovalBlanketLifecycle());
    let brainObserved = 0;
    disposers.push(onCommittedTurnEnd(() => { brainObserved++; }));
    failBlanketPersist();
    const committed = await appendEvent(session.id, { kind: 'turn_end', turnId: 'turn-1', outcome: 'completed', time: Date.now(), source: 'app' });
    expect(committed.kind).toBe('turn_end');
    expect(brainObserved).toBe(1);
    const events = await readRecentEvents(session.id, 10, { kinds: ['turn_end'] });
    expect(events.filter(row => row.kind === 'turn_end' && row.turnId === 'turn-1')).toHaveLength(1);
    await fencedAfterFailure(session.id);
  });

  it('FAIL-FIRST: an endSession revoke storage failure is not a false post-commit failure', async () => {
    const session = await createSession({ conversationId });
    await grantApprovalBlanket('chat', { sessionId: session.id, conversationId, turnId: 'turn-1', runId: 'run-1' });
    disposers.push(installApprovalBlanketLifecycle());
    let otherObserver = 0;
    disposers.push(onSessionEnded(() => { otherObserver++; }));
    failBlanketPersist();
    await expect(endSession(session.id, true)).resolves.toBeUndefined();
    expect((await getSession(session.id))?.endedAt).not.toBeNull();
    expect(otherObserver).toBe(1);
    await fencedAfterFailure(session.id);
  });

  it('FAIL-FIRST: reopen refuses a failed pre-commit revoke without reviving authority', async () => {
    const session = await createSession({ conversationId });
    await endSession(session.id, true);
    await grantApprovalBlanket('chat', { sessionId: session.id, conversationId, turnId: 'turn-1', runId: 'run-1' });
    disposers.push(installApprovalBlanketLifecycle());
    failBlanketPersist();
    await expect(reopenSession(session.id)).rejects.toThrow('simulated ENOSPC');
    expect((await getSession(session.id))?.endedAt).not.toBeNull();
    await fencedAfterFailure(session.id);
  });

  it('FAIL-FIRST: a rebind revoke failure cannot report false failure after moving to B', async () => {
    const session = await createSession({ conversationId });
    await grantApprovalBlanket('chat', { sessionId: session.id, conversationId, turnId: 'turn-1', runId: 'run-1' });
    disposers.push(installApprovalBlanketLifecycle());
    let otherObserver = 0;
    disposers.push(onSessionRebound(() => { otherObserver++; }));
    failBlanketPersist();
    await expect(rebindSession(session.id, conversationId, nextConversationId)).resolves.toBe(true);
    expect((await getSession(session.id))?.conversationId).toBe(nextConversationId);
    expect(await rebindSession(session.id, conversationId, nextConversationId)).toBe(false);
    expect(otherObserver).toBe(1);
    await fencedAfterFailure(session.id);
  });
  it('awaits the committed terminal-turn revocation observer before acknowledging append', async () => {
    const session = await createSession({ conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
    const gate = deferred(); let acknowledged = false;
    disposers.push(onCommittedTurnEnd(async () => { gate.enter(); await gate.held; }));
    const pending = appendEvent(session.id, { kind: 'turn_end', turnId: 'task-1', outcome: 'completed', time: Date.now(), source: 'app' });
    void pending.then(() => { acknowledged = true; });
    await gate.entered;
    expect(acknowledged).toBe(false);
    gate.release(); await pending;
    expect(acknowledged).toBe(true);
  });

  it('awaits observers of an exact committed turn_start before acknowledging append', async () => {
    const session = await createSession({ conversationId });
    const gate = deferred(); let acknowledged = false;
    disposers.push(onCommittedTurnStart(async (id, chatId, event) => {
      expect(id).toBe(session.id);
      expect(chatId).toBe(conversationId);
      expect(event.turnId).toBe('new-turn');
      gate.enter(); await gate.held;
    }));
    const pending = appendEvent(session.id, { kind: 'turn_start', turnId: 'new-turn', time: Date.now(), source: 'extension' });
    void pending.then(() => { acknowledged = true; });
    await gate.entered;
    expect(acknowledged).toBe(false);
    gate.release(); await pending;
    expect(acknowledged).toBe(true);
  });

  it('waits for a durable end-session revoke instead of finishing while it is pending', async () => {
    const session = await createSession({ conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
    const gate = deferred(); let finished = false;
    disposers.push(onSessionEnded(async () => { gate.enter(); await gate.held; }));
    const pending = endSession(session.id, true).then(() => { finished = true; });
    await gate.entered;
    expect(finished).toBe(false);
    gate.release(); await pending;
    expect(finished).toBe(true);
  });

  it('refuses reopen if revocation persistence fails and keeps the session ended', async () => {
    const session = await createSession({ conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
    await endSession(session.id, true);
    disposers.push(onSessionReopening(async () => { throw new Error('revocation storage unavailable'); }));
    await expect(reopenSession(session.id)).rejects.toThrow('revocation storage unavailable');
    expect((await getSession(session.id))?.endedAt).not.toBeNull();
  });

  it('awaits a chat-rebind revoke before acknowledging the move to another conversation', async () => {
    const source = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const session = await createSession({ conversationId: source });
    const gate = deferred(); let finished = false;
    disposers.push(onSessionRebound(async () => { gate.enter(); await gate.held; }));
    const pending = rebindSession(session.id, source, 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee').then(() => { finished = true; });
    await gate.entered;
    expect(finished).toBe(false);
    gate.release(); await pending;
    expect(finished).toBe(true);
  });
});
