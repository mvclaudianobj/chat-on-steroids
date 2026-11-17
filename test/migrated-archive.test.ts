import { beforeEach, describe, expect, it, vi } from 'vitest';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const state = vi.hoisted(() => ({
  source: { id: '11111111-1111-4111-8111-111111111111', conversationId: 'chat-a',
    lastHandoffId: 'handoff-1', projectId: null, origin: null,
    title: 'Edith old migrated source', contextTokens: 900_000, updatedAt: 17,
    activeTurnId: null as string | null, archivedAt: undefined as number | undefined },
  destination: { id: '22222222-2222-4222-8222-222222222222', conversationId: 'chat-b',
    projectId: null, archivedAt: undefined as number | undefined, title: 'Edith new B' },
  selected: null as string | null, generating: false, hasJob: true, proved: true,
  familyCommitted: false,
  workers: [] as Array<{
    id: string; runId: string; conversationId: string; state: string; result: string;
    completedReportId: string; completedReportAckedAt: number; pending: number;
    awaitingAck: number; silenceParked: boolean
  }>,
  pending: [] as Array<{ id: string; sessionId: string; conversationId: string; text: string;
    state: string; owner: null; offeredAt?: number; sendAuthorizedAt?: number }>,
  transfers: [] as string[], archived: [] as string[], provider: [] as string[],
  decisions: [] as Array<{ id: string; action: string }>, finalizations: [] as string[],
  wal: new Map<string, any>(),
  company: { demo: false, company: { seats: ['marks2'], roles: [] },
    confirmedChatBindings: { marks2: { sessionId: '11111111-1111-4111-8111-111111111111',
      conversationId: 'chat-a' } }, chatBindings: {} }
}));

vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ compaction: { autoTokens: 300_000 } }) }));
vi.mock('../src/main/session/store.js', () => ({
  indexedSessions: async () => [state.source, state.destination]
}));
vi.mock('../src/main/session/recorder.js', () => ({
  activeSessionId: () => state.selected,
  liveConversations: () => state.generating ? [{
    sessionId: state.source.id, generating: true, activeTurnId: 'live-turn'
  }] : []
}));
vi.mock('../src/main/session/input.js', () => ({
  listInputs: async () => state.pending,
  pendingMigratedArchiveInputs: async () => state.pending,
  decideMigratedArchiveInputs: async (_a: string, _c: string, _b: string | null,
    _bc: string | null, actions: Array<{ id: string; action: string }>, _proof: symbol) => {
    state.decisions.push(...actions);
    state.pending = [];
    return true;
  }
}));
vi.mock('../src/main/agents.js', () => ({
  previewOwnedWorkerArchive: () => state.workers,
  completedIdleWorkerAssignments: () => state.workers.filter(row =>
    row.state === 'sleeping' || row.state === 'finished').map(row => ({
      conversationId: row.conversationId, completedAt: 100
    })),
  agentInfoForOwnedConversation: () => ({ role: 'prime' }),
  hasPrimeWorkerFamily: () => true
}));
vi.mock('../src/main/company-store.js', () => ({ getCompany: async () => structuredClone(state.company) }));
vi.mock('../src/main/session/local-archive.js', () => ({
  committedOwnerFamilyArchiveReceipt: () => state.familyCommitted,
  archiveSessionLocally: async (id: string) => {
    state.archived.push(id);
    state.source.archivedAt = 450;
    return state.source;
  }
}));
vi.mock('../src/main/worker-archive.js', () => ({
  queueWorkerArchives: (ids: string[]) => { state.provider.push(...ids); },
  workerArchiveWritten: async () => {}
}));
vi.mock('../src/main/resume-newchat-fallback.js', () => ({
  migratedRescueEvidence: async () => state.hasJob ? [{
    token: 'failed-token', inputId: state.destination.id,
    sourceSessionId: state.source.id, sourceConversationId: 'chat-a',
    projectId: null, handoffId: 'handoff-1',
    destinationConversationId: 'chat-b', firstAnswerMessageId: state.proved ? 'answer-b' : null,
    acceptedAt: 100, stage: state.proved ? 'answered' : 'admitted'
  }] : [],
  finalizeMigratedRescueArchive: async (token: string) => {
    state.finalizations.push(token); return true;
  }
}));
vi.mock('../src/main/resume-seat-transfer.js', () => ({
  transferRescueSeatForMigratedArchive: async (token: string) => state.transfers.push(token)
}));
vi.mock('../src/main/durable.js', () => ({
  readDurable: async (key: string) => state.wal.get(key) ?? null,
  writeDurableNow: async (key: string, data: unknown) => { state.wal.set(key, structuredClone(data)); }
}));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn() }));

const {
  listMigratedArchiveOffers, authorizeMigratedArchiveSelection, archiveMigratedSources
} = await import('../src/main/migrated-archive.js');
const { MIGRATED_ARCHIVE_NATIVE_PROOF } = await import('../src/main/resume-seat-transfer-proof.js');
const worker = () => ({
  id: 'worker-1', runId: 'run-1', conversationId: 'worker-chat',
  state: 'sleeping', result: 'done', completedReportId: 'report-1',
  completedReportAckedAt: 20, pending: 0, awaitingAck: 0, silenceParked: false
});
beforeEach(() => {
  state.source.contextTokens = 900_000; state.source.activeTurnId = null;
  state.source.archivedAt = undefined; state.destination.archivedAt = undefined;
  state.selected = null; state.generating = false; state.hasJob = true; state.proved = true;
  state.familyCommitted = false;
  state.workers = [worker()]; state.pending = [];
  state.archived = []; state.transfers = []; state.decisions = [];
  state.provider = []; state.finalizations = []; state.wal.clear();
});

describe('CEO migrated-source archive preflight, no automatic action', () => {
  it('does not offer current/in-use chat and excludes below-100% chat without a rescue job', async () => {
    state.hasJob = false; state.source.contextTokens = 299_999;
    expect(await listMigratedArchiveOffers()).toEqual([]);
    state.source.contextTokens = 300_000;
    expect(await listMigratedArchiveOffers()).toHaveLength(1);
    state.selected = A;
    expect(await listMigratedArchiveOffers()).toEqual([]);
    state.selected = null; state.generating = true;
    expect(await listMigratedArchiveOffers()).toEqual([]);
    state.generating = false; state.source.activeTurnId = 'turn';
    expect(await listMigratedArchiveOffers()).toEqual([]);
    expect(state.archived).toEqual([]);
  });

  it('active or unacknowledged worker blocks before outbox, seat transfer or archive', async () => {
    state.workers = [{ ...worker(), state: 'active' }];
    const [offer] = await listMigratedArchiveOffers();
    expect(offer?.workers[0]?.state).toBe('active');
    expect(offer?.blockers).toContainEqual({ kind: 'worker', workerId: 'worker-1' });
    await expect(authorizeMigratedArchiveSelection([{ sourceSessionId: A, outbox: [] }],
      MIGRATED_ARCHIVE_NATIVE_PROOF)).rejects.toThrow('worker ativo');
    expect(state.archived).toEqual([]);
    state.workers = [{ ...worker(), completedReportAckedAt: 0 }];
    expect((await listMigratedArchiveOffers())[0]!.blockers).not.toEqual([]);
  });

  it('CEO-chosen discard clears queued A, transfers proved A->B seat, archives idle worker family, releases fence', async () => {
    state.pending = [{ id: '33333333-3333-4333-8333-333333333333', sessionId: A,
      conversationId: 'chat-a', state: 'queued', text: 'Old pending loop task', owner: null }];
    const selection = [{ sourceSessionId: A,
      outbox: [{ id: state.pending[0]!.id, action: 'discard' as const }] }];
    const approved = await authorizeMigratedArchiveSelection(selection, MIGRATED_ARCHIVE_NATIVE_PROOF);
    expect(state.archived).toEqual([]); // Read-only preflight never archives.
    expect(approved.offers[0]).toMatchObject({ firstAnswerMessageId: 'answer-b',
      workers: [{ state: 'sleeping' }], outbox: [{ state: 'queued', canDiscard: true }] });
    const results = await archiveMigratedSources(approved.offers, selection, MIGRATED_ARCHIVE_NATIVE_PROOF, () => {});
    expect(results).toEqual([{ sourceSessionId: A, archived: true }]);
    expect(state.decisions).toEqual(selection[0]!.outbox);
    expect(state.transfers).toEqual(['failed-token']);
    expect(state.archived).toEqual([A]);
    expect(state.finalizations).toEqual(['failed-token']);
    expect(state.provider).toEqual([]); // Family WAL, not duplicate provider archive.
    expect(state.wal.get('archive-migrated-ceo')).toMatchObject({ decisions: [{ phase: 'done',
      migrationUnproven: false, archivedAt: 450 }] });
  });

  it('unproved B archives only after CEO approval and records migration unproven; never transfers chair', async () => {
    state.proved = false;
    const selection = [{ sourceSessionId: A, outbox: [] }];
    const ready = await authorizeMigratedArchiveSelection(selection, MIGRATED_ARCHIVE_NATIVE_PROOF);
    expect(ready.offers[0]).toMatchObject({ firstAnswerMessageId: null, token: 'failed-token' });
    await expect(archiveMigratedSources(ready.offers, selection, Symbol('worker'), () => {}))
      .rejects.toThrow('Apenas confirmação');
    expect(state.archived).toEqual([]);
    const results = await archiveMigratedSources(ready.offers, selection, MIGRATED_ARCHIVE_NATIVE_PROOF, () => {});
    expect(results[0]).toMatchObject({ archived: true });
    expect(state.transfers).toEqual([]);
    expect(state.wal.get('archive-migrated-ceo')).toMatchObject({ decisions: [{
      migrationUnproven: true, firstAnswerProved: false, phase: 'done'
    }] });
  });
  it('after crash repairs only the committed family archive receipt; never archives or transfers a second time', async () => {
    state.source.archivedAt = 450;
    state.wal.set('archive-migrated-ceo', { version: 1, decisions: [{
      id: 'old-ceo-decision', sourceSessionId: A, sourceConversationId: 'chat-a',
      destinationSessionId: B, token: 'failed-token', at: 10, outbox: [],
      firstAnswerProved: true, migrationUnproven: false,
      phase: 'archived', archivedAt: 450
    }] });
    const offers = await listMigratedArchiveOffers();
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ recoveryPending: true, archivedAt: 450 });
    const selection = [{ sourceSessionId: A, outbox: [] }];
    const ready = await authorizeMigratedArchiveSelection(selection, MIGRATED_ARCHIVE_NATIVE_PROOF);
    expect(await archiveMigratedSources(ready.offers, selection, MIGRATED_ARCHIVE_NATIVE_PROOF, () => {}))
      .toEqual([{ sourceSessionId: A, archived: true }]);
    expect(state.archived).toEqual([]); // WAL had already committed it.
    expect(state.transfers).toEqual([]);
    expect(state.finalizations).toEqual(['failed-token']);
    expect(state.wal.get('archive-migrated-ceo')).toMatchObject({
      decisions: [{ id: 'old-ceo-decision', phase: 'done' }]
    });
  });
  it('restores the fallback fence after a crash between family WAL commit and CEO receipt write', async () => {
    state.source.archivedAt = 450; state.familyCommitted = true;
    state.wal.set('archive-migrated-ceo', { version: 1, decisions: [{
      id: 'approved-before-crash', sourceSessionId: A, sourceConversationId: 'chat-a',
      destinationSessionId: B, token: 'failed-token', at: 10, outbox: [],
      firstAnswerProved: true, migrationUnproven: false, phase: 'approved'
    }] });
    const offers = await listMigratedArchiveOffers();
    expect(offers[0]).toMatchObject({ recoveryPending: true, archivedAt: 450 });
    const choice = [{ sourceSessionId: A, outbox: [] }];
    const ready = await authorizeMigratedArchiveSelection(choice, MIGRATED_ARCHIVE_NATIVE_PROOF);
    expect(await archiveMigratedSources(ready.offers, choice, MIGRATED_ARCHIVE_NATIVE_PROOF, () => {}))
      .toEqual([{ sourceSessionId: A, archived: true }]);
    expect(state.archived).toEqual([]); // No duplicate family archive.
    expect(state.finalizations).toEqual(['failed-token']);
    expect(state.wal.get('archive-migrated-ceo')).toMatchObject({
      decisions: [{ id: 'approved-before-crash', phase: 'done', archivedAt: 450 }]
    });
  });
});
