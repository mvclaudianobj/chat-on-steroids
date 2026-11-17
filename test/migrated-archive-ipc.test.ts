import { beforeEach, describe, expect, it, vi } from 'vitest';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: any, data: unknown) => Promise<any>>(),
  choice: 1, destroyed: false, changed: false, mutateDuringDialog: false, calls: 0,
  frame: {} as object,
  company: { demo: false, chatBindings: {},
    confirmedChatBindings: { marks2: { sessionId: '11111111-1111-4111-8111-111111111111', conversationId: 'chat-a' } } }
}));
const offer = () => ({
  sourceSessionId: A, sourceConversationId: 'chat-a',
  destinationSessionId: B, destinationConversationId: 'chat-b',
  sourceTitle: 'Edith A', destinationTitle: 'Edith B',
  contextTokens: 1_200_000, autoTokens: 300_000,
  sourceUpdatedAt: state.changed ? 21 : 20, token: 'failed-token',
  firstAnswerMessageId: 'first-final', principals: ['marks2'],
  workers: [{ id: 'worker-1', state: 'finished', completedReportAckedAt: 8 }],
  outbox: [{ id: '33333333-3333-4333-8333-333333333333',
    state: 'queued', preview: 'Old pending work', canDiscard: true, canMove: true }],
  blockers: [], family: true
});
vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn(async () => {
  if (state.mutateDuringDialog) state.changed = true;
  return { response: state.choice };
}) } }));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({
  registerMarkspanelProtectedIpc: (name: string, handler: any) => state.handlers.set(name, handler),
  requireMarkspanelAccess: () => undefined
}));
vi.mock('../src/main/migrated-archive.js', () => ({
  authorizeMigratedArchiveSelection: async (items: Array<{ sourceSessionId: string }>) => {
    if (items.length !== 1 || items[0]?.sourceSessionId !== A)
      throw Error('Seleção duplicada ou origem inválida');
    return { offers: [offer()] };
  },
  archiveMigratedSources: async () => { state.calls++; return [{ sourceSessionId: A, archived: true }]; }
}));
vi.mock('../src/main/company-store.js', () => ({
  getCompany: async () => structuredClone(state.company)
}));
vi.mock('../src/main/company-coo-approval.js', () => ({
  cooHostApprover: () => ({ revoke: () => { throw Error('COO must not authorize'); } })
}));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));
vi.mock('../src/main/main-texts.js', () => ({ mainText: (key: string) => key }));
const { registerResumeSeatTransferIpc } = await import('../src/main/resume-seat-transfer.js');
const choice = () => ({ items: [{ sourceSessionId: A, outbox: [{
  id: '33333333-3333-4333-8333-333333333333', action: 'discard'
}] }] });

describe('migrated source family archive main-window and native CEO consent', () => {
  const window = { isDestroyed: () => state.destroyed,
    webContents: { get mainFrame() { return state.frame; } } } as any;
  const invoke = (body: unknown = choice(), good = true) => state.handlers.get('marksCompany:archiveMigratedTrustedClick')!({
    sender: window.webContents, senderFrame: good ? window.webContents.mainFrame : {}
  }, body);
  beforeEach(() => {
    state.handlers.clear(); state.choice = 1; state.destroyed = false;
    state.changed = false; state.mutateDuringDialog = false; state.calls = 0; state.frame = {};
    registerResumeSeatTransferIpc(() => window);
  });
  it('no confirmation, no archive; guarded native IPC distinct from seat transfer', async () => {
    expect(state.handlers.has('marksCompany:rescueSeatTrustedClick')).toBe(true);
    state.choice = 0;
    expect((await invoke()).ok).toBe(false);
    expect(state.calls).toBe(0);
  });
  it('rejects wrong sender, malformed choice, duplicate sources and replaced snapshot', async () => {
    expect((await invoke(choice(), false)).ok).toBe(false);
    expect((await invoke({ items: [choice().items[0], choice().items[0]] })).ok).toBe(false);
    expect((await invoke({ items: [{ sourceSessionId: B, outbox: [] }] })).ok).toBe(false);
    state.mutateDuringDialog = true;
    expect((await invoke()).ok).toBe(false);
    expect(state.calls).toBe(0);
  });
  it('one native confirmation includes A/B, worker, outbox and risk; changes no grant through COO', async () => {
    const copy = structuredClone(state.company.confirmedChatBindings);
    const result = await invoke();
    expect(result).toMatchObject({ ok: true, data: [{ sourceSessionId: A, archived: true }] });
    expect(state.calls).toBe(1);
    expect(state.company.confirmedChatBindings).toEqual(copy);
    const { dialog } = await import('electron');
    const native = (vi.mocked(dialog.showMessageBox).mock.calls.at(-1) as unknown as unknown[])?.at(-1) as any;
    expect(native).toMatchObject({
      type: 'warning', defaultId: 0, cancelId: 0
    });
    const detail = String(native?.detail);
    expect(detail).toContain(A);
    expect(detail).toContain(B);
    expect(detail).toContain('worker-1');
    expect(detail).toContain('Old pending work');
  });
});
