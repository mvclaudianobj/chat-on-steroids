import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  blocked: false,
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>()
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn((channel: string, handler: (event: unknown, payload: unknown) => Promise<unknown>) => {
    mocks.handlers.set(channel, handler);
  }) }
}));
vi.mock('../src/main/markspanel-auth.js', () => ({ markspanelAccessBlocked: () => mocks.blocked }));

import { drainMarkspanelProtectedIpc, registerMarkspanelProtectedIpc, requireMarkspanelAccess } from '../src/main/markspanel-ipc-guard.js';

describe('MarksPanel IPC admission for module-specific channels', () => {
  beforeEach(() => { mocks.blocked = false; mocks.handlers.clear(); });

  it.each(['marksNotify:request', 'marksCompany:request', 'marksCli:request', 'cliChat:request',
    'marksApiChat:request', 'marksBrain:request', 'vault:reveal', 'remoteHosts:trust',
    'workspaceTerminal:request'])('denies %s without calling its protected implementation', async channel => {
    const effect = vi.fn(async () => ({ ok: true }));
    registerMarkspanelProtectedIpc(channel, effect);
    mocks.blocked = true;
    const response = await mocks.handlers.get(channel)!({}, { action: 'synthetic' });
    expect(response).toMatchObject({ ok: false, error: expect.stringMatching(/MarksPanel.*blocked/) });
    expect(effect).not.toHaveBeenCalled();
  });

  it('rechecks a request queued just before the synchronous access fence', async () => {
    const effect = vi.fn(async () => ({ ok: true }));
    registerMarkspanelProtectedIpc('marksNotify:request', effect);
    const pending = mocks.handlers.get('marksNotify:request')!({}, { action: 'wa-start' });
    mocks.blocked = true;
    expect(await pending).toMatchObject({ ok: false });
    expect(effect).not.toHaveBeenCalled();
    await drainMarkspanelProtectedIpc();
  });

  it('drains an already admitted, in-flight operation before recovery can proceed', async () => {
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    let reached!: () => void;
    const entered = new Promise<void>(resolve => { reached = resolve; });
    const effect = vi.fn();
    registerMarkspanelProtectedIpc('marksCli:request', async () => {
      reached();
      await gate;
      requireMarkspanelAccess();
      effect();
      return { ok: true };
    });
    const operation = mocks.handlers.get('marksCli:request')!({}, { action: 'write' });
    await entered;
    mocks.blocked = true;
    let drained = false;
    const draining = drainMarkspanelProtectedIpc().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    unblock();
    await expect(operation).rejects.toThrow(/MarksPanel.*blocked/);
    await draining;
    expect(drained).toBe(true);
    expect(effect).not.toHaveBeenCalled();
  });

  it('releases completed and rejected requests without leaking a pending drain', async () => {
    registerMarkspanelProtectedIpc('vault:export', async () => { throw Error('synthetic export failure'); });
    await expect(mocks.handlers.get('vault:export')!({}, {})).rejects.toThrow('synthetic');
    await expect(drainMarkspanelProtectedIpc()).resolves.toBeUndefined();
  });

  it('never reports ok:true if session proof disappeared while an admitted handler was awaiting', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    registerMarkspanelProtectedIpc('company:late', async () => {
      entered();
      await gate;
      return { ok: true, data: 'synthetic completion' };
    });
    const operation = mocks.handlers.get('company:late')!({}, {});
    await reached;
    mocks.blocked = true;
    release();
    await expect(operation).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/MarksPanel.*blocked/) });
    await drainMarkspanelProtectedIpc();
  });
});
