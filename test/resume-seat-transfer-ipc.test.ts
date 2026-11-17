import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  handler: null as null | ((event: any, payload: unknown) => Promise<any>),
  handlers: new Map<string, (event: any, payload: unknown) => Promise<any>>(),
  nativeChoice: 1,
  frame: {} as object,
  destroyed: false,
  proof: true,
  changedAfterDialog: false,
  calls: [] as Array<{ action: string; payload: any }>,
  discardCalls: [] as Array<{ sourceSessionId: string; proof: symbol }>,
  reconcileFails: false, stage: 'answered',
  operation: 'transfer' as 'transfer' | 'restore' | 'undo',
  company: { demo: false, chatBindings: {}, confirmedChatBindings: {
    marks2: { sessionId: 'source-session', conversationId: 'chat-A', confirmedBy: 'ceo', confirmedAt: 123 }
  } } as any
}));
const offer = () => ({
  token: 'failed-token-1', inputId: '22222222-2222-4222-8222-222222222222',
  principal: 'marks2', principals: ['marks2'], sourceSessionId: 'source-session', sourceConversationId: 'chat-A',
  destinationSessionId: '22222222-2222-4222-8222-222222222222',
  destinationConversationId: 'chat-B', title: 'Edith', answerMessageId: 'first-answer',
  stage: state.stage, action: state.operation
});
vi.mock('electron', () => ({
  dialog: { showMessageBox: vi.fn(async () => {
    if (state.changedAfterDialog) state.proof = false;
    return { response: state.nativeChoice };
  }) }
}));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({
  registerMarkspanelProtectedIpc: (channel: string, handler: any) => { state.handler = handler; state.handlers.set(channel, handler); },
  requireMarkspanelAccess: () => undefined
}));
vi.mock('../src/main/resume-newchat-fallback.js', () => ({
  verifiedResumeSeatTransfer: async (token: string, inputId: string) =>
    state.proof && token === offer().token && inputId === offer().inputId ? offer() : null,
  requestResumeSeatTransferRestore: vi.fn(async () => true),
  prepareResumeSeatTransferUndo: vi.fn(async () => true),
  finishResumeSeatTransferUndo: vi.fn(async () => true),
  reconcileResumeNewChatFallback: vi.fn(async () => { if (state.reconcileFails) throw new Error('archive service offline'); }),
  resumeNewChatRescueInfo: async (_sourceSessionId: string) => state.proof ? ({
    destinationSessionId: '22222222-2222-4222-8222-222222222222', destinationConversationId: 'chat-B',
    title: 'Edith B', stage: 'answered', canDiscard: true, sourceConversationId: 'chat-A', destinationArchived: true
  }) : null,
  discardAnsweredResumeNewChatRescue: async (sourceSessionId: string, _expected: unknown, proof: symbol) => {
    state.discardCalls.push({ sourceSessionId, proof }); return state.proof;
  }
}));
vi.mock('../src/main/company-store.js', () => ({
  getCompany: async () => structuredClone(state.company),
  mutateCompany: async (action: string, payload: any, assertAuthorized: () => void) => {
    assertAuthorized(); state.calls.push({ action, payload }); return state.company;
  }
}));
vi.mock('../src/main/session/store.js', () => ({
  onSessionSlotAuthorityChanged: vi.fn(() => () => undefined),
  getSession: async (id: string) => ({
    id, title: id === 'source-session' ? 'Edith A' : 'Edith B',
    conversationId: id === 'source-session' ? 'chat-A' : 'chat-B'
  })
}));
vi.mock('../src/main/company-coo-approval.js', () => ({
  cooHostApprover: () => ({ revoke: async () => undefined })
}));
vi.mock('../src/main/logger.js', () => ({ logInfo: () => undefined, logWarn: () => undefined }));
const { registerResumeSeatTransferIpc } = await import('../src/main/resume-seat-transfer.js');
const { ANSWERED_RESCUE_DISCARD_NATIVE_PROOF } = await import('../src/main/resume-seat-transfer-proof.js');

describe('CEO-only native rescue seat transfer', () => {
  const window = { isDestroyed: () => state.destroyed,
    webContents: { get mainFrame() { return state.frame; } } } as any;
  const invoke = (token = offer().token, inputId = offer().inputId, action = state.operation, trustedFrame = true) =>
    state.handler!({
      sender: window.webContents, senderFrame: trustedFrame ? window.webContents.mainFrame : {}
    }, { token, inputId, action });
  beforeEach(() => {
    state.handler = null; state.handlers.clear(); state.nativeChoice = 1; state.frame = {}; state.destroyed = false;
    state.proof = true; state.changedAfterDialog = false; state.reconcileFails = false;
    state.calls = []; state.discardCalls = []; state.stage = 'answered'; state.operation = 'transfer';
    registerResumeSeatTransferIpc(() => window);
  });
  it('does not transfer without a human native confirmation', async () => {
    expect(state.calls).toEqual([]);
    state.nativeChoice = 0;
    expect((await invoke()).ok).toBe(false);
    expect(state.calls).toEqual([]);
  });
  it('accepts only an exact proved pair after native consent', async () => {
    expect((await invoke('wrong-token')).ok).toBe(false);
    expect((await invoke(offer().token, '00000000-0000-4000-8000-000000000000')).ok).toBe(false);
    state.proof = false;
    expect((await invoke()).ok).toBe(false);
    state.proof = true;
    expect((await invoke(offer().token, offer().inputId, 'transfer', false)).ok).toBe(false);
    expect(state.calls).toEqual([]);
    expect((await invoke()).ok).toBe(true);
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toMatchObject({ action: 'resumeFallbackSeatTransfer',
      payload: { operation: 'transfer', principal: 'marks2',
        sourceSessionId: 'source-session', destinationConversationId: 'chat-B' } });
  });
  it('rejects a replacement of the answer proof while the dialog is open', async () => {
    state.changedAfterDialog = true;
    expect((await invoke()).ok).toBe(false);
    expect(state.calls).toEqual([]);
  });
  it('does not misreport a committed seat transfer as refused when archive reconciliation fails', async () => {
    state.reconcileFails = true;
    const result = await invoke();
    expect(result).toMatchObject({ ok: true, data: { reconciliationPending: true } });
    expect(state.calls).toHaveLength(1);
  });
  it('restores A before allowing a reversible undo', async () => {
    state.stage = 'archived'; state.operation = 'restore';
    expect((await invoke()).ok).toBe(true);
    expect(state.calls).toEqual([]);
    state.stage = 'undo-ready'; state.operation = 'undo';
    expect((await invoke()).ok).toBe(true);
    expect(state.calls[0]?.payload.operation).toBe('undo');
  });
  it('requires a native CEO confirmation and exact revalidation to discard an answered rescue', async () => {
    const handler = state.handlers.get('marksCompany:answeredRescueDiscardTrustedClick')!;
    const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
    state.nativeChoice = 0;
    expect((await handler(event, { sourceSessionId: 'source-session' })).ok).toBe(false);
    expect(state.discardCalls).toHaveLength(0);
    state.nativeChoice = 1;
    state.changedAfterDialog = true;
    expect((await handler(event, { sourceSessionId: 'source-session' })).ok).toBe(false);
    expect(state.discardCalls).toHaveLength(0);
    state.changedAfterDialog = false; state.proof = true;
    expect((await handler(event, { sourceSessionId: 'source-session' })).ok).toBe(true);
    expect(state.discardCalls).toEqual([{ sourceSessionId: 'source-session', proof: ANSWERED_RESCUE_DISCARD_NATIVE_PROOF }]);
  });
});
