import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, readDurable, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { initWorkerArchivePath, resetWorkerArchiveForTests } from '../src/main/worker-archive.js';
import { appendEvent, createSession, deleteSession, getSession, initSessionStore, listSessionPage, readRecentEvents, resetSessionStoreForTests, setSessionArchived } from '../src/main/session/store.js';
import { archiveSessionLocally, familyArchiveUndoUntil, loadLocalArchiveFamilyState } from '../src/main/session/local-archive.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir = '';
beforeEach(async () => {
  dir = await makeTempDir('marks-local-archive-');
  vi.stubEnv('HOME', dir);
  vi.stubEnv('XDG_CONFIG_HOME', `${dir}/config`);
  vi.stubEnv('XDG_DATA_HOME', `${dir}/data`);
  initConfigPath(dir);
  initDurableStore(dir);
  initSessionStore(dir);
  initWorkerArchivePath(dir);
  resetWorkerArchiveForTests();
  await saveConfig(defaultConfig());
});
afterEach(async () => {
  await flushDurable();
  resetWorkerArchiveForTests();
  resetSessionStoreForTests();
  resetDurableForTests();
  vi.unstubAllEnvs();
  await removeTempDir(dir);
});

const DAY = 86_400_000;

function familyLedger(owner: { id: string; conversationId: string; archivedAt: number },
  workers: Array<{ id: string; conversationId: string; archivedAt: number }>,
  options: { createdAt: number; undoUntil?: number | null; id?: string }) {
  const id = options.id ?? 'family-ledger-test';
  return {
    version: 1,
    nextSequence: 2,
    batches: [{
      id,
      ownerSessionId: owner.id,
      ownerConversationId: owner.conversationId,
      createdAt: options.createdAt,
      sequence: 1,
      ...(options.undoUntil !== undefined ? { undoUntil: options.undoUntil } : {}),
      state: 'committed',
      items: [
        ...workers.map(worker => ({
          sessionId: worker.id,
          conversationId: worker.conversationId,
          role: 'worker',
          agentId: 'worker-1',
          runId: 'run-1',
          updatedAtBefore: 1,
          archivedAtBefore: null,
          archivedAtAfter: worker.archivedAt
        })),
        {
          sessionId: owner.id,
          conversationId: owner.conversationId,
          role: 'owner',
          updatedAtBefore: 1,
          archivedAtBefore: null,
          archivedAtAfter: owner.archivedAt
        }
      ],
      providerPending: false,
      providerRestorePending: false,
      providerArchiveSourceKey: `family:${id}:archive`,
      providerRestoreSourceKey: `family:${id}:restore`
    }]
  };
}

describe('durable local session archive', () => {
  it('separates ordinary and worker rows with independent totals and preserves transcript, project and identity', async () => {
    const ordinary = await createSession({ title: 'My ordinary chat', conversationId: 'ordinary-chat' });
    const worker = await createSession({ title: 'My worker', conversationId: 'worker-chat', origin: {
      kind: 'worker', fromSessionId: ordinary.id, agentId: 'worker-1', task: 'Deliver work'
    } });
    await appendEvent(worker.id, { time: Date.now(), source: 'app', kind: 'note', message: { text: 'Unique history', chars: 14, truncated: false } });
    const original = await getSession(worker.id);
    await setSessionArchived(worker.id, true);
    expect((await listSessionPage({ limit: 10 })).sessions.map(row => row.id)).toEqual([ordinary.id]);
    expect((await listSessionPage({ limit: 10 })).total).toBe(1);
    const archived = await listSessionPage({ archived: true, limit: 10 });
    expect(archived.total).toBe(1);
    expect(archived.sessions[0]).toMatchObject({ id: worker.id, events: original!.events, origin: original!.origin });
    resetSessionStoreForTests();
    expect((await listSessionPage({ archived: true, limit: 10 })).sessions[0]?.id).toBe(worker.id);
    await setSessionArchived(worker.id, false);
    expect((await listSessionPage({ archived: true, limit: 10 })).total).toBe(0);
    expect((await listSessionPage({ limit: 10 })).total).toBe(2);
    expect((await getSession(worker.id))?.events).toBe(original!.events);
  });

  it('is idempotent, rejects guarded actions and paginates archived results by cursor', async () => {
    const first = await createSession({ title: 'Alpha' });
    const second = await createSession({ title: 'Beta' });
    await expect(setSessionArchived(first.id, true, async () => 'Pending approval')).rejects.toThrow('Pending approval');
    expect((await getSession(first.id))?.archivedAt).toBeUndefined();
    await setSessionArchived(first.id, true);
    const before = (await getSession(first.id))!.archivedAt;
    await setSessionArchived(first.id, true);
    expect((await getSession(first.id))!.archivedAt).toBe(before);
    await setSessionArchived(second.id, true);
    const page = await listSessionPage({ archived: true, limit: 1 });
    expect(page.total).toBe(2);
    expect(page.nextCursor).toBeTruthy();
    const next = await listSessionPage({ archived: true, limit: 1, cursor: page.nextCursor! });
    expect(next.sessions).toHaveLength(1);
    expect(next.sessions[0]!.id).not.toBe(page.sessions[0]!.id);
    expect((await listSessionPage({ archived: true, search: 'alpha', limit: 5 })).sessions.map(s => s.id)).toEqual([first.id]);
  });

  it('keeps archived history until explicit deletion and preserves the legacy family undo window', async () => {
    const archived = await createSession({ title: 'Keep this history' });
    await appendEvent(archived.id, { time: Date.now(), source: 'app', kind: 'note', message: { text: 'Durable history', chars: 15, truncated: false } });
    await setSessionArchived(archived.id, true);
    expect((await listSessionPage({ archived: true, limit: 10 })).sessions.map(row => row.id)).toContain(archived.id);

    const createdAt = 1_000;
    expect(familyArchiveUndoUntil(createdAt, 7)).toBe(createdAt + 30 * 86_400_000);
    expect(familyArchiveUndoUntil(createdAt, 90)).toBe(createdAt + 90 * 86_400_000);
    expect(familyArchiveUndoUntil(createdAt, 0)).toBeNull();

    await deleteSession(archived.id);
    expect(await getSession(archived.id)).toBeNull();
  });

  it('migrates a legacy family ledger without undoUntil using the retained Undo preference', async () => {
    const owner = await createSession({ title: 'Legacy owner', conversationId: 'legacy-owner-chat' });
    const createdAt = 1_000;
    const legacy = familyLedger({ id: owner.id, conversationId: 'legacy-owner-chat', archivedAt: 2_000 }, [], {
      createdAt,
      id: 'legacy-family-without-undo'
    });
    delete (legacy.batches[0] as Partial<typeof legacy.batches[0]>).sequence;
    await saveConfig({ ...defaultConfig(), ui: { ...defaultConfig().ui, archiveRetentionDays: 90 } });
    await writeDurableNow('archive-family', legacy);

    expect(await loadLocalArchiveFamilyState()).toBe(true);
    const migrated = await readDurable<typeof legacy>('archive-family');
    expect(migrated?.batches[0]).toMatchObject({
      sequence: 1,
      undoUntil: createdAt + 90 * DAY,
      providerArchiveSourceKey: 'family:legacy-family-without-undo:archive',
      providerRestoreSourceKey: 'family:legacy-family-without-undo:restore'
    });
  });

  it('restores an archived owner family when Undo is still inside its deadline', async () => {
    const owner = await createSession({ title: 'Undo owner', conversationId: 'undo-owner-chat' });
    const worker = await createSession({ title: 'Undo worker', conversationId: 'undo-worker-chat', origin: {
      kind: 'worker', fromSessionId: owner.id, agentId: 'worker-1', task: 'Keep this worker history'
    } });
    await appendEvent(owner.id, { time: 1, source: 'app', kind: 'note', message: { text: 'Owner history', chars: 13, truncated: false } });
    await appendEvent(worker.id, { time: 2, source: 'app', kind: 'note', message: { text: 'Worker history', chars: 14, truncated: false } });
    const archivedWorker = await setSessionArchived(worker.id, true);
    const archivedOwner = await setSessionArchived(owner.id, true);
    const now = Date.now();
    await writeDurableNow('archive-family', familyLedger(
      { id: owner.id, conversationId: owner.conversationId!, archivedAt: archivedOwner.archivedAt! },
      [{ id: worker.id, conversationId: worker.conversationId!, archivedAt: archivedWorker.archivedAt! }],
      { createdAt: now - DAY, undoUntil: now + DAY, id: 'undo-before-deadline' }
    ));
    expect(await loadLocalArchiveFamilyState()).toBe(true);

    const restored = await archiveSessionLocally(owner.id, false);
    expect(restored.archivedAt).toBeUndefined();
    expect((await getSession(worker.id))?.archivedAt).toBeUndefined();
    expect((await readRecentEvents(owner.id, 20)).some(event => event.kind === 'note' && event.message.text === 'Owner history')).toBe(true);
    expect((await readRecentEvents(worker.id, 20)).some(event => event.kind === 'note' && event.message.text === 'Worker history')).toBe(true);
    expect((await listSessionPage({ archived: true, limit: 10 })).total).toBe(0);
    expect((await listSessionPage({ limit: 10 })).total).toBe(2);
    expect((await readDurable<{ batches: Array<{ state: string }> }>('archive-family'))?.batches[0]?.state).toBe('undone');
  });

  it('keeps archived history after the Undo deadline has expired', async () => {
    const owner = await createSession({ title: 'Expired Undo owner', conversationId: 'expired-undo-owner-chat' });
    await appendEvent(owner.id, { time: 3, source: 'app', kind: 'note', message: { text: 'Still retained', chars: 14, truncated: false } });
    const archived = await setSessionArchived(owner.id, true);
    const now = Date.now();
    await writeDurableNow('archive-family', familyLedger(
      { id: owner.id, conversationId: owner.conversationId!, archivedAt: archived.archivedAt! }, [],
      { createdAt: now - 60 * DAY, undoUntil: now - 30 * DAY, id: 'undo-expired' }
    ));
    expect(await loadLocalArchiveFamilyState()).toBe(true);

    await expect(archiveSessionLocally(owner.id, false)).rejects.toThrow(
      'The owner-family Undo window has expired; the archived history remains until explicit deletion'
    );
    expect((await getSession(owner.id))?.archivedAt).toBe(archived.archivedAt);
    expect((await readRecentEvents(owner.id, 20)).some(event => event.kind === 'note' && event.message.text === 'Still retained')).toBe(true);
    expect((await listSessionPage({ archived: true, limit: 10 })).sessions.map(row => row.id)).toContain(owner.id);
    expect((await readDurable<{ batches: Array<{ state: string }> }>('archive-family'))?.batches[0]?.state).toBe('committed');
  });
});
