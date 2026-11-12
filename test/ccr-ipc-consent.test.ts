import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  handler: null as null | ((event: unknown, input: unknown) => Promise<unknown>),
  showMessageBox: vi.fn(async () => ({ response: 0 })),
  service: vi.fn(async () => ({ service: { state: 'running' } })),
  autoStart: vi.fn(async () => undefined),
  status: vi.fn(async () => ({ autoStart: true })),
  install: vi.fn(async () => ({})),
  openUi: vi.fn(async () => undefined)
}));

vi.mock('electron', () => ({ dialog: { showMessageBox: state.showMessageBox } }));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({
  requireMarkspanelAccess: () => undefined,
  registerMarkspanelProtectedIpc: (_channel: string, handler: typeof state.handler) => { state.handler = handler; }
}));
vi.mock('../src/main/markspanel-auth.js', () => ({ markspanelAccessBlocked: () => false }));
vi.mock('../src/main/platform.js', () => ({
  hostMarksCompatibility: () => ({ ccr: { status: 'unavailable' } }), requireMarksFeature: () => undefined
}));
vi.mock('../src/main/main-texts.js', () => ({ mainText: (text: string) => text }));
vi.mock('../src/main/ccr/service.js', () => ({
  bindCcrRouting: () => undefined, startCcrOnLaunch: async () => undefined,
  ccrInstall: state.install, ccrOpenUi: state.openUi,
  ccrService: state.service, ccrStatus: state.status, setCcrAutoStart: state.autoStart
}));

const { registerCcrIpc } = await import('../src/main/ccr/ipc.js');
const contents = { send: vi.fn(), mainFrame: {} };
const window = { webContents: contents, isDestroyed: () => false };
let currentWindow: typeof window | null = window;

beforeEach(() => {
  state.service.mockClear(); state.autoStart.mockClear(); state.status.mockClear();
  state.install.mockClear(); state.openUi.mockClear();
  contents.mainFrame = {};
  currentWindow = window;
  state.showMessageBox.mockReset().mockResolvedValue({ response: 0 });
  registerCcrIpc(() => currentWindow as never);
});

const invoke = (payload: unknown) => state.handler!({ sender: contents, senderFrame: contents.mainFrame }, payload) as Promise<{ ok: boolean; error?: string }>;

describe('CCR profile consent IPC boundary', () => {
  it('rejects forged confirmed:true for starting, restarting and enabling autostart', async () => {
    for (const payload of [
      { action: 'service', op: 'start', confirmed: true },
      { action: 'service', op: 'restart', confirmed: true },
      { action: 'autoStart', enabled: true, confirmed: true }
    ]) expect((await invoke(payload)).ok).toBe(false);
    expect(state.showMessageBox).not.toHaveBeenCalled();
    expect(state.service).not.toHaveBeenCalled();
    expect(state.autoStart).not.toHaveBeenCalled();
  });

  it('requires a native main-process confirmation before every profile-changing action', async () => {
    expect(await invoke({ action: 'service', op: 'start' })).toMatchObject({ ok: false, error: 'ccr_profile_consent_required' });
    expect(state.service).not.toHaveBeenCalled();
    expect(await invoke({ action: 'autoStart', enabled: true })).toMatchObject({ ok: false, error: 'ccr_profile_consent_required' });
    expect(state.autoStart).not.toHaveBeenCalled();
    state.showMessageBox.mockResolvedValue({ response: 1 });
    expect((await invoke({ action: 'service', op: 'restart' })).ok).toBe(true);
    expect((await invoke({ action: 'autoStart', enabled: true })).ok).toBe(true);
    expect(state.service).toHaveBeenCalledExactlyOnceWith('restart');
    expect(state.autoStart).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('permits stopping and disabling autostart without a profile-consent dialog', async () => {
    expect((await invoke({ action: 'service', op: 'stop' })).ok).toBe(true);
    expect((await invoke({ action: 'autoStart', enabled: false })).ok).toBe(true);
    expect(state.showMessageBox).not.toHaveBeenCalled();
  });

  it('refuses profile changes when navigation replaces the originating frame during native consent', async () => {
    let resolveDialog!: (value: { response: number }) => void;
    state.showMessageBox.mockImplementationOnce(() => new Promise(resolve => { resolveDialog = resolve; }));
    const running = invoke({ action: 'service', op: 'start' });
    await vi.waitFor(() => expect(state.showMessageBox).toHaveBeenCalledOnce());
    contents.mainFrame = {};
    resolveDialog({ response: 1 });
    expect(await running).toMatchObject({ ok: false, error: 'Window not authorized' });
    expect(state.service).not.toHaveBeenCalled();
  });

  it('rejects autostart when the window frame changes before native consent returns', async () => {
    state.showMessageBox.mockImplementationOnce(async () => {
      contents.mainFrame = {};
      return { response: 1 };
    });
    expect(await invoke({ action: 'autoStart', enabled: true })).toMatchObject({ ok: false, error: 'Window not authorized' });
    expect(state.autoStart).not.toHaveBeenCalled();
  });

  it('never acknowledges an async status response to a navigated or replaced frame', async () => {
    state.status.mockImplementationOnce(async () => {
      contents.mainFrame = {};
      return { autoStart: true };
    });
    expect(await invoke({ action: 'status' })).toMatchObject({ ok: false, error: 'Window not authorized' });
  });

  it('refuses a native confirmation when the main window is replaced while waiting', async () => {
    state.showMessageBox.mockImplementationOnce(async () => {
      currentWindow = { webContents: { send: vi.fn(), mainFrame: {} }, isDestroyed: () => false };
      return { response: 1 };
    });
    expect(await invoke({ action: 'service', op: 'start' })).toMatchObject({ ok: false, error: 'Window not authorized' });
    expect(state.service).not.toHaveBeenCalled();
  });

  it('never begins the next async action after the frame changes', async () => {
    state.autoStart.mockImplementationOnce(async () => {
      contents.mainFrame = {};
    });
    expect(await invoke({ action: 'autoStart', enabled: false })).toMatchObject({ ok: false, error: 'Window not authorized' });
    expect(state.status).not.toHaveBeenCalled();
  });
});
