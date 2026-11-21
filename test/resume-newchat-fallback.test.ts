import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  durables: new Map<string, unknown>(),
  failOriginWrite: false,
  failLedgerWrite: false,
  source: { id: 'source-session', conversationId: 'chat-A', lastHandoffId: 'handoff-1',
    title: 'Original title', updatedAt: 100, contextTokens: 0,
    projectId: '12345678-1234-4234-8234-123456789abc', archivedAt: undefined as number | undefined,
    chatIds: ['chat-A'], retiredChatAt: {} as Record<string, number>,
    committedResumeHandoffBySource: {} as Record<string, { to: string; handoffId: string; retiredAt: number }>,
    lastCommittedResumeHandoffId: null as string | null },
  brief: 'Full recorded original briefing',
  destination: null as null | { id: string; conversationId: string | null; projectId: string | null; archivedAt?: number },
  rows: [] as Array<{ id: string; state: string; conversationId: string | null; sessionId?: string; opening?: boolean;
    messageId?: string; owner?: string | null; offeredAt?: number; sendAuthorizedAt?: number;
    deliveredAt?: number; cancelledByUser?: boolean; autoRescueRetired?: true; error?: string }>,
  journalQuestions: [] as Array<{ kind: 'user_message'; seq: number; origin?: number; inputId?: string; messageId: string; conversationId: string }>,
  quiet: true,
  verifiedNewWork: false,
  answer: null as null | { messageId: string; text: string },
  answerIsFirst: true,
  answerReads: 0,
  rebindDuringAnswer: false,
  sent: [] as Array<Record<string, unknown>>,
  prepareFailure: null as string | null,
  archives: [] as string[],
  providerQueue: [] as string[],
  providerAck: false,
  providerRestoreAck: false,
  providerRestores: [] as string[],
  providerSuperseded: false,
  companyPrincipal: null as string | null,
  destinationPrincipal: null as string | null,
  companyUndoReceipt: null as string | null,
  activityDuringArchive: false,
  archiveFailure: false,
  companyDuringArchive: false,
  rollbacks: [] as string[],
  titles: [] as Array<[string, string]>
}));

vi.mock('../src/main/durable.js', () => ({
  readDurable: async (key: string) => state.durables.get(key) ?? null,
  writeDurableNow: async (key: string, value: unknown) => {
    if (key === 'resume-newchat-browser-origins' && state.failOriginWrite)
      throw new Error('durable origin fsync refused');
    if (key === 'resume-newchat-fallback' && state.failLedgerWrite)
      throw new Error('fallback ledger fsync refused');
    state.durables.set(key, structuredClone(value));
  }
}));
vi.mock('../src/main/session/store.js', () => ({
  onSessionSlotAuthorityChanged: () => () => undefined,
  withSessionMutationFence: async (id: string, operation: (summary: typeof state.source) => Promise<unknown>) =>
    id === state.source.id ? operation(state.source) : null,
  getSession: async (id: string) => id === state.source.id ? state.source :
    id === state.destination?.id ? { ...state.destination, updatedAt: 200, title: 'Rescue B' } : null,
  readFirstOutboxAnswer: async () => {
    state.answerReads++;
    if (state.rebindDuringAnswer && state.destination) state.destination.conversationId = 'unrelated-chat';
    return state.answerIsFirst ? state.answer : null;
  },
  readEvents: async () => state.journalQuestions,
  compareAndSetSessionArchived: async (id: string, expected: number, archived: boolean) => {
    if (state.source.archivedAt !== expected || archived) return null;
    state.source.archivedAt = undefined;
    state.rollbacks.push(id);
    return state.source;
  },
  renameSession: async (id: string, title: string) => { state.titles.push([id, title]); }
}));
vi.mock('../src/main/session/continuation.js', () => ({
  savedBriefForNewChat: async () => state.brief,
  sourceAdvancedAfterHandoff: async () => state.verifiedNewWork,
  recreationSourceQuiet: async () => state.quiet
}));
vi.mock('../src/main/session/recorder.js', () => ({ onSessionChange: () => () => undefined }));
vi.mock('../src/main/session/handoff.js', () => ({
  resumeBootstrapText: (summary: string) => `COMPANY_WORKERS_PREAMBLE\n${summary}`
}));
vi.mock('../src/main/session/start-input.js', () => ({
  sendPreparedDesktopOpening: async (entry: Record<string, unknown>) => {
    if (state.prepareFailure) throw new Error(state.prepareFailure);
    state.sent.push(entry);
    const id = String(entry.id);
    state.destination = { id, conversationId: null, projectId: String(entry.projectId) };
    state.rows = [{ id, sessionId: id, opening: true, state: 'queued', conversationId: null }];
    return { id, state: 'queued' };
  },
  retryNeverOfferedResumeOpening: async (id: string, refreshPreparedText?: boolean) => {
    if (state.prepareFailure) throw new Error(state.prepareFailure);
    const row = state.rows.find(entry => entry.id === id);
    if (!row || row.state !== 'failed') return null;
    row.state = 'queued';
    state.sent.push({ id, retry: true, refreshPreparedText });
    return row;
  }
}));
vi.mock('../src/main/session/input.js', () => ({
  listInputs: async () => state.rows,
  retireNeverOfferedRescueInput: async (id: string) => {
    const row = state.rows.find(item => item.id === id);
    if (!row || row.conversationId || row.messageId || row.owner || row.offeredAt !== undefined ||
        row.sendAuthorizedAt !== undefined || row.deliveredAt !== undefined) return false;
    if (row.state === 'cancelled') return row.cancelledByUser === true &&
      row.autoRescueRetired === true;
    if (row.state !== 'queued') return false;
    row.state = 'cancelled';
    row.cancelledByUser = true;
    row.autoRescueRetired = true;
    return true;
  },
  fenceUnprovenRescueInput: async (id: string, proof: symbol) => {
    const { STALE_RESCUE_NATIVE_PROOF } = await import('../src/main/resume-seat-transfer-proof.js');
    const row = state.rows.find(item => item.id === id);
    if (!row || proof !== STALE_RESCUE_NATIVE_PROOF) return false;
    if (row.state === 'queued' || row.state === 'browser') row.state = 'cancelled';
    return ['sent', 'failed', 'cancelled'].includes(row.state);
  }
}));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ compaction: { autoTokens: 300_000 }, ui: {} }) }));
vi.mock('../src/main/session/local-archive.js', () => ({
  archiveAnsweredResumeSourceLocally: async (id: string) => {
    if (state.archiveFailure) throw new Error('The chat has pending outbox messages or sends without confirmation');
    state.archives.push(id); state.source.archivedAt = 123;
    if (state.activityDuringArchive) state.quiet = false;
    if (state.companyDuringArchive) state.companyPrincipal = 'marks1';
    return state.source;
  }
}));
vi.mock('../src/main/worker-archive.js', () => ({
  providerArchiveConfirmed: () => state.providerAck,
  providerUnarchiveConfirmed: () => state.providerRestoreAck,
  workerArchiveIntentAfter: () => state.providerSuperseded,
  requestWorkerArchiveRestore: (ids: string[]) => { state.providerRestores.push(...ids); },
  queueWorkerArchives: (ids: string[]) => { state.providerQueue.push(...ids); },
  workerArchiveWritten: async () => undefined
}));
vi.mock('../src/main/company-store.js', () => ({ getCompany: async () => ({
  demo: false,
  company: { seats: ['marks1', 'marks2'], roles: ['marks-coo'] },
  chatBindings: {},
  confirmedChatBindings: {
    ...(state.companyPrincipal ? { [state.companyPrincipal]: {
      sessionId: state.source.id, conversationId: state.source.conversationId
    } } : {}),
    ...(state.destinationPrincipal && state.destination ? { [state.destinationPrincipal]: {
      sessionId: state.destination.id, conversationId: state.destination.conversationId
    } } : {})
  },
  activities: state.companyUndoReceipt ? [{ actor: 'ceo', kind: 'company', message: state.companyUndoReceipt }] : []
}) }));
vi.mock('../src/main/company-live.js', () => ({
  companyBoundPrincipal: (_: unknown, sessionId: string) => sessionId === state.source.id
    ? state.companyPrincipal : sessionId === state.destination?.id ? state.destinationPrincipal : null
}));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));
const logger = await import('../src/main/logger.js');

const { startResumeNewChatFallback, resumeNewChatFallbackReserved, reconcileResumeNewChatFallback,
  resumeNewChatBrowserAllowed, resumeNewChatPinnedToBrowser,
  resumeNewChatSourceHasRescue, resumeNewChatRescueInfo,
  untransferredResumeSeatContext,
  listResumeSeatTransferOffers, verifiedResumeSeatTransfer,
  requestResumeSeatTransferRestore, prepareResumeSeatTransferUndo, finishResumeSeatTransferUndo,
  listStaleUnprovenRescueOffers, closeStaleUnprovenRescue, discardAnsweredResumeNewChatRescue,
  persistResumeSourceBrowser, readResumeSourceBrowser, readResumeSourceSlot,
  resetResumeNewChatFallbackForTests, recoverResumeNewChatFallback } =
  await import('../src/main/resume-newchat-fallback.js');
const { migratedRescueEvidence, finalizeMigratedRescueArchive } =
  await import('../src/main/resume-newchat-fallback.js');
const { STALE_RESCUE_NATIVE_PROOF } = await import('../src/main/resume-seat-transfer-proof.js');
const { ANSWERED_RESCUE_DISCARD_NATIVE_PROOF } = await import('../src/main/resume-seat-transfer-proof.js');
const { MIGRATED_ARCHIVE_NATIVE_PROOF } = await import('../src/main/resume-seat-transfer-proof.js');
const slotRouting = await import('../src/main/slot-routing.js');

beforeEach(() => {
  state.durables.clear();
  state.failOriginWrite = false;
  state.failLedgerWrite = false;
  state.source.conversationId = 'chat-A';
  state.source.chatIds = ['chat-A'];
  state.source.retiredChatAt = {};
  state.source.committedResumeHandoffBySource = {};
  state.source.lastCommittedResumeHandoffId = null;
  state.source.lastHandoffId = 'handoff-1';
  state.brief = 'Full recorded original briefing';
  state.prepareFailure = null;
  state.source.contextTokens = 0;
  state.source.updatedAt = 100;
  state.source.archivedAt = undefined;
  state.destination = null;
  state.rows = []; state.journalQuestions = []; state.quiet = true; state.answer = null;
  state.verifiedNewWork = false;
  state.answerIsFirst = true; state.answerReads = 0; state.rebindDuringAnswer = false;
  state.sent = []; state.archives = []; state.titles = [];
  state.providerQueue = []; state.providerAck = false; state.providerRestoreAck = false;
  state.providerRestores = []; state.providerSuperseded = false; state.companyPrincipal = null; state.destinationPrincipal = null;
  state.companyUndoReceipt = null;
  state.activityDuringArchive = false; state.companyDuringArchive = false; state.rollbacks = [];
  state.archiveFailure = false;
  vi.mocked(logger.logWarn).mockClear();
  resetResumeNewChatFallbackForTests();
  slotRouting.resetSlotRoutingForTests();
});

const start = async () => {
  await persistResumeSourceBrowser('failed-token', 'aaaaaaaaaaaaaaaa');
  return startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1', 'failed-token', 'aaaaaaaaaaaaaaaa');
};
const durableCompanyUndo = (id: string, answerId: string): void => {
  state.companyPrincipal = 'marks2';
  state.destinationPrincipal = null;
  state.companyUndoReceipt = `CEO reversed rescue failed-token for marks2: ${id} -> source-session; firstAnswer ${answerId}`;
};

describe('outbox-backed Compact & Resume fallback', () => {
  it('admits a complete saved brief above 64k when it fits the shared ChatGPT message limit', async () => {
    state.brief = 'B'.repeat(70_000);
    expect(await start()).toBe(true);
    expect(state.sent).toHaveLength(1);
    expect(state.sent[0]).toMatchObject({
      id: expect.any(String),
      text: `COMPANY_WORKERS_PREAMBLE\n${state.brief}`
    });
    expect(state.sent[0]?.text).toHaveLength(70_000 + 'COMPANY_WORKERS_PREAMBLE\n'.length);
  });

  it('does not admit an outbox opening when the complete prepared prompt exceeds the limit', async () => {
    state.prepareFailure = 'The message and main instructions exceed the delivery limit (maximum 96,000 characters).';
    expect(await start()).toBe(false);
    expect(state.sent).toEqual([]);
    expect(state.rows).toEqual([]);
    expect(state.destination).toBeNull();
  });

  it('P1: an admitted A with uncertain Send still blocks while A is current, even with pruned input', async () => {
    expect(await start()).toBe(true);
    state.destination = null;
    state.rows = [];
    state.source.lastHandoffId = 'later-handoff-in-A';
    state.verifiedNewWork = true;
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
    expect(await resumeNewChatRescueInfo(state.source.id)).not.toBeNull();
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{ stage: 'admitted' }] });
    expect(state.sent).toHaveLength(1);
  });

  it('P1: an unproven conversation change does not retire an admitted rescue', async () => {
    expect(await start()).toBe(true);
    state.source.conversationId = 'chat-C';
    state.source.chatIds.push('chat-B', 'chat-C');
    state.destination = null;
    state.rows = [];
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
    state.source.retiredChatAt['chat-A'] = Date.now() + 1000;
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
    // A retired timestamp predating this rescue cannot prove a later commit.
    state.source.lastCommittedResumeHandoffId = 'earlier-commit';
    state.source.retiredChatAt['chat-A'] = 1;
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
    state.source.retiredChatAt['chat-A'] = Date.now() + 1000;
    // Confirmed B→C cannot retroactively prove an unrelated A→B rebind.
    state.source.committedResumeHandoffBySource['chat-B'] = { to: 'chat-C', handoffId: 'committed-B-C', retiredAt: Date.now() + 1000 };
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{ stage: 'admitted' }] });
  });

  it('P1: a durable continuation A to B to C supersedes old admitted A without resending A', async () => {
    expect(await start()).toBe(true);
    const oldInputId = state.sent[0]!.id;
    // Provider Send for A's rescue is unknown: neither B nor the old outbox
    // record survived. Later native Compact & Resume commits retired A and B.
    state.destination = null;
    state.rows = [];
    state.source.conversationId = 'chat-B';
    state.source.chatIds.push('chat-B');
    state.source.retiredChatAt['chat-A'] = Date.now() + 1000;
    state.source.committedResumeHandoffBySource['chat-A'] = { to: 'chat-B', handoffId: 'committed-A-B', retiredAt: state.source.retiredChatAt['chat-A']! };
    state.source.lastCommittedResumeHandoffId = 'committed-A-B';
    state.source.conversationId = 'chat-C';
    state.source.chatIds.push('chat-C');
    state.source.retiredChatAt['chat-B'] = Date.now() + 2000;
    state.source.committedResumeHandoffBySource['chat-B'] = { to: 'chat-C', handoffId: 'committed-B-C', retiredAt: state.source.retiredChatAt['chat-B']! };
    state.source.lastCommittedResumeHandoffId = 'committed-B-C';
    state.source.lastHandoffId = 'handoff-C';
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
    expect(await resumeNewChatRescueInfo(state.source.id)).toBeNull();
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({
      jobs: [{ stage: 'superseded-by-continuation', inputId: oldInputId,
        sourceConversationId: 'chat-A' }]
    });
    resetResumeNewChatFallbackForTests(); // Durable recovery does not resurrect A.
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
    expect(await resumeNewChatRescueInfo(state.source.id)).toBeNull();
    await persistResumeSourceBrowser('failed-C-token', 'aaaaaaaaaaaaaaaa');
    expect(await startResumeNewChatFallback(state.source.id, 'chat-C', 'handoff-C',
      'failed-C-token', 'aaaaaaaaaaaaaaaa')).toBe(true);
    expect(state.sent).toHaveLength(2);
    expect(state.sent[0]!.id).toBe(oldInputId);
    expect(state.sent[1]!.id).not.toBe(oldInputId);
  });

  it('P1: failed ledger fsync leaves superseded admitted A blocked across restart', async () => {
    expect(await start()).toBe(true);
    state.source.conversationId = 'chat-C';
    state.source.chatIds = ['chat-A', 'chat-B', 'chat-C'];
    state.source.retiredChatAt = { 'chat-A': Date.now() + 1000, 'chat-B': Date.now() + 2000 };
    state.source.committedResumeHandoffBySource = {
      'chat-A': { to: 'chat-B', handoffId: 'committed-A-B', retiredAt: state.source.retiredChatAt['chat-A']! },
      'chat-B': { to: 'chat-C', handoffId: 'committed-B-C', retiredAt: state.source.retiredChatAt['chat-B']! }
    };
    state.source.lastCommittedResumeHandoffId = 'committed-B-C';
    state.failLedgerWrite = true;
    await expect(resumeNewChatSourceHasRescue(state.source.id))
      .rejects.toThrow('fallback ledger fsync refused');
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{ stage: 'admitted' }] });
    state.failLedgerWrite = false;
    resetResumeNewChatFallbackForTests();
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({
      jobs: [{ stage: 'superseded-by-continuation' }]
    });
    expect(state.sent).toHaveLength(1);
  });

  it('P1-01: missing admitted B and pruned input are unknown Send, never absence-of-send proof', async () => {
    expect(await start()).toBe(true);
    state.rows = [];
    state.destination = null;
    state.verifiedNewWork = true;
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
    resetResumeNewChatFallbackForTests();
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{ stage: 'admitted' }] });
  });

  it.each(['reserved', 'orphan-expired'] as const)(
    'P1-01: %s pre-admission reservation with no input or B may be released', async stage => {
      expect(await start()).toBe(true);
      const saved = state.durables.get('resume-newchat-fallback') as { jobs: Array<{ stage: string }> };
      saved.jobs[0]!.stage = stage;
      state.rows = [];
      state.destination = null;
      state.verifiedNewWork = true;
      resetResumeNewChatFallbackForTests();
      expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
      expect(state.durables.get('resume-newchat-fallback')).toMatchObject({
        jobs: [{ stage: 'superseded-unoffered' }]
      });
    });

  it('P1-02: crash after durable cancellation but before fallback fsync repairs on restart', async () => {
    expect(await start()).toBe(true);
    state.verifiedNewWork = true;
    state.failLedgerWrite = true;
    await expect(resumeNewChatSourceHasRescue(state.source.id)).rejects.toThrow('fallback ledger fsync refused');
    expect(state.rows[0]).toMatchObject({
      state: 'cancelled', cancelledByUser: true, autoRescueRetired: true
    });
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{ stage: 'admitted' }] });
    state.failLedgerWrite = false;
    resetResumeNewChatFallbackForTests();
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{ stage: 'superseded-unoffered' }] });
    resetResumeNewChatFallbackForTests();
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
    expect(state.sent).toHaveLength(1);
  });

  it('P1-02: unrelated human cancellation is not a replayable automatic cancellation', async () => {
    expect(await start()).toBe(true);
    state.verifiedNewWork = true;
    state.rows[0]!.state = 'cancelled';
    state.rows[0]!.cancelledByUser = true;
    state.rows[0]!.error = 'Human cancelled an uncertain delivery';
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
  });

  it('retires a never-offered obsolete rescue after newer source work and allows a fresh ticket across restart', async () => {
    expect(await start()).toBe(true);
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
    state.verifiedNewWork = true;
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
    expect(state.rows[0]?.state).toBe('cancelled');
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({
      jobs: [{ stage: 'superseded-unoffered' }]
    });
    resetResumeNewChatFallbackForTests();
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
    expect(state.sent).toHaveLength(1);
  });

  it.each(['browser', 'sent', 'answered'] as const)(
    'preserves the old rescue fence if B is %s and provider Send may have happened', async stage => {
      expect(await start()).toBe(true);
      state.verifiedNewWork = true;
      state.rows[0]!.state = stage === 'answered' ? 'sent' : stage;
      if (stage !== 'browser') {
        state.rows[0]!.conversationId = 'chat-B';
        state.destination = { ...state.destination!, conversationId: 'chat-B' };
      }
      expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
      expect(state.durables.get('resume-newchat-fallback')).toMatchObject({
        jobs: [{ stage: 'admitted' }]
      });
    });

  it('only exact family archivedAt + CEO-native proof release migrated fallback; firstAnswer and B survive restart', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, sessionId: id, opening: true, state: 'sent',
      conversationId: 'chat-B', messageId: 'first-input' };
    state.answer = { messageId: 'provider-first-answer', text: 'B finished' };
    state.companyPrincipal = 'marks2';
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect((await migratedRescueEvidence())[0]).toMatchObject({
      sourceSessionId: state.source.id, firstAnswerMessageId: 'provider-first-answer'
    });
    state.companyPrincipal = null; // Seat was moved by the exact native Company CAS.
    state.destinationPrincipal = 'marks2';
    state.source.archivedAt = 777;
    expect(await finalizeMigratedRescueArchive('failed-token', state.source.id, 777,
      Symbol('COO/API'))).toBe(false);
    expect(await finalizeMigratedRescueArchive('failed-token', state.source.id, 778,
      MIGRATED_ARCHIVE_NATIVE_PROOF)).toBe(false);
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(true);
    expect(await finalizeMigratedRescueArchive('failed-token', state.source.id, 777,
      MIGRATED_ARCHIVE_NATIVE_PROOF)).toBe(true);
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{
      stage: 'migrated-archived', migratedArchivedAt: 777, migratedUnproven: false,
      firstAnswer: { answerMessageId: 'provider-first-answer' }
    }] });
    resetResumeNewChatFallbackForTests();
    await recoverResumeNewChatFallback();
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
    expect(state.sent).toHaveLength(1);
  });
  it('keeps unproven B, unchanged briefing and a durable migration-unproven receipt', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.source.archivedAt = 543;
    expect(await finalizeMigratedRescueArchive('failed-token', state.source.id, 543,
      MIGRATED_ARCHIVE_NATIVE_PROOF)).toBe(true);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{
      stage: 'migrated-archived', migratedUnproven: true
    }] });
    expect(await resumeNewChatSourceHasRescue(state.source.id)).toBe(false);
    expect(state.destination?.conversationId).toBe('chat-B');
    expect(state.sent).toHaveLength(1);
  });
  it('rate-limits the identical 15-second archive blocker but reports a new failure', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B',
      messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'first-answer', text: 'Done' };
    state.archiveFailure = true;
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(vi.mocked(logger.logWarn).mock.calls.some(args =>
      String(args[0]).includes('pending outbox messages'))).toBe(true);
    const count = vi.mocked(logger.logWarn).mock.calls.length;
    await reconcileResumeNewChatFallback(id, 'chat-B');
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(vi.mocked(logger.logWarn).mock.calls.length).toBe(count);
    expect(state.archives).toEqual([]); // Never bypassed the safety guard.
  });
  it('does not release an oversized admitted A without the native CEO proof', async () => {
    expect(await start()).toBe(true);
    state.source.contextTokens = 1_200_000;
    state.companyPrincipal = 'marks2';
    const offers = await listStaleUnprovenRescueOffers();
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ sourceSessionId: 'source-session',
      sourceConversationId: 'chat-A', destinationConversationId: null,
      stage: 'admitted', reason: 'context', outboxState: 'queued', principals: ['marks2'] });
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
    expect(await closeStaleUnprovenRescue('failed-token', offers[0]!.inputId,
      offers[0]!, Symbol('agent/COO'))).toBe(false);
    expect(await closeStaleUnprovenRescue('wrong-token', offers[0]!.inputId,
      offers[0]!, STALE_RESCUE_NATIVE_PROOF)).toBe(false);
    expect(state.rows[0]?.state).toBe('queued');
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
  });
  it('offers a legacy answered job lacking firstAnswer after hours, never solely for its age', async () => {
    expect(await start()).toBe(true);
    const saved = structuredClone(state.durables.get('resume-newchat-fallback')) as {
      version: number; jobs: Array<{ stage: string; acceptedAt: number }>
    };
    saved.jobs[0]!.stage = 'answered'; // Old persisted release had no firstAnswer.
    saved.jobs[0]!.acceptedAt = Date.now() - 3 * 60 * 60_000;
    state.durables.set('resume-newchat-fallback', saved);
    resetResumeNewChatFallbackForTests();
    state.source.contextTokens = 0;
    const offer = (await listStaleUnprovenRescueOffers())[0]!;
    expect(offer).toMatchObject({ stage: 'answered', reason: 'age', outboxState: 'queued' });
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
    expect(await closeStaleUnprovenRescue(offer.token, offer.inputId,
      offer, STALE_RESCUE_NATIVE_PROOF)).toBe(true);
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(false);
  });
  it('CEO retires an unproven old B without moving its chair, deleting history or re-sending', async () => {
    expect(await start()).toBe(true);
    state.source.contextTokens = 1_200_000;
    state.companyPrincipal = 'marks2';
    const originalB = state.destination;
    const offer = (await listStaleUnprovenRescueOffers())[0]!;
    expect(await closeStaleUnprovenRescue(offer.token, offer.inputId,
      offer, STALE_RESCUE_NATIVE_PROOF)).toBe(true);
    expect(state.rows[0]?.state).toBe('cancelled');
    expect(state.destination).toBe(originalB);
    expect(state.companyPrincipal).toBe('marks2');
    expect(state.archives).toEqual([]);
    expect(state.sent).toHaveLength(1);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{
      stage: 'stale-unproven', staleUnprovenBy: 'ceo' }] });
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(false);
    expect(await resumeNewChatRescueInfo('source-session')).toBeNull();
    resetResumeNewChatFallbackForTests();
    await recoverResumeNewChatFallback();
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(false);
    expect(state.archives).toEqual([]);
    expect(state.sent).toHaveLength(1);
  });
  it('CEO may release the old rescue fence while A is active, without archiving A or initiating Compact', async () => {
    expect(await start()).toBe(true);
    state.source.contextTokens = 1_000_000;
    state.quiet = false; // Archiving remains unsafe; no archive is requested.
    state.companyPrincipal = 'marks2';
    const offered = (await listStaleUnprovenRescueOffers())[0]!;
    expect(offered).toBeDefined();
    expect(await closeStaleUnprovenRescue(offered.token, offered.inputId,
      offered, STALE_RESCUE_NATIVE_PROOF)).toBe(true);
    expect(state.source.archivedAt).toBeUndefined();
    expect(state.companyPrincipal).toBe('marks2');
    expect(state.archives).toEqual([]);
    expect(state.sent).toHaveLength(1);
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(false);
  });
  it('keeps A fenced when the WAL fails after B is durably canceled', async () => {
    expect(await start()).toBe(true);
    state.source.contextTokens = 900_000;
    const offer = (await listStaleUnprovenRescueOffers())[0]!;
    state.failLedgerWrite = true;
    await expect(closeStaleUnprovenRescue(offer.token, offer.inputId,
      offer, STALE_RESCUE_NATIVE_PROOF)).rejects.toThrow('fallback ledger fsync refused');
    expect(state.rows[0]?.state).toBe('cancelled');
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
    resetResumeNewChatFallbackForTests();
    state.failLedgerWrite = false;
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
  });
  it('recovers a legacy B firstAnswer through the canonical exact first-turn proof instead of stale release', async () => {
    expect(await start()).toBe(true);
    state.source.contextTokens = 1_100_000;
    state.companyPrincipal = 'marks2';
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, sessionId: id, opening: true, state: 'sent', conversationId: 'chat-B',
      messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'first-answer', text: 'Work complete' };
    expect(await listStaleUnprovenRescueOffers()).toEqual([]);
    expect((await listResumeSeatTransferOffers())[0]).toMatchObject({
      answerMessageId: 'first-answer', action: 'transfer' });
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
  });
  it('a first answer arriving during native consent wins over a stale closure', async () => {
    expect(await start()).toBe(true);
    state.source.contextTokens = 1_100_000;
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, sessionId: id, opening: true, state: 'sent', conversationId: 'chat-B',
      messageId: 'first-input' } as typeof state.rows[number];
    const offer = (await listStaleUnprovenRescueOffers())[0]!;
    state.answer = { messageId: 'new-first-answer', text: 'Finished while dialog open' };
    expect(await closeStaleUnprovenRescue(offer.token, offer.inputId,
      offer, STALE_RESCUE_NATIVE_PROOF)).toBe(false);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{
      stage: 'answered', firstAnswer: { answerMessageId: 'new-first-answer' } }] });
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
  });
  it('labels admitted B with its still-confirmed old seat A without assigning a new grant', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.companyPrincipal = 'marks2';
    expect(await untransferredResumeSeatContext(id)).toEqual({
      sourceSessionId: 'source-session', sourceTitle: 'Original title', seats: ['marks2']
    });
    expect(await untransferredResumeSeatContext('unrelated-chat')).toBeNull();
    state.companyPrincipal = null;
    state.destinationPrincipal = 'marks2';
    expect(await untransferredResumeSeatContext(id)).toBeNull();
    expect(state.archives).toEqual([]);
  });
  it('never treats an origin write rejected before fsync as persisted browser proof', async () => {
    const id = 'origin-uncommitted';
    state.failOriginWrite = true;
    await expect(persistResumeSourceBrowser(id, 'aaaaaaaaaaaaaaaa'))
      .rejects.toThrow('durable origin fsync refused');
    state.failOriginWrite = false;
    // Failed writes must not poison the in-memory ledger: without an fsync,
    // neither this process nor a restored process may authorize a rescue.
    expect(await readResumeSourceBrowser(id)).toBeNull();
    resetResumeNewChatFallbackForTests();
    expect(await readResumeSourceBrowser(id)).toBeNull();
    await persistResumeSourceBrowser(id, 'aaaaaaaaaaaaaaaa');
    expect(await readResumeSourceBrowser(id)).toBe('aaaaaaaaaaaaaaaa');
    resetResumeNewChatFallbackForTests();
    expect(await readResumeSourceBrowser(id)).toBe('aaaaaaaaaaaaaaaa');
  });
  it('inherits a proven source slot for the deterministic B before one outbox send', async () => {
    const id = 'aaaaaaaaaaaaaaaa';
    const owner = 'source-session';
    const staged: Array<{ source: string; destination: string; slot: number }> = [];
    const connected: Record<number, string | null> = { 1: 'bbbbbbbbbbbbbbbb', 2: id, 3: null };
    const config = (slot: 1 | 2 | 3) => ({
      slot, label: 'Slot ' + slot, browser: 'chrome' as const, profileId: 'slot-' + slot,
      tabsToKeepOpen: 12, closeIdleTabsMinutes: 10, historyReadBudgetPerMinute: 3,
      // Slots 2 and 3 are off until the CEO enables them; this case needs slot 2 live.
      enabled: true
    });
    slotRouting.installSlotRoutingBackend({
      getSlotConfig: config,
      slotOfSession: async sessionId => sessionId === owner ? 2 :
        staged.some(row => row.destination === sessionId) ? 2 : null,
      connection: slot => ({ slot, state: connected[slot] ? 'connected' : 'disconnected',
        browserId: connected[slot] ?? null, seenAt: connected[slot] ? Date.now() : null }),
      prepareRescueDestinationSlot: async (source, destination, slot) => {
        staged.push({ source, destination, slot }); return true;
      }
    });
    // Browser origin is not inferred from Chrome selection or another slot.
    await persistResumeSourceBrowser('failed-token', id, 2);
    expect(await readResumeSourceSlot('failed-token')).toBe(2);
    expect(await startResumeNewChatFallback(owner, 'chat-A', 'handoff-1',
      'failed-token', id)).toBe(true);
    expect(staged).toHaveLength(1);
    expect(staged[0]).toMatchObject({ source: owner, slot: 2 });
    const destination = String(state.sent[0]?.id);
    expect(staged[0]?.destination).toBe(destination);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({
      jobs: [{ sourceSlot: 2, sourceBrowserId: id, inputId: destination }]
    });
    expect(await resumeNewChatBrowserAllowed(destination, connected[1] ?? null)).toBe(false);
    expect(await resumeNewChatBrowserAllowed(destination, id)).toBe(true);
    // Same browser ID in two supposedly independent slots is not proof of either.
    connected[1] = id;
    expect(await resumeNewChatBrowserAllowed(destination, id)).toBe(false);
    connected[1] = 'bbbbbbbbbbbbbbbb';
    resetResumeNewChatFallbackForTests();
    expect(await readResumeSourceSlot('failed-token')).toBe(2);
    expect(await resumeNewChatBrowserAllowed(destination, id)).toBe(true);
  });

  it('refuses a cross-slot durable origin or unavailable slot before outbox admission', async () => {
    const id = 'aaaaaaaaaaaaaaaa';
    slotRouting.installSlotRoutingBackend({
      getSlotConfig: slot => ({
        slot, label: 'Slot ' + slot, browser: 'chrome', profileId: 'profile-' + slot,
        tabsToKeepOpen: 12, closeIdleTabsMinutes: 10, historyReadBudgetPerMinute: 3
      }),
      slotOfSession: async () => 2,
      connection: slot => ({
        slot, state: 'disconnected', browserId: null, seenAt: null
      })
      // Missing the durable staging operation is itself a hard block.
    });
    await persistResumeSourceBrowser('failed-token', id, 1);
    expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
      'failed-token', id)).toBe(false);
    await expect(persistResumeSourceBrowser('failed-token', id, 2))
      .rejects.toThrow(/outro slot/);
    expect(state.sent).toHaveLength(0);
  });

  it('persists the exact originating browser across ticket retirement and app restart', async () => {
    const token = 'resume-token-durable';
    const browser = 'aaaaaaaaaaaaaaaa';
    await persistResumeSourceBrowser(token, browser);
    expect(await readResumeSourceBrowser(token)).toBe(browser);
    resetResumeNewChatFallbackForTests();
    expect(await readResumeSourceBrowser(token)).toBe(browser);
    expect(await readResumeSourceBrowser('unrelated-token')).toBeNull();
    expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1', token,
      await readResumeSourceBrowser(token))).toBe(true);
    expect(state.sent).toHaveLength(1);
    expect(await resumeNewChatBrowserAllowed(String(state.sent[0]?.id), 'bbbbbbbbbbbbbbbb')).toBe(false);
    expect(await resumeNewChatBrowserAllowed(String(state.sent[0]?.id), browser)).toBe(true);
    expect(await resumeNewChatPinnedToBrowser(String(state.sent[0]?.id), browser)).toBe(true);
    expect(await resumeNewChatPinnedToBrowser(String(state.sent[0]?.id), 'bbbbbbbbbbbbbbbb')).toBe(false);
    expect(await resumeNewChatPinnedToBrowser('ordinary-input', browser)).toBe(false);
  });
  it('refuses to send the briefing when its originating browser is unknown', async () => {
    expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1', 'failed-token')).toBe(false);
    expect(state.sent).toEqual([]);
  });
  it('refuses a plausible browserId if the failed token has no durable source identity', async () => {
    expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
      'failed-token', 'aaaaaaaaaaaaaaaa')).toBe(false);
    expect(state.sent).toEqual([]);
  });
  it('opens a single new chat with exact project, original title and workers preamble, without archiving A on admission', async () => {
    expect(await start()).toBe(true);
    expect(state.sent).toHaveLength(1);
    expect(state.sent[0]).toMatchObject({ sessionId: null,
      projectId: state.source.projectId, mode: 'auto', authoredSource: 'text' });
    expect(state.sent[0]?.text).toContain('COMPANY_WORKERS_PREAMBLE');
    expect(state.titles).toEqual([[String(state.sent[0]?.id), 'Original title']]);
    expect(state.archives).toEqual([]);
    expect(await start()).toBe(true);
    expect(state.sent).toHaveLength(1);
  });

  it('only archives A after B has a sent first input and a proven recorded answer', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toHaveLength(0);
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.journalQuestions = [{ kind: 'user_message', seq: 1, inputId: id,
      messageId: 'first-input', conversationId: 'chat-B' }];
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toHaveLength(0);
    state.answer = { messageId: 'provider-final', text: 'B answered' };
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual(['source-session']);
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toHaveLength(1);
    expect(state.providerQueue).toEqual(['chat-A', 'chat-A']);
    state.providerAck = true;
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toHaveLength(1);
    expect(state.providerQueue).toHaveLength(2);
  });

  it('refuses new-chat creation for a new user turn in A, and never archives A if user activity arrives later', async () => {
    state.quiet = false;
    expect(await start()).toBe(false);
    expect(state.sent).toHaveLength(0);
    state.quiet = true;
    expect(await start()).toBe(true);
    state.quiet = false;
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.journalQuestions = [{ kind: 'user_message', seq: 1, inputId: id,
      messageId: 'first-input', conversationId: 'chat-B' }];
    state.answer = { messageId: 'final-B', text: 'Completed' };
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toHaveLength(0);
  });

  it('recovers the admitted record without sending another new chat after an app restart', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    resetResumeNewChatFallbackForTests();
    expect(await start()).toBe(true);
    expect(state.sent).toHaveLength(1);
    expect(String(state.sent[0]?.id)).toBe(id);
  });
  it('does not create another B for a different failed ticket while the first answered rescue awaits archive', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.journalQuestions = [{ kind: 'user_message', seq: 1, inputId: id,
      messageId: 'first-input', conversationId: 'chat-B' }];
    state.answer = { messageId: 'first-final', text: 'Done' };
    state.quiet = false; // A cannot archive because its activity is still unsettled.
    await reconcileResumeNewChatFallback(id, 'chat-B');
    state.quiet = true;
    state.source.lastHandoffId = 'newer-handoff';
    await persistResumeSourceBrowser('another-failed-token', 'aaaaaaaaaaaaaaaa');
    expect(await startResumeNewChatFallback('source-session', 'chat-A', 'newer-handoff',
      'another-failed-token', 'aaaaaaaaaaaaaaaa')).toBe(false);
    resetResumeNewChatFallbackForTests();
    await persistResumeSourceBrowser('third-failed-token', 'aaaaaaaaaaaaaaaa');
    expect(await startResumeNewChatFallback('source-session', 'chat-A', 'newer-handoff',
      'third-failed-token', 'aaaaaaaaaaaaaaaa')).toBe(false);
    expect(state.sent).toHaveLength(1);
  });

  it('offers B only to the original browser and withdraws permission when A receives new user activity', async () => {
    const sourceBrowser = 'aaaaaaaaaaaaaaaa';
    await persistResumeSourceBrowser('failed-token', sourceBrowser);
    expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1', 'failed-token', sourceBrowser)).toBe(true);
    const id = String(state.sent[0]?.id);
    expect(await resumeNewChatBrowserAllowed(id, 'bbbbbbbbbbbbbbbb')).toBe(false);
    expect(await resumeNewChatBrowserAllowed(id, null)).toBe(false);
    expect(await resumeNewChatBrowserAllowed(id, sourceBrowser)).toBe(true);
    state.quiet = false;
    expect(await resumeNewChatBrowserAllowed(id, sourceBrowser)).toBe(false);
    state.quiet = true;
    state.source.lastHandoffId = 'another-handoff';
    expect(await resumeNewChatBrowserAllowed(id, sourceBrowser)).toBe(false);
    state.source.lastHandoffId = 'handoff-1';
    expect(await resumeNewChatBrowserAllowed(id, sourceBrowser)).toBe(true);
    resetResumeNewChatFallbackForTests();
    expect(await resumeNewChatBrowserAllowed(id, 'bbbbbbbbbbbbbbbb')).toBe(false);
  });

  it('does not archive A on an unrelated later answer in B', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'later-reply', text: 'Another response' };
    // The store owns first-generation proof. This final belongs to the second question.
    state.answerIsFirst = false;
    state.journalQuestions = [
      { kind: 'user_message', seq: 1, messageId: 'first-input', inputId: id, conversationId: 'chat-B' },
      { kind: 'user_message', seq: 5, messageId: 'later-question', conversationId: 'chat-B' }
    ];
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual([]);
    expect(state.providerQueue).toEqual([]);
  });
  it('still archives A when B kept talking after its first answer was recorded', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'first-answer', text: 'B answered' };
    state.journalQuestions = [
      { kind: 'user_message', seq: 1, messageId: 'first-input', inputId: id, conversationId: 'chat-B' },
      { kind: 'assistant_message', seq: 3, messageId: 'first-answer', conversationId: 'chat-B' },
      { kind: 'user_message', seq: 5, messageId: 'later-question', conversationId: 'chat-B' }
    ] as typeof state.journalQuestions;
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual(['source-session']);
  });
  it('persists first-answer proof across restart, later messages and outbox pruning', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'first-answer', text: 'Completed' };
    state.companyPrincipal = 'marks1'; // First answer is valid, but A still owns a CEO-confirmed seat.
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual([]);
    expect(state.answerReads).toBe(1);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{
      stage: 'answered', firstAnswer: {
        conversationId: 'chat-B', inputMessageId: 'first-input', answerMessageId: 'first-answer'
      }
    }] });
    resetResumeNewChatFallbackForTests();
    state.companyPrincipal = null;
    state.answer = null; // The original first final has fallen out of the bounded history page.
    state.rows = []; // The terminal outbox receipt was pruned.
    await recoverResumeNewChatFallback();
    expect(state.answerReads).toBe(1);
    expect(state.archives).toEqual(['source-session']);
    expect(state.sent).toHaveLength(1);
  });
  it('does not assign an unbound chat to a rescue by matching its title', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    // A provider chat named "Continuar sessao compactada" is not the outbox-owned B.
    // The exact destination session is still unbound.
    state.destination = { id, conversationId: null, projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'unbound-native-chat', messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'some-answer', text: 'A reply in the unbound chat' };
    await reconcileResumeNewChatFallback(id, 'unbound-native-chat');
    expect(state.archives).toEqual([]);
    expect(state.answerReads).toBe(0);
  });
  it('cannot persist proof of a first answer after B changed conversation during the evidence read', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'first-answer', text: 'Completed' };
    state.rebindDuringAnswer = true;
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual([]);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{ stage: 'admitted' }] });
  });
  it('does not reconstruct missing firstAnswer from a forged answered stage or a later reply', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'later-reply', text: 'Unrelated answer' };
    state.companyPrincipal = 'marks2';
    const saved = state.durables.get('resume-newchat-fallback') as { version: 1; jobs: Array<Record<string, unknown>> };
    saved.jobs[0]!.stage = 'answered'; // Invalid legacy/attacker state, no proof.
    resetResumeNewChatFallbackForTests();
    expect(await listResumeSeatTransferOffers()).toEqual([]);
    expect(await verifiedResumeSeatTransfer('failed-token', id)).toBeNull();
    expect(state.answerReads).toBe(0);
    expect(state.archives).toEqual([]);
  });
  it('offers an exact CEO transfer only after B firstAnswer; archives A only after the Company grant moves', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.companyPrincipal = 'marks2';
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(await listResumeSeatTransferOffers()).toEqual([]);
    expect(state.archives).toEqual([]);
    state.answer = { messageId: 'provider-first-answer', text: 'B respondeu' };
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual([]);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{
      stage: 'answered', firstAnswer: {
        conversationId: 'chat-B', inputMessageId: 'first-input',
        answerMessageId: 'provider-first-answer'
      }
    }] });
    const firstAnswerReads = state.answerReads;
    state.answer = null; // Later journal eviction cannot invalidate durable proof.
    state.rows = []; // Outbox receipt can be pruned independently.
    const offers = await listResumeSeatTransferOffers();
    expect(state.answerReads).toBe(firstAnswerReads); // No second journal/outbox proof path.
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ token: 'failed-token', inputId: id, action: 'transfer',
      sourceSessionId: 'source-session', destinationConversationId: 'chat-B',
      answerMessageId: 'provider-first-answer' });
    expect(await verifiedResumeSeatTransfer('wrong-token', id)).toBeNull();
    expect(await verifiedResumeSeatTransfer('failed-token', 'wrong-input')).toBeNull();
    expect(await resumeNewChatRescueInfo('source-session')).toMatchObject({
      destinationSessionId: id, destinationConversationId: 'chat-B', stage: 'answered'
    });
    state.companyPrincipal = null;
    state.destinationPrincipal = 'marks2';
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual(['source-session']);
  });

  it('restores A through provider acknowledgement before a reversible CEO binding undo', async () => {
    const { RESUME_SEAT_NATIVE_PROOF } = await import('../src/main/resume-seat-transfer-proof.js');
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'provider-first-answer', text: 'B respondeu' };
    state.companyPrincipal = 'marks2';
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual([]);
    state.companyPrincipal = null; state.destinationPrincipal = 'marks2';
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.source.archivedAt).toBe(123);
    state.providerAck = true;
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect((await verifiedResumeSeatTransfer('failed-token', id))?.action).toBe('restore');
    expect(await requestResumeSeatTransferRestore('failed-token', id)).toBe(true);
    expect(state.source.archivedAt).toBeUndefined();
    expect(state.providerRestores).toContain('chat-A');
    expect((await verifiedResumeSeatTransfer('failed-token', id))?.action).toBe('pending');
    state.providerRestoreAck = true;
    await reconcileResumeNewChatFallback();
    expect((await verifiedResumeSeatTransfer('failed-token', id))?.action).toBe('undo');
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
    expect(await prepareResumeSeatTransferUndo('failed-token', id, RESUME_SEAT_NATIVE_PROOF)).toBe(true);
    durableCompanyUndo(id, 'provider-first-answer');
    await finishResumeSeatTransferUndo('failed-token', id);
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(false);
    expect(await verifiedResumeSeatTransfer('failed-token', id)).toBeNull();
    expect(state.sent).toHaveLength(1);
  });

  it('ACK without Company CAS keeps A fenced across restart; crash before and after CAS repairs safely', async () => {
    const { RESUME_SEAT_NATIVE_PROOF } = await import('../src/main/resume-seat-transfer-proof.js');
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'first-answer', text: 'B respondeu' };
    state.companyPrincipal = 'marks2';
    await reconcileResumeNewChatFallback(id, 'chat-B');
    state.companyPrincipal = null; state.destinationPrincipal = 'marks2';
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.source.archivedAt).toBe(123);
    state.providerAck = true;
    await reconcileResumeNewChatFallback();
    expect(await requestResumeSeatTransferRestore('failed-token', id)).toBe(true);
    state.providerRestoreAck = true;
    await reconcileResumeNewChatFallback();
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({
      jobs: [{ stage: 'undo-ready', firstAnswer: { answerMessageId: 'first-answer' } }]
    });
    // Provider unarchive ACK does not mean Company has reversed its durable
    // binding. The old A is barred even with an ACK and after an app restart.
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
    expect(await finishResumeSeatTransferUndo('failed-token', id)).toBe(false); // No consent/CAS.
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
    resetResumeNewChatFallbackForTests(); // Crash after provider ACK, before CEO CAS.
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
    expect((await verifiedResumeSeatTransfer('failed-token', id))?.action).toBe('undo');
    // CEO consent is durable first. Even if the app dies after this first
    // write (or the Company CAS rejects), it cannot free A.
    expect(await prepareResumeSeatTransferUndo('failed-token', id, RESUME_SEAT_NATIVE_PROOF)).toBe(true);
    resetResumeNewChatFallbackForTests();
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({
      jobs: [{ stage: 'undo-ready', seatUndoAuthorizedAt: expect.any(Number),
        seatUndoPrincipals: ['marks2'] }]
    });
    // Wrong/partial Company identity is not a substitute for the exact CAS.
    state.companyPrincipal = 'marks2'; state.destinationPrincipal = 'marks1';
    resetResumeNewChatFallbackForTests();
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
    expect(await finishResumeSeatTransferUndo('failed-token', id)).toBe(false);
    // The durable Company B->A CAS landed, but the app crashed before
    // finishResumeSeatTransferUndo could file the final ledger receipt.
    state.companyPrincipal = 'marks2'; state.destinationPrincipal = null;
    resetResumeNewChatFallbackForTests();
    // Identical resulting Company bindings without the matching durable CEO
    // CAS audit still cannot release the original ticket.
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
    durableCompanyUndo(id, 'first-answer');
    resetResumeNewChatFallbackForTests();
    state.failLedgerWrite = true; // Company CAS is durable, ledger receipt is not.
    await expect(resumeNewChatSourceHasRescue('source-session'))
      .rejects.toThrow('fallback ledger fsync refused');
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({
      jobs: [{ stage: 'undo-ready', seatUndoAuthorizedAt: expect.any(Number) }]
    });
    state.failLedgerWrite = false;
    resetResumeNewChatFallbackForTests();
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(false);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({
      jobs: [{ stage: 'restored', seatUndoCompletedAt: expect.any(Number) }]
    });
    expect(state.sent).toHaveLength(1);
  });

  it('repairs a crash between durable Company undo and fallback ledger completion without rearchiving A', async () => {
    const { RESUME_SEAT_NATIVE_PROOF } = await import('../src/main/resume-seat-transfer-proof.js');
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.answer = { messageId: 'first-answer', text: 'B respondeu' };
    state.companyPrincipal = 'marks2';
    await reconcileResumeNewChatFallback(id, 'chat-B');
    state.companyPrincipal = null; state.destinationPrincipal = 'marks2';
    expect(await prepareResumeSeatTransferUndo('failed-token', id, Symbol('forged'))).toBe(false);
    expect(await prepareResumeSeatTransferUndo('failed-token', id, RESUME_SEAT_NATIVE_PROOF)).toBe(true);
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual([]);
    // The Company write lands, then the app crashes before finishResumeSeatTransferUndo().
    durableCompanyUndo(id, 'first-answer');
    resetResumeNewChatFallbackForTests();
    expect(await resumeNewChatSourceHasRescue('source-session')).toBe(false);
    expect(await verifiedResumeSeatTransfer('failed-token', id)).toBeNull();
    expect(state.archives).toEqual([]);
    expect(state.sent).toHaveLength(1);
  });
  it('keeps the CEO-confirmed Company seat on A instead of silently archiving its session', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.journalQuestions = [{ kind: 'user_message', seq: 1, inputId: id,
      messageId: 'first-input', conversationId: 'chat-B' }];
    state.answer = { messageId: 'first-answer', text: 'B answered' };
    state.companyPrincipal = 'marks1';
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual([]);
    expect(state.providerQueue).toEqual([]);
  });
  it.each(['user-message', 'company-binding'] as const)(
    'does not queue provider archive and compensates local archive when %s races into A', async scenario => {
      expect(await start()).toBe(true);
      const id = String(state.sent[0]?.id);
      state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
      state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
      state.journalQuestions = [{ kind: 'user_message', seq: 1, inputId: id,
        messageId: 'first-input', conversationId: 'chat-B' }];
      state.answer = { messageId: 'first-answer', text: 'B answered' };
      state.activityDuringArchive = scenario === 'user-message';
      state.companyDuringArchive = scenario === 'company-binding';
      await reconcileResumeNewChatFallback(id, 'chat-B');
      expect(state.archives).toEqual(['source-session']);
      expect(state.rollbacks).toEqual(['source-session']);
      expect(state.source.archivedAt).toBeUndefined();
      expect(state.providerQueue).toEqual([]);
    }
  );
  it('does not adopt an unrelated pre-existing local archive as its provider archive intent', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.journalQuestions = [{ kind: 'user_message', seq: 1, inputId: id,
      messageId: 'first-input', conversationId: 'chat-B' }];
    state.answer = { messageId: 'first-answer', text: 'B answered' };
    state.source.archivedAt = 777;
    await reconcileResumeNewChatFallback(id, 'chat-B');
    expect(state.archives).toEqual([]);
    expect(state.providerQueue).toEqual([]);
  });
  it.each(['user-message', 'company-binding'] as const)(
    'revokes an already queued provider archive when %s resumes A, including after restart', async scenario => {
      expect(await start()).toBe(true);
      const id = String(state.sent[0]?.id);
      state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
      state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
      state.journalQuestions = [{ kind: 'user_message', seq: 1, inputId: id,
        messageId: 'first-input', conversationId: 'chat-B' }];
      state.answer = { messageId: 'first-answer', text: 'B answered' };
      await reconcileResumeNewChatFallback(id, 'chat-B');
      expect(state.providerQueue).toEqual(['chat-A']);
      if (scenario === 'user-message') state.quiet = false;
      else state.companyPrincipal = 'marks1';
      // The original archive might already have been leased to the browser.
      await reconcileResumeNewChatFallback('source-session');
      expect(state.providerRestores).toEqual(['chat-A']);
      expect(state.source.archivedAt).toBeUndefined();
      state.providerAck = true; // a late archive PATCH cannot finish this job.
      resetResumeNewChatFallbackForTests();
      await reconcileResumeNewChatFallback();
      expect(state.providerRestores).toEqual(['chat-A', 'chat-A']);
      expect(state.source.archivedAt).toBeUndefined();
      state.providerRestoreAck = true;
      await reconcileResumeNewChatFallback();
      const restoreCount = state.providerRestores.length;
      await reconcileResumeNewChatFallback();
      expect(state.providerRestores).toHaveLength(restoreCount);
      expect(state.sent).toHaveLength(1);
    }
  );
  it('revokes a completed provider archive if new work arrives after its ACK', async () => {
    expect(await start()).toBe(true);
    const id = String(state.sent[0]?.id);
    state.destination = { id, conversationId: 'chat-B', projectId: state.source.projectId };
    state.rows[0] = { id, state: 'sent', conversationId: 'chat-B', messageId: 'first-input' } as typeof state.rows[number];
    state.journalQuestions = [{ kind: 'user_message', seq: 1, inputId: id,
      messageId: 'first-input', conversationId: 'chat-B' }];
    state.answer = { messageId: 'first-answer', text: 'B answered' };
    await reconcileResumeNewChatFallback(id, 'chat-B');
    state.providerAck = true;
    await reconcileResumeNewChatFallback();
    state.quiet = false;
    await reconcileResumeNewChatFallback('source-session');
    expect(state.providerRestores).toEqual(['chat-A']);
    expect(state.source.archivedAt).toBeUndefined();
  });
  it('expires an orphaned reservation after restart without freeing any claimed outbox input', async () => {
    const now = Date.now();
    await persistResumeSourceBrowser('orphaned-token', 'aaaaaaaaaaaaaaaa');
    state.durables.set('resume-newchat-fallback', { version: 1, jobs: [{
      sourceSessionId: 'source-session', sourceConversationId: 'chat-A', handoffId: 'handoff-1',
      failedToken: 'orphaned-token', inputId: 'orphaned-input', projectId: state.source.projectId,
      sourceBrowserId: 'aaaaaaaaaaaaaaaa', title: 'Original title', acceptedAt: now,
      stage: 'reserved'
    }] });
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    try {
      resetResumeNewChatFallbackForTests();
      await recoverResumeNewChatFallback();
      state.quiet = true;
      expect(await resumeNewChatSourceHasRescue('source-session')).toBe(true);
      await persistResumeSourceBrowser('new-after-expired-reservation', 'aaaaaaaaaaaaaaaa');
      expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
        'new-after-expired-reservation', 'aaaaaaaaaaaaaaaa')).toBe(false);
      expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
        'orphaned-token', 'aaaaaaaaaaaaaaaa')).toBe(true);
      expect(state.sent).toHaveLength(1);
      resetResumeNewChatFallbackForTests();
      await recoverResumeNewChatFallback();
      expect(state.sent).toHaveLength(1);
    } finally { vi.restoreAllMocks(); }
  });
  it('reclaims a stuck orphan reservation during live retries, retaining the same B and ticket identity', async () => {
    const now = Date.now();
    await persistResumeSourceBrowser('stuck-live-token', 'aaaaaaaaaaaaaaaa');
    state.durables.set('resume-newchat-fallback', { version: 1, jobs: [{
      sourceSessionId: 'source-session', sourceConversationId: 'chat-A', handoffId: 'handoff-1',
      failedToken: 'stuck-live-token', inputId: 'stuck-live-input', projectId: state.source.projectId,
      sourceBrowserId: 'aaaaaaaaaaaaaaaa', title: 'Original title', acceptedAt: now,
      stage: 'reserved'
    }] });
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    try {
      // No recoverResumeNewChatFallback or simulated restart: ordinary status
      // and retry calls must release the expired reservation on the live app.
      expect(await resumeNewChatFallbackReserved('stuck-live-token')).toBe(false);
      expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
        'stuck-live-token', 'aaaaaaaaaaaaaaaa')).toBe(true);
      expect(state.sent).toHaveLength(1);
      expect(state.sent[0]?.id).toBe('stuck-live-input');
      expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
        'stuck-live-token', 'aaaaaaaaaaaaaaaa')).toBe(true);
      await persistResumeSourceBrowser('new-third-ticket', 'aaaaaaaaaaaaaaaa');
      expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
        'new-third-ticket', 'aaaaaaaaaaaaaaaa')).toBe(false);
      expect(state.sent).toHaveLength(1);
    } finally { vi.restoreAllMocks(); }
  });
  it('retries the exact failed B outbox row only if the opening was never offered or sent', async () => {
    const now = Date.now();
    await persistResumeSourceBrowser('failed-before-offer', 'aaaaaaaaaaaaaaaa');
    const inputId = 'never-offered-failed-B';
    state.durables.set('resume-newchat-fallback', { version: 1, jobs: [{
      sourceSessionId: 'source-session', sourceConversationId: 'chat-A', handoffId: 'handoff-1',
      failedToken: 'failed-before-offer', inputId, projectId: state.source.projectId,
      sourceBrowserId: 'aaaaaaaaaaaaaaaa', title: 'Original title', acceptedAt: now, stage: 'reserved'
    }] });
    state.destination = { id: inputId, conversationId: null, projectId: state.source.projectId };
    state.rows = [{ id: inputId, sessionId: inputId, state: 'failed', conversationId: null,
      text: 'COMPANY_WORKERS_PREAMBLE\nFull recorded original briefing', opening: true,
      transportIntent: 'browser', owner: null } as typeof state.rows[number]];
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    try {
      expect(await resumeNewChatFallbackReserved('failed-before-offer')).toBe(false);
      expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
        'failed-before-offer', 'aaaaaaaaaaaaaaaa')).toBe(true);
      expect(state.sent).toEqual([{ id: inputId, retry: true, refreshPreparedText: true }]);
      await persistResumeSourceBrowser('third-ticket', 'aaaaaaaaaaaaaaaa');
      expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
        'third-ticket', 'aaaaaaaaaaaaaaaa')).toBe(false);
      expect(state.sent).toHaveLength(1);
    } finally { vi.restoreAllMocks(); }
  });
  it('never retries a failed opening if a browser previously received an offer', async () => {
    const now = Date.now();
    const inputId = 'possibly-offered-B';
    state.durables.set('resume-newchat-fallback', { version: 1, jobs: [{
      sourceSessionId: 'source-session', sourceConversationId: 'chat-A', handoffId: 'handoff-1',
      failedToken: 'ambiguous-ticket', inputId, projectId: state.source.projectId,
      sourceBrowserId: 'aaaaaaaaaaaaaaaa', title: 'Original title', acceptedAt: now, stage: 'reserved'
    }] });
    state.destination = { id: inputId, conversationId: null, projectId: state.source.projectId };
    state.rows = [{ id: inputId, sessionId: inputId, state: 'failed', conversationId: null,
      opening: true, transportIntent: 'browser', owner: null, offeredAt: now } as typeof state.rows[number]];
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    try {
      expect(await resumeNewChatFallbackReserved('ambiguous-ticket')).toBe(true);
      await persistResumeSourceBrowser('another-ticket', 'aaaaaaaaaaaaaaaa');
      expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
        'another-ticket', 'aaaaaaaaaaaaaaaa')).toBe(false);
      expect(state.sent).toHaveLength(0);
    } finally { vi.restoreAllMocks(); }
  });
  it('retains an orphan-looking reservation when its outbox input is still durable', async () => {
    const now = Date.now();
    state.durables.set('resume-newchat-fallback', { version: 1, jobs: [{
      sourceSessionId: 'source-session', sourceConversationId: 'chat-A', handoffId: 'handoff-1',
      failedToken: 'claimed-token', inputId: 'claimed-input', projectId: state.source.projectId,
      sourceBrowserId: 'aaaaaaaaaaaaaaaa', title: 'Original title', acceptedAt: now,
      stage: 'reserved'
    }] });
    state.rows = [{ id: 'claimed-input', state: 'claimed', conversationId: null }];
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    try {
      resetResumeNewChatFallbackForTests();
      await recoverResumeNewChatFallback();
      await persistResumeSourceBrowser('different-ticket', 'aaaaaaaaaaaaaaaa');
      expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
        'different-ticket', 'aaaaaaaaaaaaaaaa')).toBe(false);
    } finally { vi.restoreAllMocks(); }
  });
  it('CEO can discard only an answered rescue with archived B and durably retired source, preserving both sessions', async () => {
    const inputId = 'answered-rescue-B';
    state.source.conversationId = 'chat-C';
    state.source.chatIds.push('chat-B', 'chat-C');
    state.source.retiredChatAt['chat-A'] = 200;
    state.destination = { id: inputId, conversationId: 'chat-B', projectId: state.source.projectId, archivedAt: 300 };
    state.durables.set('resume-newchat-fallback', { version: 1, jobs: [{
      sourceSessionId: state.source.id, sourceConversationId: 'chat-A', handoffId: 'handoff-1',
      failedToken: 'answered-rescue-token', inputId, projectId: state.source.projectId,
      sourceBrowserId: 'aaaaaaaaaaaaaaaa', title: 'Original title', acceptedAt: 100, stage: 'answered',
      firstAnswer: { conversationId: 'chat-B', inputMessageId: 'question-1', answerMessageId: 'answer-1' }
    }] });
    const offer = await resumeNewChatRescueInfo(state.source.id);
    expect(offer).toMatchObject({ destinationSessionId: inputId, destinationConversationId: 'chat-B',
      stage: 'answered', canDiscard: true, destinationArchived: true });
    expect(await discardAnsweredResumeNewChatRescue(state.source.id, offer!, Symbol('forged'))).toBe(false);
    state.failLedgerWrite = true;
    await expect(discardAnsweredResumeNewChatRescue(state.source.id, offer!, ANSWERED_RESCUE_DISCARD_NATIVE_PROOF))
      .rejects.toThrow('fallback ledger fsync refused');
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{ stage: 'answered' }] });
    state.failLedgerWrite = false;
    expect(await discardAnsweredResumeNewChatRescue(state.source.id, offer!, ANSWERED_RESCUE_DISCARD_NATIVE_PROOF)).toBe(true);
    expect(state.durables.get('resume-newchat-fallback')).toMatchObject({ jobs: [{
      stage: 'discarded-by-ceo', discardedBy: 'ceo', firstAnswer: { answerMessageId: 'answer-1' }
    }] });
    expect(state.destination).toMatchObject({ id: inputId, conversationId: 'chat-B', archivedAt: 300 });
    expect(state.source.conversationId).toBe('chat-C');
    expect(state.sent).toHaveLength(0);
    expect(await resumeNewChatRescueInfo(state.source.id)).toBeNull();
  });
  it('does not offer CEO discard while the answered destination is not archived', async () => {
    state.source.conversationId = 'chat-C';
    state.source.chatIds.push('chat-C');
    state.source.retiredChatAt['chat-A'] = 200;
    state.destination = { id: 'answered-rescue-B', conversationId: 'chat-B', projectId: state.source.projectId };
    state.durables.set('resume-newchat-fallback', { version: 1, jobs: [{
      sourceSessionId: state.source.id, sourceConversationId: 'chat-A', handoffId: 'handoff-1',
      failedToken: 'answered-rescue-token', inputId: 'answered-rescue-B', projectId: state.source.projectId,
      sourceBrowserId: 'aaaaaaaaaaaaaaaa', title: 'Original title', acceptedAt: 100, stage: 'answered',
      firstAnswer: { conversationId: 'chat-B', inputMessageId: 'question-1', answerMessageId: 'answer-1' }
    }] });
    expect(await resumeNewChatRescueInfo(state.source.id)).toMatchObject({ stage: 'answered', canDiscard: false });
  });
});
