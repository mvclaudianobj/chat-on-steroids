import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: any, payload: unknown) => Promise<any>>(),
  frame: {} as object, destroyed: false, nativeChoice: 1,
  changedDuringDialog: false, offerExists: true, closed: 0,
  company: { chatBindings: {}, confirmedChatBindings: {
    marks2: { sessionId: 'source-session', conversationId: 'chat-A', confirmedBy: 'ceo' }
  } } as any
}));
const id = '22222222-2222-4222-8222-222222222222';
const offer = () => ({
  token: 'failed-token-1', inputId: id,
  sourceSessionId: 'source-session', sourceConversationId: 'chat-A',
  destinationSessionId: id, destinationConversationId: null,
  sourceTitle: 'Edith A', destinationTitle: 'Edith B',
  acceptedAt: 1, sourceUpdatedAt: 12, destinationUpdatedAt: 13,
  stage: 'admitted', outboxState: 'browser',
  principals: ['marks2'], reason: 'age'
});
vi.mock('electron', () => ({
  dialog: { showMessageBox: vi.fn(async () => {
    if (state.changedDuringDialog) state.offerExists = false;
    return { response: state.nativeChoice };
  }) }
}));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({
  registerMarkspanelProtectedIpc: (name: string, handler: any) => state.handlers.set(name, handler),
  requireMarkspanelAccess: () => undefined
}));
vi.mock('../src/main/resume-newchat-fallback.js', () => ({
  listStaleUnprovenRescueOffers: async () => state.offerExists ? [offer()] : [],
  closeStaleUnprovenRescue: async (token: string, input: string, current: unknown, proof: symbol) => {
    const { STALE_RESCUE_NATIVE_PROOF } = await import('../src/main/resume-seat-transfer-proof.js');
    if (!state.offerExists || token !== offer().token || input !== id ||
        JSON.stringify(current) !== JSON.stringify(offer()) || proof !== STALE_RESCUE_NATIVE_PROOF) return false;
    state.closed++;
    return true;
  }
}));
vi.mock('../src/main/company-store.js', () => ({
  getCompany: async () => structuredClone(state.company)
}));
vi.mock('../src/main/company-coo-approval.js', () => ({
  cooHostApprover: () => ({ revoke: async () => { throw Error('COO must not approve stale rescue'); } })
}));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));
vi.mock('../src/main/main-texts.js', () => ({ mainText: (key: string) => key }));

const { registerResumeSeatTransferIpc } = await import('../src/main/resume-seat-transfer.js');

describe('unproven rescue closure is CEO native-only and never changes a Company seat', () => {
  const window = { isDestroyed: () => state.destroyed,
    webContents: { get mainFrame() { return state.frame; } } } as any;
  const invoke = (token = offer().token, inputId = offer().inputId, trusted = true) =>
    state.handlers.get('marksCompany:staleRescueTrustedClick')!({
      sender: window.webContents,
      senderFrame: trusted ? window.webContents.mainFrame : {}
    }, { token, inputId });
  beforeEach(() => {
    state.handlers.clear(); state.frame = {}; state.destroyed = false;
    state.nativeChoice = 1; state.changedDuringDialog = false;
    state.offerExists = true; state.closed = 0;
    registerResumeSeatTransferIpc(() => window);
  });
  it('never closes without confirmed native CEO consent', async () => {
    state.nativeChoice = 0;
    expect((await invoke()).ok).toBe(false);
    expect(state.closed).toBe(0);
  });
  it('rejects incorrect A/B pair, unauthorized sender and changes while dialog is open', async () => {
    expect((await invoke('wrong-token')).ok).toBe(false);
    expect((await invoke(offer().token, '00000000-0000-4000-8000-000000000000')).ok).toBe(false);
    expect((await invoke(offer().token, offer().inputId, false)).ok).toBe(false);
    state.changedDuringDialog = true;
    expect((await invoke()).ok).toBe(false);
    expect(state.closed).toBe(0);
  });
  it('closes exactly the CEO-approved pair while keeping the existing seat unchanged', async () => {
    const grant = structuredClone(state.company.confirmedChatBindings);
    const result = await invoke();
    expect(result).toMatchObject({ ok: true, data: { closed: true } });
    expect(state.closed).toBe(1);
    expect(state.company.confirmedChatBindings).toEqual(grant);
    expect(state.handlers.has('marksCompany:rescueSeatTrustedClick')).toBe(true);
  });
});
