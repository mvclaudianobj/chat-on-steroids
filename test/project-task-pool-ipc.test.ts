import { beforeEach, describe, expect, it, vi } from 'vitest';

const testState = vi.hoisted(() => ({
  handler: null as null | ((event: any, payload: unknown) => Promise<any>),
  resolveStatus: null as null | (() => void),
  resolveConfigure: null as null | (() => void),
  resolveDisable: null as null | (() => void),
  mutationCount: 0,
  statusCount: 0,
  authenticated: true
}));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({
  registerMarkspanelProtectedIpc: (_: string, handler: any) => { testState.handler = handler; },
  requireMarkspanelAccess: () => { if (!testState.authenticated) throw Error('Authentication revoked'); }
}));
vi.mock('../src/main/project-task-pool-loop.js', () => ({
  getProjectTaskPoolState: async () => {
    testState.statusCount++;
    await new Promise<void>(resolve => { testState.resolveStatus = resolve; });
    return { enabled: false };
  },
  configureProjectTaskPool: async (_id: string, _interval: number, _now: number, assertAuthorized: () => void) => {
    await new Promise<void>(resolve => { testState.resolveConfigure = resolve; });
    assertAuthorized();
    testState.mutationCount++;
    return { enabled: true };
  },
  disableProjectTaskPool: async (_id: string, _now: number, assertAuthorized: () => void) => {
    await new Promise<void>(resolve => { testState.resolveDisable = resolve; });
    assertAuthorized();
    testState.mutationCount++;
    return { enabled: false };
  }
}));
import { registerProjectTaskPoolIpc } from '../src/main/project-task-pool-ipc.js';
const projectId = '436fdcf5-452f-4992-b5dd-9ff23b2a9871';
const settle = async (test: () => boolean) => {
  for (let i = 0; i < 20 && !test(); i++) await Promise.resolve();
  expect(test()).toBe(true);
};

describe('project task pool protected IPC', () => {
  let browser: any;
  let getWindow: () => any;
  let frame: object;
  let sender: any;
  let event: any;
  beforeEach(() => {
    Object.assign(testState, { handler: null, resolveStatus: null, resolveConfigure: null,
      resolveDisable: null, mutationCount: 0, statusCount: 0, authenticated: true });
    frame = {};
    sender = { mainFrame: frame };
    browser = { webContents: sender, isDestroyed: () => false };
    getWindow = () => browser;
    event = { sender, senderFrame: frame };
    registerProjectTaskPoolIpc(() => getWindow());
  });
  it.each(['set', 'disable'] as const)('rejects a changed senderFrame during %s preflight without mutation', async operation => {
    const pending = testState.handler!(event, { action: 'set', projectId,
      enabled: operation === 'set', intervalMinutes: 5 });
    await settle(() => !!(operation === 'set' ? testState.resolveConfigure : testState.resolveDisable));
    sender.mainFrame = {};
    (operation === 'set' ? testState.resolveConfigure : testState.resolveDisable)!();
    expect(await pending).toMatchObject({ ok: false, error: 'Window not authorized' });
    expect(testState.mutationCount).toBe(0);
  });
  it('rejects a replaced main window before a queued mutation', async () => {
    const pending = testState.handler!(event, { action: 'set', projectId, enabled: true, intervalMinutes: 10 });
    await settle(() => !!testState.resolveConfigure);
    browser = { webContents: sender, isDestroyed: () => false };
    testState.resolveConfigure!();
    expect(await pending).toMatchObject({ ok: false, error: 'Window not authorized' });
    expect(testState.mutationCount).toBe(0);
  });
  it('rejects revoked MarksPanel after await', async () => {
    const pending = testState.handler!(event, { action: 'set', projectId, enabled: true, intervalMinutes: 5 });
    await settle(() => !!testState.resolveConfigure);
    testState.authenticated = false;
    testState.resolveConfigure!();
    expect(await pending).toMatchObject({ ok: false, error: 'Authentication revoked' });
    expect(testState.mutationCount).toBe(0);
  });
  it('does not publish status to an obsolete frame', async () => {
    const pending = testState.handler!(event, { action: 'status', projectId });
    await settle(() => !!testState.resolveStatus);
    sender.mainFrame = {};
    testState.resolveStatus!();
    expect(await pending).toMatchObject({ ok: false, error: 'Window not authorized' });
  });
  it('allows the unchanged verified frame to configure once', async () => {
    const pending = testState.handler!(event, { action: 'set', projectId, enabled: true, intervalMinutes: 10 });
    await settle(() => !!testState.resolveConfigure);
    testState.resolveConfigure!();
    expect(await pending).toMatchObject({ ok: true, data: { enabled: true } });
    expect(testState.mutationCount).toBe(1);
  });
});
