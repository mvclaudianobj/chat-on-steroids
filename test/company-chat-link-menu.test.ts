import { beforeEach, describe, expect, it, vi } from 'vitest';
import { emptyCompany } from '../src/shared/company.js';

const state = vi.hoisted(() => ({
  handler: null as null | ((event: any, request: any) => Promise<any>),
  nativeChoice: 1,
  senderValid: true,
  archived: false,
  worker: false, ended: false,
  frame: {} as object,
  revokeFrameDuringMutation: false,
  mutate: [] as any[],
  mockCompany: null as any,
  session: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  old: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
}));
vi.mock('electron', () => ({
  dialog: { showMessageBox: vi.fn(async () => ({ response: state.nativeChoice })) }
}));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({
  registerMarkspanelProtectedIpc: (_: string, handler: any) => { state.handler = handler; },
  requireMarkspanelAccess: () => undefined
}));
vi.mock('../src/main/company-store.js', () => ({
  getCompany: vi.fn(async () => structuredClone(state.mockCompany)),
  mutateCompany: vi.fn(async (action: string, payload: any, assertAuthorized?: () => void) => {
    await Promise.resolve();
    if (state.revokeFrameDuringMutation) state.frame = {};
    assertAuthorized?.();
    state.mutate.push({ action, payload });
    return state.mockCompany;
  })
}));
vi.mock('../src/main/session/store.js', () => ({
  getSession: vi.fn(async (sessionId: string) => ({
    id: sessionId, title: sessionId === state.old ? 'Old COO chat' : 'Target chat',
    conversationId: sessionId, archivedAt: state.archived && sessionId === state.session ? 12 : null,
    endedAt: state.ended ? 99 : null, origin: state.worker && sessionId === state.session ? { kind: 'worker' } : null
  }))
}));
vi.mock('../src/main/main-texts.js', () => ({ mainText: (text: string) => text }));
vi.mock('../src/main/platform.js', () => ({ requireMarksFeature: () => undefined }));
import { registerCompanyChatLinkMenuIpc } from '../src/main/company-chat-link-menu.js';

describe('native CEO Company chat linking', () => {
  const window = { isDestroyed: () => false, webContents: { get mainFrame() { return state.frame; } } } as any;
  const invoke = async (action: 'view' | 'link' | 'unlink', principal?: string) => state.handler!(
    { sender: state.senderValid ? window.webContents : {}, senderFrame: window.webContents.mainFrame },
    { action, sessionId: state.session, ...(principal ? { principal } : {}) }
  );
  beforeEach(() => {
    state.handler = null; state.nativeChoice = 1; state.senderValid = true;
    state.archived = false; state.worker = false; state.ended = false; state.mutate = [];
    state.frame = {}; state.revokeFrameDuringMutation = false;
    state.mockCompany = emptyCompany();
    state.mockCompany.demo = false;
    state.mockCompany.company.seats = ['marks1', 'marks2'];
    registerCompanyChatLinkMenuIpc(() => window);
  });
  it('lists configured seats and roles with the current occupant and current links', async () => {
    state.mockCompany.chatBindings['marks-coo'] = state.old;
    state.mockCompany.confirmedChatBindings.marks1 = {
      sessionId: state.session, conversationId: state.session, confirmedBy: 'ceo', confirmedAt: 10
    };
    const answer = await invoke('view');
    expect(answer.ok).toBe(true);
    expect(answer.data.currentPrincipals).toContain('marks1');
    expect(answer.data.principals.find((p: any) => p.id === 'marks-coo')).toMatchObject({
      kind: 'role', occupantSessionId: state.old, occupantTitle: 'Old COO chat'
    });
    expect(answer.data.principals.find((p: any) => p.id === 'marks2')?.kind).toBe('seat');
  });
  it('links selected chat with explicit native confirmation only', async () => {
    const answer = await invoke('link', 'marks1');
    expect(answer.ok).toBe(true);
    expect(state.mutate).toHaveLength(1);
    expect(state.mutate[0]).toMatchObject({ action: 'chatLinkMenu', payload: { operation: 'link', principal: 'marks1', sessionId: state.session } });
  });
  it('refuses a link when its renderer frame is replaced while Company mutation waits', async () => {
    state.revokeFrameDuringMutation = true;
    const answer = await invoke('link', 'marks1');
    expect(answer.ok).toBe(false);
    expect(state.mutate).toHaveLength(0);
  });
  it('shows native replacement and refuses cancellation', async () => {
    state.mockCompany.chatBindings['marks-coo'] = state.old;
    state.nativeChoice = 0;
    const answer = await invoke('link', 'marks-coo');
    expect(answer.ok).toBe(false);
    expect(state.mutate).toHaveLength(0);
  });
  it('lets the CEO link a chat whose browser tab is closed', async () => {
    state.ended = true;
    const answer = await invoke('view');
    expect(answer.ok).toBe(true);
    expect(answer.data.eligible).toBe(true);
  });
  it('unlinks a currently bound chat with native confirmation', async () => {
    state.mockCompany.chatBindings['marks-coo'] = state.session;
    const answer = await invoke('unlink', 'marks-coo');
    expect(answer.ok).toBe(true);
    expect(state.mutate[0]?.payload.operation).toBe('unlink');
  });
  it('rejects untrusted sender, archived and worker chats', async () => {
    state.senderValid = false;
    expect((await invoke('link', 'marks1')).ok).toBe(false);
    state.senderValid = true; state.archived = true;
    expect((await invoke('link', 'marks1')).ok).toBe(false);
    state.archived = false; state.worker = true;
    expect((await invoke('link', 'marks1')).ok).toBe(false);
    expect(state.mutate).toHaveLength(0);
  });
});
