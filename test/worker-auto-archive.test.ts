import { describe, expect, it, vi } from 'vitest';
import { sweepCompletedWorkerChats } from '../src/main/worker-auto-archive.js';

const now = 12 * 60_000;
const idle = 'aaaaaaaa-1111-4222-8333-444444444444';
const fresh = 'bbbbbbbb-1111-4222-8333-444444444444';
const working = 'cccccccc-1111-4222-8333-444444444444';

describe('automatic finished worker reconciliation', () => {
  it('archives preexisting finished idle workers after two minutes, not fresh or active workers', async () => {
    const archive = vi.fn(async () => undefined);
    const queue = vi.fn();
    const log = vi.fn();
    const result = await sweepCompletedWorkerChats({
      now,
      delayMs: 2 * 60_000,
      candidates: [{ conversationId: idle, completedAt: now - 3 * 60_000 },
        { conversationId: fresh, completedAt: now - 30_000 },
        { conversationId: working, completedAt: now - 3 * 60_000 }],
      find: async conversationId => ({ id: conversationId, archivedAt: undefined,
        activeTurnId: conversationId === working ? 'still-running' : undefined, origin: { kind: 'worker' } }),
      archive,
      queue,
      log,
      warn: vi.fn()
    });
    expect(result).toEqual({ eligible: 1, archived: 1, pending: 0 });
    expect(archive).toHaveBeenCalledExactlyOnceWith(idle);
    expect(queue).toHaveBeenCalledExactlyOnceWith(idle, false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`worker archive: locally archived ${idle}`));
  });

  it('never archives a worker that failed the final safe archive guard, logging the failure once', async () => {
    const queue = vi.fn();
    const warn = vi.fn();
    const result = await sweepCompletedWorkerChats({ now, delayMs: 0,
      candidates: [{ conversationId: idle, completedAt: now - 3 * 60_000 }],
      find: async id => ({ id, origin: { kind: 'worker' } }),
      archive: async () => { throw Error('The chat is still active'); },
      queue, log: vi.fn(), warn });
    expect(result).toMatchObject({ archived: 0, pending: 1 });
    expect(queue).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('backfills distinct completed workers once, and skips missing, foreign and already archived chats', async () => {
    const archive = vi.fn(async () => undefined);
    const queue = vi.fn();
    const report = await sweepCompletedWorkerChats({
      now, delayMs: 60_000,
      candidates: [{ conversationId: idle, completedAt: 1_000 }, { conversationId: idle, completedAt: 1_000 },
        { conversationId: fresh, completedAt: 1_000 }, { conversationId: working, completedAt: 1_000 }],
      find: async id => id === idle ? { id, origin: { kind: 'worker' } }
        : id === fresh ? { id, archivedAt: 1_000, origin: { kind: 'worker' } }
        : { id, origin: { kind: 'desktop' } },
      archive, queue, log: vi.fn(), warn: vi.fn()
    });
    expect(report).toEqual({ eligible: 1, archived: 1, pending: 0 });
    expect(archive).toHaveBeenCalledTimes(1);
    expect(queue).toHaveBeenCalledExactlyOnceWith(idle, false);
  });

  it('manual action bypasses only the idle delay, never the active-turn guard', async () => {
    const archive = vi.fn(async () => undefined);
    const queue = vi.fn();
    const report = await sweepCompletedWorkerChats({
      now, delayMs: 120_000, manual: true,
      candidates: [{ conversationId: fresh, completedAt: now - 5_000 },
        { conversationId: working, completedAt: now - 5_000 }],
      find: async id => ({ id, origin: { kind: 'worker' },
        activeTurnId: id === working ? 'running' : undefined }),
      archive, queue, log: vi.fn(), warn: vi.fn()
    });
    expect(report).toEqual({ eligible: 1, archived: 1, pending: 0 });
    expect(archive).toHaveBeenCalledExactlyOnceWith(fresh);
    expect(queue).toHaveBeenCalledExactlyOnceWith(fresh, true);
  });
});
