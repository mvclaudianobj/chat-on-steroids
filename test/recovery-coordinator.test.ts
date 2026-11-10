import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/main/bridge.js', () => ({
  accountMigrationBusy: () => false, adoptLocalBriefResume: async () => true, chatTabObserved: () => false,
  historyLimitSeenSince: () => false, openLocalBriefResume: async () => 'token', openWaitingChatInBackground: () => true
}));
vi.mock('../src/main/account-migration-wiring.js', () => ({ briefSections: async () => '' }));
vi.mock('../src/main/session/handoff.js', () => ({ durableRecoveryBrief: async () => 'brief' }));
vi.mock('../src/main/session/continuation.js', () => ({ continuationForSession: () => null, pendingContinuations: () => [] }));
vi.mock('../src/main/session/store.js', () => ({ findSessionByConversation: async () => null, getSession: async () => null }));
vi.mock('../src/main/session/recorder.js', () => ({ recordProgress: async () => null }));
vi.mock('../src/main/agents.js', () => ({ agentInfoForOwnedConversation: () => null, workerPrimeOwner: () => ({ owned: false }) }));
vi.mock('../src/main/browser-wake.js', () => ({ wakeBrowserWork: () => undefined }));
vi.mock('../src/main/logger.js', () => ({ logInfo: () => undefined, logWarn: () => undefined }));

const { continueInNewChat, probeByObservation, recoveryPriorityFor } = await import('../src/main/recovery-coordinator.js');
import type { SessionSummary } from '../src/shared/session.js';

const session = (over: Partial<SessionSummary> = {}) => ({ id: 's1', conversationId: 'A', title: 'x', projectId: 'p1', ...over }) as unknown as SessionSummary;

function deps(over: Record<string, unknown> = {}) {
  const calls = { opened: [] as string[], adopted: [] as string[] };
  return {
    calls,
    deps: {
      getSession: async () => session(), busy: () => false, open: () => null,
      brief: async () => 'APP BRIEF',
      openNew: async (_s: string, from: string) => { calls.opened.push(from); return 'tok'; },
      adopt: async (_s: string, token: string) => { calls.adopted.push(token); return true; },
      ...over
    }
  };
}

describe('recovery priority', () => {
  it('ranks the CEO seats and employees, and workers last', () => {
    expect(recoveryPriorityFor({ principal: 'marks-coo', worker: false })).toBe('coo');
    expect(recoveryPriorityFor({ principal: 'marks-cto', worker: false })).toBe('cto');
    expect(recoveryPriorityFor({ principal: 'marks3', worker: false })).toBe('employee');
    expect(recoveryPriorityFor({ principal: null, worker: false })).toBe('employee');
    expect(recoveryPriorityFor({ principal: 'marks-coo', worker: true })).toBe('worker');
  });
});

describe('continuing in a new chat from the app brief', () => {
  it('opens one continuation as one logical entry', async () => {
    const r = deps();
    expect(await continueInNewChat(r.deps as never, 's1', 'A', 'long-wait')).toBe(true);
    expect(r.calls.opened).toEqual(['A']);
  });
  it('never opens a second one when the community path or Compact & Resume already owns the session', async () => {
    const moving = deps({ open: () => ({ from: 'A', token: 't', state: 'awaiting-chat', handoffId: 'h' }) });
    expect(await continueInNewChat(moving.deps as never, 's1', 'A', 'user')).toBe(true);
    expect(moving.calls.opened).toEqual([]);
    expect(moving.calls.adopted).toEqual([]);
  });
  it('gives a ticket still waiting for the limited chat the app brief instead of a second ticket', async () => {
    const waiting = deps({ open: () => ({ from: 'A', token: 't9', state: 'awaiting-summary', handoffId: null }) });
    expect(await continueInNewChat(waiting.deps as never, 's1', 'A', 'priority')).toBe(true);
    expect(waiting.calls.adopted).toEqual(['t9']);
    expect(waiting.calls.opened).toEqual([]);
  });
  it('is busy, not failed, while a turn or tool runs; refuses a moved session', async () => {
    expect(await continueInNewChat(deps({ busy: () => true }).deps as never, 's1', 'A', 'user')).toBe('busy');
    expect(await continueInNewChat(deps({ getSession: async () => session({ conversationId: 'B' }) }).deps as never, 's1', 'A', 'user')).toBe(false);
    expect(await continueInNewChat(deps({ open: () => ({ from: 'Z', token: 't', state: 'awaiting-chat', handoffId: 'h' }) }).deps as never, 's1', 'A', 'user')).toBe(false);
  });
});

describe('wake probe by observation', () => {
  const clock = () => { const c = { t: 0 }; return { c, now: () => c.t, sleep: async (ms: number) => { c.t += ms; } }; };
  it('is ok when the tab appears and no new limit follows', async () => {
    const { c, now, sleep } = clock();
    expect(await probeByObservation({ tabOpen: () => c.t >= 4_000, limitSeen: () => false, now, sleep }, 'A', 0)).toBe('ok');
  });
  it('is limited when ChatGPT limits the page again after the wake began', async () => {
    const { c, now, sleep } = clock();
    expect(await probeByObservation({ tabOpen: () => true, limitSeen: (_id, since) => c.t >= 6_000 && since === 0, now, sleep }, 'A', 0)).toBe('limited');
  });
  it('is missing when the background tab never shows up', async () => {
    const { now, sleep } = clock();
    expect(await probeByObservation({ tabOpen: () => false, limitSeen: () => false, now, sleep }, 'A', 0)).toBe('missing');
  });
});
