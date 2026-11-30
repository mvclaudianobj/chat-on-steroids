import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { deleteRecords } = vi.hoisted(() => ({ deleteRecords: vi.fn<(sessionId: string) => Promise<number>>() }));
vi.mock('../src/main/brain/claude-mem-import.js', () => ({
  deleteClaudeMemSessionRecords: (sessionId: string) => deleteRecords(sessionId)
}));

import { createSession, deleteSession, getSession, initSessionStore, resetSessionStoreForTests, sessionsRoot } from '../src/main/session/store.js';

const folders: string[] = [];
afterEach(() => {
  deleteRecords.mockReset();
  resetSessionStoreForTests();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('session deletion and claude-mem cleanup staging', () => {
  it('stages the cleanup before removing the transcript', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'marks-session-delete-brain-')); folders.push(folder);
    initSessionStore(folder);
    const session = await createSession({ reservedId: 'delete-brain-0001' });
    deleteRecords.mockImplementation(async id => {
      expect(id).toBe(session.id);
      expect(existsSync(path.join(sessionsRoot(), id, 'events.jsonl'))).toBe(true);
      return 0;
    });

    await deleteSession(session.id);

    expect(deleteRecords).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(sessionsRoot(), session.id))).toBe(false);
  });

  it('preserves the transcript and session when durable cleanup staging fails', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'marks-session-delete-brain-fail-')); folders.push(folder);
    initSessionStore(folder);
    const session = await createSession({ reservedId: 'delete-brain-0002' });
    deleteRecords.mockRejectedValue(new Error('cleanup journal unavailable'));

    await expect(deleteSession(session.id)).rejects.toThrow('cleanup journal unavailable');

    expect(existsSync(path.join(sessionsRoot(), session.id, 'events.jsonl'))).toBe(true);
    await expect(getSession(session.id)).resolves.toMatchObject({ id: session.id });
  });
});
