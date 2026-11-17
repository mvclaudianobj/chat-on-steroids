import { autoAnswerInAppDialog } from './helpers/inapp-confirm.js';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let dom: JSDOM;
const confirm = vi.fn((_message?: string) => true);
beforeEach(() => {
  vi.resetModules();
  confirm.mockReset(); confirm.mockReturnValue(true);
  dom = new JSDOM(readFileSync('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node });
  Object.assign(dom.window, { confirm }); autoAnswerInAppDialog(dom);
});
afterEach(() => dom.window.close());

const state = (unreadable: boolean) => ({ credentialsUnreadable: unreadable }) as any;

// A credentials file that can no longer be decrypted (keychain reset, profile moved to another
// computer) made every key save fail, with no way out in the app.
it('says the saved keys could not be read, and starts fresh only after the person confirms', async () => {
  const { paintCredentialsNotice: paint } = await import('../src/renderer/credentials-notice.js');
  const notice = document.getElementById('credentialsUnreadable')!;
  const button = document.getElementById('credentialsStartFresh') as HTMLButtonElement;
  const applied: unknown[] = [];
  const startFreshCredentials = vi.fn(async () => ({ ok: true as const, data: { state: state(false), setAside: true } }));
  const api = { startFreshCredentials, retryStoredCredentials: vi.fn(), recoverPreservedCredentials: vi.fn() };

  expect(notice.hidden).toBe(true);
  paint(state(false), api, next => applied.push(next));
  expect(notice.hidden).toBe(true);
  paint(state(true), api, next => applied.push(next));
  expect(notice.hidden).toBe(false);

  // Declined: nothing is asked of the app.
  confirm.mockReturnValueOnce(false);
  button.click();
  await Promise.resolve();
  expect(confirm).toHaveBeenCalledOnce();
  expect(startFreshCredentials).not.toHaveBeenCalled();

  // Accepting the first warning is not enough: a second independent
  // cancellation must still preserve every key.
  confirm.mockReturnValueOnce(true).mockReturnValueOnce(false);
  button.click();
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(3));
  expect(startFreshCredentials).not.toHaveBeenCalled();

  // Two explicit confirmations: no saved key is silently retired after a transient boot failure.
  button.click();
  await vi.waitFor(() => expect(applied).toHaveLength(1));
  expect(confirm).toHaveBeenCalledTimes(5);
  expect(String(confirm.mock.calls.at(-2)?.[0])).toMatch(/SMTP credential/i);
  expect(String(confirm.mock.calls.at(-1)?.[0])).toMatch(/preserved original/i);
  expect(startFreshCredentials).toHaveBeenCalledOnce();
  expect(applied[0]).toEqual(state(false));
});

it('leaves the notice up and re-enables the button when starting fresh fails', async () => {
  const { paintCredentialsNotice: paint } = await import('../src/renderer/credentials-notice.js');
  const button = document.getElementById('credentialsStartFresh') as HTMLButtonElement;
  const applied: unknown[] = [];
  const startFreshCredentials = vi.fn(async () => ({ ok: false as const, error: 'Secure OS credential storage is unavailable, so nothing was changed' }));
  paint(state(true), { startFreshCredentials, retryStoredCredentials: vi.fn(), recoverPreservedCredentials: vi.fn() }, next => applied.push(next));
  button.click();
  await vi.waitFor(() => expect(startFreshCredentials).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(applied).toEqual([]);
  expect(document.getElementById('credentialsUnreadable')!.hidden).toBe(false);
});

it('shows preserved candidates and recovers only after a fresh confirmation', async () => {
  const { paintCredentialsNotice: paint } = await import('../src/renderer/credentials-notice.js');
  const name = 'secrets.unreadable-20261110-120000-123.bin';
  const applied: unknown[] = [];
  const recoverPreservedCredentials = vi.fn(async () => ({ ok: true as const, data: state(false) }));
  const api = { startFreshCredentials: vi.fn(), retryStoredCredentials: vi.fn(), recoverPreservedCredentials };
  paint({ ...state(false), preservedSecretCandidates: [name] }, api, next => applied.push(next));
  const button = document.getElementById('credentialsRecoverButton') as HTMLButtonElement;
  expect(document.getElementById('credentialsRecover')!.hidden).toBe(false);
  expect((document.getElementById('credentialsRecoverChoice') as HTMLSelectElement).value).toBe(name);
  confirm.mockReturnValueOnce(false);
  button.click();
  await Promise.resolve();
  expect(recoverPreservedCredentials).not.toHaveBeenCalled();
  button.click();
  await vi.waitFor(() => expect(recoverPreservedCredentials).toHaveBeenCalledWith(name));
  expect(applied).toHaveLength(1);
});

it('shows six preserved backups as short timestamps, with full filenames only in tooltips and a single-row banner', async () => {
  const { paintCredentialsNotice: paint } = await import('../src/renderer/credentials-notice.js');
  const names = Array.from({ length: 6 }, (_, i) =>
    `secrets.unreadable-20261114-${String(141600 + i * 100).padStart(6, '0')}-${String(i).padStart(3, '0')}.bin`);
  const api = { startFreshCredentials: vi.fn(), retryStoredCredentials: vi.fn(), recoverPreservedCredentials: vi.fn() };
  paint({ ...state(false), preservedSecretCandidates: names }, api, vi.fn());
  const banner = document.getElementById('credentialsRecover')!;
  const details = document.getElementById('credentialsRecoverDetails')!;
  const button = document.getElementById('credentialsRecoverDetailsButton') as HTMLButtonElement;
  const choice = document.getElementById('credentialsRecoverChoice') as HTMLSelectElement;
  expect(banner.hidden).toBe(false);
  expect(banner.textContent).toContain('Preserved credential backups are available');
  expect(banner.textContent).not.toContain('Recovery requires the same operating-system key');
  expect([...banner.querySelectorAll('button')].map(row => row.textContent)).toEqual(['Recover…', 'Details', 'Dismiss']);
  expect(details.hidden).toBe(true);
  expect(choice.options).toHaveLength(6);
  expect([...choice.options].map(option => option.textContent)).toEqual([
    '14/11 14:16', '14/11 14:17', '14/11 14:18', '14/11 14:19', '14/11 14:20', '14/11 14:21'
  ]);
  expect([...choice.options].map(option => option.title)).toEqual(names);
  expect(choice.title).toBe(names[5]);
  const css = readFileSync('src/renderer/styles.css', 'utf8');
  expect(css).toMatch(/\.notice\.credentials-recovery-notice\s*\{[^}]*flex-wrap:\s*nowrap/);
  expect(css).toMatch(/#credentialsRecoverSummary\s*\{[^}]*text-overflow:\s*ellipsis/);
  expect(css).toMatch(/\.credentials-recovery-details select\s*\{[^}]*min-width:\s*0/);
  button.click();
  expect(details.hidden).toBe(false);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  choice.value = names[4]!;
  choice.dispatchEvent(new dom.window.Event('change'));
  expect(choice.title).toBe(names[4]);
  const sameMinute = [
    'secrets.unreadable-20261114-141600-111.bin',
    'secrets.unreadable-20261114-141600-222.bin'
  ];
  paint({ ...state(false), preservedSecretCandidates: sameMinute }, api, vi.fn());
  expect([...choice.options].map(option => option.textContent)).toEqual(['14/11 14:16:00.111', '14/11 14:16:00.222']);
  expect([...choice.options].map(option => option.title)).toEqual(sameMinute);
});

it('persists dismissal across a simulated restart, notices only new backups, and never deletes any backup', async () => {
  const { paintCredentialsNotice: paint } = await import('../src/renderer/credentials-notice.js');
  const names = Array.from({ length: 6 }, (_, i) =>
    `secrets.unreadable-20261114-1416${String(i).padStart(2, '0')}-000.bin`);
  const api = { startFreshCredentials: vi.fn(), retryStoredCredentials: vi.fn(), recoverPreservedCredentials: vi.fn() };
  const noticeState = { ...state(false), preservedSecretCandidates: names };
  paint(noticeState, api, vi.fn());
  (document.getElementById('credentialsRecoverDismiss') as HTMLButtonElement).click();
  expect(document.getElementById('credentialsRecover')!.hidden).toBe(true);
  const dismissed = window.localStorage.getItem('cos.credentials.preserved-notice-dismissed.v1')!;
  expect(dismissed).toBeTruthy();
  // A new document and a new module load, with the same persisted app storage.
  dom.window.close();
  vi.resetModules();
  dom = new JSDOM(readFileSync('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node });
  dom.window.localStorage.setItem('cos.credentials.preserved-notice-dismissed.v1', dismissed);
  const afterRestart = await import('../src/renderer/credentials-notice.js');
  afterRestart.paintCredentialsNotice(noticeState, api, vi.fn());
  expect(document.getElementById('credentialsRecover')!.hidden).toBe(true);
  const newer = 'secrets.unreadable-20261115-081200-123.bin';
  afterRestart.paintCredentialsNotice({ ...noticeState, preservedSecretCandidates: [...names, newer] }, api, vi.fn());
  expect(document.getElementById('credentialsRecover')!.hidden).toBe(false);
  const choice = document.getElementById('credentialsRecoverChoice') as HTMLSelectElement;
  expect(choice.options).toHaveLength(1);
  expect(choice.value).toBe(newer);
  expect(api.startFreshCredentials).not.toHaveBeenCalled();
  expect(api.recoverPreservedCredentials).not.toHaveBeenCalled();
});

it('recovers only the selected backup, keeps the other two visible across restart, and picks the newest pending', async () => {
  const { paintCredentialsNotice: paint } = await import('../src/renderer/credentials-notice.js');
  const names = Array.from({ length: 3 }, (_, i) =>
    `secrets.unreadable-20261114-1416${String(i).padStart(2, '0')}-123.bin`);
  const snapshot = { ...state(false), preservedSecretCandidates: names };
  const apply = vi.fn((next: any) => paint(next, api, apply));
  const api = { startFreshCredentials: vi.fn(), retryStoredCredentials: vi.fn(),
    recoverPreservedCredentials: vi.fn(async () => ({ ok: true as const, data: snapshot })) };
  paint(snapshot, api, apply);
  expect(document.getElementById('credentialsRecover')!.hidden).toBe(false);
  const choice = document.getElementById('credentialsRecoverChoice') as HTMLSelectElement;
  expect(choice.value).toBe(names[2]);
  // Select an older backup explicitly. The dialog must reveal its date.
  choice.value = names[0]!;
  choice.dispatchEvent(new dom.window.Event('change'));
  (document.getElementById('credentialsRecoverButton') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(api.recoverPreservedCredentials).toHaveBeenCalledWith(names[0]));
  await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());
  expect(confirm.mock.calls.at(-1)?.[0]).toContain('14/11 14:16:00.123');
  expect(document.getElementById('credentialsRecover')!.hidden).toBe(false);
  // The encrypted originals are deliberately still present in the state.
  expect(snapshot.preservedSecretCandidates).toEqual(names);
  const saved = window.localStorage.getItem('cos.credentials.preserved-notice-dismissed.v1');
  expect(JSON.parse(saved!)).toEqual([names[0]]);
  expect([...choice.options].map(option => option.value)).toEqual(names.slice(1));
  expect(choice.value).toBe(names[2]);
  dom.window.close();
  vi.resetModules();
  dom = new JSDOM(readFileSync('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node });
  dom.window.localStorage.setItem('cos.credentials.preserved-notice-dismissed.v1', saved!);
  const { paintCredentialsNotice: afterRestart } = await import('../src/renderer/credentials-notice.js');
  afterRestart(snapshot, api, vi.fn());
  expect(document.getElementById('credentialsRecover')!.hidden).toBe(false);
  const restoredChoice = document.getElementById('credentialsRecoverChoice') as HTMLSelectElement;
  expect([...restoredChoice.options].map(option => option.value)).toEqual(names.slice(1));
  expect(restoredChoice.value).toBe(names[2]);
  // Dispensar is the only action that hides all existing pending backups.
  (document.getElementById('credentialsRecoverDismiss') as HTMLButtonElement).click();
  expect(document.getElementById('credentialsRecover')!.hidden).toBe(true);
  expect(JSON.parse(dom.window.localStorage.getItem('cos.credentials.preserved-notice-dismissed.v1')!)).toEqual(names);
  const newBackup = 'secrets.unreadable-20261115-093000-777.bin';
  afterRestart({ ...snapshot, preservedSecretCandidates: [...names, newBackup] }, api, vi.fn());
  expect(document.getElementById('credentialsRecover')!.hidden).toBe(false);
  expect([...restoredChoice.options].map(option => option.value)).toEqual([newBackup]);
  expect(restoredChoice.value).toBe(newBackup);
  expect(api.startFreshCredentials).not.toHaveBeenCalled();
});

it('shows Try again first during boot keyring delay and updates after a successful retry', async () => {
  const { paintCredentialsNotice: paint } = await import('../src/renderer/credentials-notice.js');
  const retry = document.getElementById('credentialsRetry') as HTMLButtonElement;
  const fresh = document.getElementById('credentialsStartFresh') as HTMLButtonElement;
  const applied: unknown[] = [];
  const recovered = state(false);
  const retryStoredCredentials = vi.fn(async () => ({ ok: true as const, data: recovered }));
  const startFreshCredentials = vi.fn();
  paint({ ...state(false), credentialsKeyringPending: true }, {
    retryStoredCredentials, startFreshCredentials, recoverPreservedCredentials: vi.fn()
  }, next => applied.push(next));
  expect(document.getElementById('credentialsUnreadable')!.hidden).toBe(false);
  expect(document.getElementById('credentialsNoticeText')!.textContent).toMatch(/intact/i);
  expect(retry.compareDocumentPosition(fresh) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  retry.click();
  await vi.waitFor(() => expect(retryStoredCredentials).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(applied).toEqual([recovered]));
  expect(startFreshCredentials).not.toHaveBeenCalled();
});
