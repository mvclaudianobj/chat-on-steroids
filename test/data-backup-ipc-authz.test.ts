import { beforeEach, expect, it, vi } from 'vitest';

type Invoke = (event: unknown, payload: unknown) => Promise<unknown>;
const handlers = new Map<string, Invoke>();
const gate = vi.hoisted(() => ({ blocked: false, preview: vi.fn(), schedule: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Invoke) => handlers.set(channel, handler) },
  app: { getLocale: () => 'en-US', getPath: () => '/tmp', relaunch: vi.fn(), quit: vi.fn() },
  dialog: { showMessageBox: vi.fn(), showOpenDialog: vi.fn() }
}));
vi.mock('../src/main/markspanel-auth.js', () => ({ markspanelAccessBlocked: () => gate.blocked }));
vi.mock('../src/main/data-backup-restore.js', () => ({
  RestoreError: class RestoreError extends Error {},
  previewRestore: (...args: unknown[]) => gate.preview(...args)
}));
vi.mock('../src/main/data-backup-pending.js', () => ({
  hashBackupArchive: async () => 'synthetic-hash',
  scheduleDataRestore: (...args: unknown[]) => gate.schedule(...args)
}));
vi.mock('../src/main/data-backup-service.js', () => ({
  DataBackupService: class {
    readonly userData = '/tmp/synthetic-profile';
    readonly appVersion = '2.1.51.10';
    folder = () => '/tmp/synthetic-backups';
    exclusive = async (work: () => Promise<unknown>) => work();
  }
}));

const { initDataBackup, registerDataBackupIpc } = await import('../src/main/data-backup-ipc.js');
const { dialog, app } = await import('electron');
const name = 'chatmarks-manual-20261110-120000-000.tar.gz';
const checked = { preview: {
  name, createdAt: '2026-11-10T12:00:00.000Z', appVersion: '2.1.51.10',
  currentVersion: '2.1.51.10', fileCount: 1, versionRelation: 'same', hasVault: false, vaultComplete: false
}, manifest: { files: [{ path: 'config.json', sha256: 'synthetic' }] } };

let target: { isDestroyed: () => boolean; webContents: { mainFrame: object } };
let current: typeof target;
let senderFrame: object;
const invoke = () => handlers.get('dataBackup:restore')!({ sender: target.webContents, get senderFrame() { return senderFrame; } }, { name }) as Promise<any>;
const nextTurn = async (predicate: () => boolean) => vi.waitFor(() => expect(predicate()).toBe(true));

beforeEach(() => {
  gate.blocked = false;
  gate.preview.mockReset().mockResolvedValue(checked);
  gate.schedule.mockReset().mockResolvedValue(undefined);
  vi.mocked(dialog.showMessageBox).mockReset().mockResolvedValue({ response: 0 } as never);
  vi.mocked(app.relaunch).mockClear();
  target = { isDestroyed: () => false, webContents: { mainFrame: {} } };
  current = target;
  senderFrame = target.webContents.mainFrame;
  initDataBackup({ userData: '/tmp/synthetic-profile', defaultParent: '/tmp', appVersion: '2.1.51.10' });
  registerDataBackupIpc(() => current as never);
});

it('refuses a foreign sender or subframe without a confirmation or scheduled restore', async () => {
  for (const event of [
    { sender: {}, senderFrame: target.webContents.mainFrame },
    { sender: target.webContents, senderFrame: {} }
  ]) expect(await handlers.get('dataBackup:restore')!(event, { name })).toMatchObject({ ok: false });
  expect(dialog.showMessageBox).not.toHaveBeenCalled();
  expect(gate.schedule).not.toHaveBeenCalled();
});

it.each(['MarksPanel revoked', 'window replaced', 'main frame replaced'])('rejects restore after dialog if %s', async change => {
  let answer!: (value: { response: number }) => void;
  vi.mocked(dialog.showMessageBox).mockImplementationOnce(() => new Promise(resolve => { answer = resolve as typeof answer; }));
  const pending = invoke();
  await nextTurn(() => Boolean(answer));
  if (change === 'MarksPanel revoked') gate.blocked = true;
  if (change === 'window replaced') current = { isDestroyed: () => false, webContents: { mainFrame: {} } };
  if (change === 'main frame replaced') target.webContents.mainFrame = {};
  answer({ response: 1 });
  expect(await pending).toMatchObject({ ok: false });
  expect(gate.preview).toHaveBeenCalledTimes(1);
  expect(gate.schedule).not.toHaveBeenCalled();
  expect(app.relaunch).not.toHaveBeenCalled();
});

it('rechecks authorization after the second asynchronous archive verification', async () => {
  let resolveSecond!: (value: typeof checked) => void;
  gate.preview.mockResolvedValueOnce(checked).mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve; }));
  vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1 } as never);
  const pending = invoke();
  await nextTurn(() => Boolean(resolveSecond));
  gate.blocked = true;
  resolveSecond(checked);
  expect(await pending).toMatchObject({ ok: false });
  expect(gate.schedule).not.toHaveBeenCalled();
  expect(app.relaunch).not.toHaveBeenCalled();
});

it('schedules exactly once when the authenticated main frame remains current', async () => {
  vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1 } as never);
  expect(await invoke()).toMatchObject({ ok: true, data: { restored: false } });
  expect(gate.preview).toHaveBeenCalledTimes(2);
  expect(gate.schedule).toHaveBeenCalledOnce();
  expect(app.relaunch).toHaveBeenCalledOnce();
});
