import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() } }));
vi.mock('../src/main/main-texts.js', () => ({ mainText: (value: string) => value }));
vi.mock('../src/main/secrets.js', () => ({
  preparePreservedSecretsRecovery: vi.fn(),
  commitPreservedSecretsRecovery: vi.fn(),
  discardPreservedSecretsRecovery: vi.fn()
}));

import { dialog } from 'electron';
import {
  commitPreservedSecretsRecovery,
  discardPreservedSecretsRecovery,
  preparePreservedSecretsRecovery
} from '../src/main/secrets.js';
import { recoverPreservedCredentialsWithConsent, recoveryFailureMessage } from '../src/main/credential-recovery.js';

const basePreview = {
  id: 'plan-1', backupCount: 2, recoveredBackupCount: 2, unavailableBackupCount: 0,
  keyNames: ['marks:vaultKey', 'openaiApiKey'], conflictingKeys: [],
  duplicateBackupKeys: [], keyringLabels: ['login_1', 'login_2']
};

describe('preserved credential native consent', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(preparePreservedSecretsRecovery).mockResolvedValue(basePreview);
    vi.mocked(commitPreservedSecretsRecovery).mockResolvedValue({
      importedKeys: ['marks:vaultKey', 'openaiApiKey'], skippedExistingKeys: [],
      recoveredBackupCount: 2, keyringLabels: ['login_1', 'login_2']
    });
  });

  it.each([
    ['win32', 'Windows', 'macOS', 'Secret Service'],
    ['darwin', 'macOS', 'Windows', 'Secret Service'],
    ['linux', 'Linux', 'Windows', 'macOS']
  ] as const)('explains failed recovery on %s without blaming another platform', (platform, wanted, otherA, otherB) => {
    const message = recoveryFailureMessage(platform);
    expect(message).toContain(wanted);
    expect(message).not.toContain(otherA);
    expect(message).not.toContain(otherB);
    expect(message).toContain('originals remain unchanged');
  });

  it('does not show an empty Linux keyring list for a native safeStorage recovery', async () => {
    vi.mocked(preparePreservedSecretsRecovery).mockResolvedValue({
      ...basePreview, keyringLabels: []
    });
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false } as never);
    await recoverPreservedCredentialsWithConsent();
    const options = vi.mocked(dialog.showMessageBox).mock.calls[0]?.[0] as { detail: string };
    expect(options.detail).toContain('Entries found: marks:vaultKey, openaiApiKey.');
    expect(options.detail).toContain('current secure storage');
    expect(options.detail).not.toContain('Keyrings used');
  });

  it('identifies the unlocked keyrings only when Linux fallback keyrings were actually used', async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false } as never);
    await recoverPreservedCredentialsWithConsent();
    const options = vi.mocked(dialog.showMessageBox).mock.calls[0]?.[0] as { detail: string };
    expect(options.detail).toContain('Keyrings used: login_1, login_2.');
  });

  it('requires a native click before importing and re-encrypting all available backups', async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false } as never);
    const result = await recoverPreservedCredentialsWithConsent({ names: ['backup-a', 'backup-b'] as never });
    expect(preparePreservedSecretsRecovery).toHaveBeenCalledWith(['backup-a', 'backup-b']);
    expect(commitPreservedSecretsRecovery).toHaveBeenCalledWith('plan-1', [], expect.any(Function));
    expect(result.importedKeys).toEqual(['marks:vaultKey', 'openaiApiKey']);
    expect(discardPreservedSecretsRecovery).not.toHaveBeenCalled();
  });

  it('does not overwrite existing credentials unless the native Replace choice is selected', async () => {
    vi.mocked(preparePreservedSecretsRecovery).mockResolvedValue({
      ...basePreview, conflictingKeys: ['openaiApiKey']
    });
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false } as never);
    await recoverPreservedCredentialsWithConsent();
    expect(commitPreservedSecretsRecovery).toHaveBeenCalledWith('plan-1', [], expect.any(Function));

    vi.mocked(commitPreservedSecretsRecovery).mockClear();
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 2, checkboxChecked: false } as never);
    await recoverPreservedCredentialsWithConsent();
    expect(commitPreservedSecretsRecovery).toHaveBeenCalledWith('plan-1', ['openaiApiKey'], expect.any(Function));
  });

  it('discards the in-memory recovery plan when the person cancels or the owner is revoked', async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false } as never);
    await expect(recoverPreservedCredentialsWithConsent()).rejects.toThrow('Credential recovery cancelled');
    expect(discardPreservedSecretsRecovery).toHaveBeenCalledWith('plan-1');

    vi.mocked(discardPreservedSecretsRecovery).mockClear();
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false } as never);
    await expect(recoverPreservedCredentialsWithConsent({ isCurrent: () => false })).rejects.toThrow('Credential recovery cancelled');
    expect(discardPreservedSecretsRecovery).toHaveBeenCalledWith('plan-1');
  });

  it('throws from the secret-store commit fence when access is revoked after the native click', async () => {
    let authorized = true;
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false } as never);
    vi.mocked(commitPreservedSecretsRecovery).mockImplementation(async (_id, _keys, assertCurrent) => {
      authorized = false;
      expect(() => assertCurrent?.()).toThrow('Credential recovery cancelled');
      throw new Error('Credential recovery cancelled');
    });
    await expect(recoverPreservedCredentialsWithConsent({ isCurrent: () => authorized }))
      .rejects.toThrow('Credential recovery cancelled');
    expect(discardPreservedSecretsRecovery).toHaveBeenCalledWith('plan-1');
  });
});
