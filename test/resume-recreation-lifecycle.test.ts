import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  rebound: null as null | ((sessionId: string, from: string | null, to: string) => void),
  live: false,
  safe: true,
  archive: vi.fn(),
  restored: [] as Array<{ token: string; state: string; recreatedFrom: string | null }>,
  note: vi.fn(async (..._args: unknown[]) => undefined),
  company: vi.fn(async (..._args: unknown[]) => undefined)
}));

vi.mock('../src/main/session/store.js', () => ({
  onSessionRebound: (listener: typeof state.rebound) => {
    state.rebound = listener;
    return () => { state.rebound = null; };
  },
  getSession: async () => ({
    conversationId: 'destination', archivedAt: null, lastCommittedResumeHandoffId: 'recreated-handoff'
  })
}));
vi.mock('../src/main/session/continuation.js', () => ({
  continuationForSession: () => ({
    token: 'descendant', sessionId: 'session', state: 'committed', handoffId: 'recreated-handoff',
    recreatedFrom: 'original', from: 'source', to: 'destination',
    destinationSend: { messageId: 'destination-message' }
  }),
  continuationByToken: (token: string) => token === 'descendant'
    ? { token: 'descendant', sessionId: 'session', state: 'committed', handoffId: 'recreated-handoff',
        recreatedFrom: 'original', from: 'source', to: 'destination',
        destinationSend: { messageId: 'destination-message' } }
    : { sessionId: 'session', from: 'source', handoffId: 'saved-brief' },
  snapshotContinuations: () => ({ entries: state.restored }),
  recreationSourceQuiet: async () => state.safe
}));
vi.mock('../src/main/company-store.js', () => ({
  mutateCompany: (action: string, payload: unknown) => state.company(action, payload)
}));
vi.mock('../src/main/worker-archive.js', () => ({
  queueWorkerArchives: (ids: string[], now: number, delay: number, explicit: boolean, source: string) => state.archive(ids, now, delay, explicit, source),
  workerArchiveWritten: async () => undefined
}));
vi.mock('../src/main/session/recorder.js', () => ({
  liveConversations: () => state.live
    ? [{ conversationId: 'source', generating: true, activeTurnId: 'new-source-turn' }]
    : [],
  recordNote: (sessionId: string, message: string) => state.note(sessionId, message)
}));
vi.mock('../src/main/logger.js', () => ({ logWarn: vi.fn() }));

const { installResumeRecreationLifecycle, reconcileResumeRecreationLifecycle } =
  await import('../src/main/resume-recreation-lifecycle.js');

describe('recreated source provider archive', () => {
  beforeEach(() => {
    state.rebound = null;
    state.live = false;
    state.safe = true;
    state.restored = [];
    state.archive.mockClear();
    state.note.mockClear();
    state.company.mockClear();
    installResumeRecreationLifecycle();
  });

  it('never queues an archive for an active source chat', async () => {
    state.live = true;
    state.rebound?.('session', 'source', 'destination');
    await vi.waitFor(() => expect(state.note).toHaveBeenCalledWith(
      'session', expect.stringContaining('arquivamento automático recusado')
    ));
    expect(state.archive).not.toHaveBeenCalled();
  });

  it('never queues an archive when the post-briefing source check fails', async () => {
    state.safe = false;
    state.rebound?.('session', 'source', 'destination');
    await vi.waitFor(() => expect(state.note).toHaveBeenCalledWith(
      'session', expect.stringContaining('arquivamento automático recusado')
    ));
    expect(state.archive).not.toHaveBeenCalled();
  });

  it('queues one fenced archive only after the source is proven quiet', async () => {
    state.rebound?.('session', 'source', 'destination');
    await vi.waitFor(() => expect(state.archive).toHaveBeenCalledTimes(1));
    expect(state.archive).toHaveBeenCalledWith(['source'], expect.any(Number),
      0, true, 'resume:descendant:archive');
  });

  it('reconciles a committed recreated rebind after a crash, without replaying on the same startup', async () => {
    state.restored = [{ token: 'descendant', state: 'committed', recreatedFrom: 'original' }];
    await reconcileResumeRecreationLifecycle();
    expect(state.archive).toHaveBeenCalledTimes(1);
    expect(state.archive).toHaveBeenCalledWith(['source'], expect.any(Number), 0,
      true, 'resume:descendant:archive');
  });
});
