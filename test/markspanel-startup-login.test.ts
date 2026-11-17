import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() } }));
vi.mock('../src/main/logger.js', () => ({ logWarn: vi.fn() }));
vi.mock('../src/main/credential-recovery.js', () => ({ recoverPreservedCredentialsWithConsent: vi.fn(async () => ({ importedKeys: [], skippedExistingKeys: [], recoveredBackupCount: 1, keyringLabels: ['login_1'] })) }));
vi.mock('../src/main/markspanel-auth.js', () => ({
  requireMarkspanelLogin: vi.fn(),
  markspanelLoginStorageFailure: vi.fn(() => true)
}));
vi.mock('../src/main/secrets.js', () => ({
  preservedSecretCandidates: vi.fn(async () => []),
  pendingPreservedSecretCandidates: vi.fn(async () => []),
  preservedSecretMetadata: vi.fn(async (names: string[]) => names.map(name => ({ name, modifiedAt: 1794889161000, size: 1234 }))),
  preserveRecoveryDismissal: vi.fn(async () => undefined),
  retryStoredSecrets: vi.fn(async () => true),
  setAsideUnreadableSecrets: vi.fn(async () => 'secrets.unreadable-20261115-011449-000.bin'),
  storedSecretsKeyringPending: vi.fn(() => false),
  storedSecretsUnreadable: vi.fn(() => true)
}));

import { dialog } from 'electron';
import {
  markspanelLoginStorageFailure,
  requireMarkspanelLogin
} from '../src/main/markspanel-auth.js';
import {
  preservedSecretCandidates,
  pendingPreservedSecretCandidates,
  preservedSecretMetadata,
  preserveRecoveryDismissal,
  retryStoredSecrets,
  setAsideUnreadableSecrets,
  storedSecretsKeyringPending,
  storedSecretsUnreadable
} from '../src/main/secrets.js';
import { requireMarkspanelLoginWithRecovery } from '../src/main/markspanel-startup-login.js';
import { recoverPreservedCredentialsWithConsent } from '../src/main/credential-recovery.js';

const options = { loginPage: '/app/login.html', preload: '/app/login.js' };
const dialogReply = (response: number) => ({ response, checkboxChecked: false });

describe('MarksPanel startup login recovery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(markspanelLoginStorageFailure).mockReturnValue(true);
    vi.mocked(storedSecretsKeyringPending).mockReturnValue(false);
    vi.mocked(storedSecretsUnreadable).mockReturnValue(true);
    vi.mocked(pendingPreservedSecretCandidates).mockResolvedValue([]);
    vi.mocked(preservedSecretMetadata).mockImplementation(async names => names.map(name => ({ name, modifiedAt: 1794889161000, size: 1234 })));
    vi.mocked(recoverPreservedCredentialsWithConsent).mockResolvedValue({ importedKeys: [], skippedExistingKeys: [], recoveredBackupCount: 1, keyringLabels: ['login_1'] });
    vi.mocked(preservedSecretCandidates).mockResolvedValue([]);
    vi.mocked(retryStoredSecrets).mockResolvedValue(true);
    vi.mocked(setAsideUnreadableSecrets).mockResolvedValue('secrets.unreadable-20261115-011449-000.bin');
  });
  afterEach(() => { vi.useRealTimers(); });

  it('explains the keyring failure and stays closed when the person chooses Exit', async () => {
    vi.mocked(requireMarkspanelLogin).mockResolvedValueOnce(false);
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce(dialogReply(3) as never);

    expect(await requireMarkspanelLoginWithRecovery(options)).toBe(false);
    expect(dialog.showMessageBox).toHaveBeenCalledOnce();
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      buttons: expect.arrayContaining(['Wait for keyring and retry', 'Recover saved keys…', 'Start fresh and keep backup'])
    }));
  });

  it('waits, retries the keyring and only admits after login succeeds', async () => {
    vi.useFakeTimers();
    vi.mocked(requireMarkspanelLogin).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce(dialogReply(0) as never);

    const pending = requireMarkspanelLoginWithRecovery(options);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toBe(true);
    expect(retryStoredSecrets).toHaveBeenCalledOnce();
    expect(requireMarkspanelLogin).toHaveBeenCalledTimes(2);
  });

  it('offers multi-keyring recovery after a fresh login has saved the new session', async () => {
    const backup = 'secrets.unreadable-20261115-011449-000.bin';
    vi.mocked(requireMarkspanelLogin).mockResolvedValueOnce(true);
    vi.mocked(pendingPreservedSecretCandidates).mockResolvedValue([backup]);

    expect(await requireMarkspanelLoginWithRecovery(options)).toBe(true);
    expect(recoverPreservedCredentialsWithConsent).toHaveBeenCalledWith({ names: [backup], isCurrent: expect.any(Function) });
  });

  it('offers a persistent no-more-prompts choice after failed recovery and shows date and size for every retained backup', async () => {
    const backups = Array.from({ length: 7 }, (_, index) =>
      `secrets.unreadable-20261115-011449-${String(index).padStart(3, '0')}.bin`);
    vi.mocked(requireMarkspanelLogin).mockResolvedValueOnce(true);
    vi.mocked(pendingPreservedSecretCandidates).mockResolvedValue(backups);
    vi.mocked(recoverPreservedCredentialsWithConsent).mockRejectedValueOnce(new Error('backup unreadable'));
    vi.mocked(preservedSecretMetadata).mockResolvedValue(backups.map(name => ({ name, modifiedAt: 1794889161000, size: 1234 })));
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce(dialogReply(1) as never);

    expect(await requireMarkspanelLoginWithRecovery(options)).toBe(true);
    expect(dialog.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      buttons: ['Close', "Don't ask again about this backup"],
      detail: expect.stringContaining(backups[0]!)
    }));
    const detail = vi.mocked(dialog.showMessageBox).mock.calls[0]![0] as { detail: string };
    for (const name of backups) expect(detail.detail).toContain(name);
    expect(detail.detail.match(/Modified:/g)).toHaveLength(7);
    expect(detail.detail.match(/Size:/g)).toHaveLength(7);
    expect(preserveRecoveryDismissal).toHaveBeenCalledWith(backups);
    expect(preservedSecretMetadata).toHaveBeenCalledWith(backups);
  });

  it('requires native confirmation before setting the unreadable store aside', async () => {
    vi.mocked(pendingPreservedSecretCandidates).mockResolvedValue(['secrets.unreadable-20261115-011449-000.bin']);
    vi.mocked(setAsideUnreadableSecrets).mockResolvedValue(null);
    vi.mocked(requireMarkspanelLogin).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.mocked(dialog.showMessageBox)
      .mockResolvedValueOnce(dialogReply(2) as never)
      .mockResolvedValueOnce(dialogReply(1) as never);

    expect(await requireMarkspanelLoginWithRecovery(options)).toBe(true);
    expect(setAsideUnreadableSecrets).toHaveBeenCalledOnce();
    expect(retryStoredSecrets).toHaveBeenCalledOnce();
    expect(recoverPreservedCredentialsWithConsent).not.toHaveBeenCalled();
  });

  it('delegates recovery of all preserved backups to the native-consent multi-keyring flow', async () => {
    const backup = 'secrets.unreadable-20261115-011449-000.bin';
    vi.mocked(preservedSecretCandidates).mockResolvedValue([backup]);
    vi.mocked(requireMarkspanelLogin).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    vi.mocked(dialog.showMessageBox)
      .mockResolvedValueOnce(dialogReply(1) as never)
      .mockResolvedValueOnce(dialogReply(1) as never);

    expect(await requireMarkspanelLoginWithRecovery(options)).toBe(true);
    expect(recoverPreservedCredentialsWithConsent).toHaveBeenCalledWith({ names: [backup], isCurrent: expect.any(Function) });
    expect(retryStoredSecrets).toHaveBeenCalledOnce();
  });

  it('does not offer a recovery loop for an ordinary cancelled login', async () => {
    vi.mocked(requireMarkspanelLogin).mockResolvedValueOnce(false);
    vi.mocked(markspanelLoginStorageFailure).mockReturnValue(false);
    vi.mocked(storedSecretsUnreadable).mockReturnValue(false);

    expect(await requireMarkspanelLoginWithRecovery(options)).toBe(false);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });
});
