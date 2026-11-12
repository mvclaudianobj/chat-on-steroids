import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  durables: new Map<string, unknown>(),
  failOriginWrite: false,
  failLedgerWrite: false,
  source: { id: 'source-session', conversationId: 'chat-A', lastHandoffId: 'handoff-1',
    title: 'Original title', projectId: '12345678-1234-4234-8234-123456789abc', archivedAt: undefined as number | undefined },
  destination: null as null | { id: string; conversationId: string | null; projectId: string | null; archivedAt?: number },
  rows: [] as Array<{ id: string; state: string; conversationId: string | null }>,
  journalQuestions: [] as Array<{ kind: 'user_message'; seq: number; origin?: number; inputId?: string; messageId: string; conversationId: string }>,
  quiet: true,
  answer: null as null | { messageId: string; text: string },
  answerIsFirst: true,
  answerReads: 0,
  rebindDuringAnswer: false,
  sent: [] as Array<Record<string, unknown>>,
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
  getSession: async (id: string) => id === state.source.id ? state.source :
    id === state.destination?.id ? state.destination : null,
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
  savedBriefForNewChat: async () => 'Full recorded original briefing',
  recreationSourceQuiet: async () => state.quiet
}));
vi.mock('../src/main/session/recorder.js', () => ({ onSessionChange: () => () => undefined }));
vi.mock('../src/main/session/handoff.js', () => ({
  resumeBootstrapText: (summary: string) => `COMPANY_WORKERS_PREAMBLE\n${summary}`
}));
vi.mock('../src/main/session/start-input.js', () => ({
  sendDesktopInput: async (entry: Record<string, unknown>) => {
    state.sent.push(entry);
    const id = String(entry.id);
    state.destination = { id, conversationId: null, projectId: String(entry.projectId) };
    state.rows = [{ id, state: 'queued', conversationId: null }];
    return { id, state: 'queued' };
  },
  retryNeverOfferedResumeOpening: async (id: string) => {
    const row = state.rows.find(entry => entry.id === id);
    if (!row || row.state !== 'failed') return null;
    row.state = 'queued';
    state.sent.push({ id, retry: true });
    return row;
  }
}));
vi.mock('../src/main/session/input.js', () => ({ listInputs: async () => state.rows }));
vi.mock('../src/main/session/local-archive.js', () => ({
  archiveAnsweredResumeSourceLocally: async (id: string) => {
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
vi.mock('../src/main/logger.js', () => ({ logInfo: () => undefined, logWarn: () => undefined }));

const { startResumeNewChatFallback, resumeNewChatFallbackReserved, reconcileResumeNewChatFallback,
  resumeNewChatBrowserAllowed, resumeNewChatPinnedToBrowser,
  resumeNewChatSourceHasRescue, resumeNewChatRescueInfo,
  untransferredResumeSeatContext,
  listResumeSeatTransferOffers, verifiedResumeSeatTransfer,
  requestResumeSeatTransferRestore, prepareResumeSeatTransferUndo, finishResumeSeatTransferUndo,
  persistResumeSourceBrowser, readResumeSourceBrowser,
  resetResumeNewChatFallbackForTests, recoverResumeNewChatFallback } =
  await import('../src/main/resume-newchat-fallback.js');

beforeEach(() => {
  state.durables.clear();
  state.failOriginWrite = false;
  state.failLedgerWrite = false;
  state.source.lastHandoffId = 'handoff-1';
  state.source.archivedAt = undefined;
  state.destination = null;
  state.rows = []; state.journalQuestions = []; state.quiet = true; state.answer = null;
  state.answerIsFirst = true; state.answerReads = 0; state.rebindDuringAnswer = false;
  state.sent = []; state.archives = []; state.titles = [];
  state.providerQueue = []; state.providerAck = false; state.providerRestoreAck = false;
  state.providerRestores = []; state.providerSuperseded = false; state.companyPrincipal = null; state.destinationPrincipal = null;
  state.companyUndoReceipt = null;
  state.activityDuringArchive = false; state.companyDuringArchive = false; state.rollbacks = [];
  resetResumeNewChatFallbackForTests();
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
      opening: true, transportIntent: 'browser', owner: null } as typeof state.rows[number]];
    vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    try {
      expect(await resumeNewChatFallbackReserved('failed-before-offer')).toBe(false);
      expect(await startResumeNewChatFallback('source-session', 'chat-A', 'handoff-1',
        'failed-before-offer', 'aaaaaaaaaaaaaaaa')).toBe(true);
      expect(state.sent).toEqual([{ id: inputId, retry: true }]);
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
});
