/**
 * OS-backed secret store semantics that matter for release safety.
 */

import { promises as fs } from 'node:fs';
import { createCipheriv, pbkdf2Sync } from 'node:crypto';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
    decryptStringAsync: vi.fn(async (buffer: Buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }))
  }
}));
vi.mock('../src/main/linux-secret-service.js', () => ({ readUnlockedSafeStorageItems: vi.fn(async () => []) }));

const {
  deleteAllSecrets,
  getSecret,
  initSecretsPath,
  keychainReadPending,
  resetSecretsCacheForTests,
  secureStorageCiphertextIsProtected,
  secureStorageStatus,
  readSecretsFor,
  preservedSecretCandidates,
  preservedSecretMetadata,
  preserveRecoveryDismissal,
  pendingPreservedSecretCandidates,
  preparePreservedSecretsRecovery,
  commitPreservedSecretsRecovery,
  setAsideUnreadableSecrets,
  setSecret,
  setSecretWithFence,
  clearSlotSecretsWithFence,
  setSecrets,
  storedSecretsUnreadable,
  storedSecretsKeyringPending,
  onStoredSecretsRestored,
  retryStoredSecrets
} = await import('../src/main/secrets.js');
const { slotSetupApiKeyRef, slotPluginSecretRef, slotTunnelSecretRef } =
  await import('../src/main/slot-vault-identity.js');
const { safeStorage } = await import('electron');
const { readUnlockedSafeStorageItems } = await import('../src/main/linux-secret-service.js');
const { formatLogAsJson, getLog, logInfo } = await import('../src/main/logger.js');
const { makeTempDir, removeTempDir } = await import('./helpers.js');

let dir: string;

function encryptV11Store(values: Record<string, string>, secret: string): Buffer {
  const password = Buffer.from(secret, 'utf8');
  const key = pbkdf2Sync(password, Buffer.from('saltysalt', 'ascii'), 1, 16, 'sha1');
  try {
    const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
    return Buffer.concat([Buffer.from('v11', 'ascii'), cipher.update(JSON.stringify(values)), cipher.final()]);
  } finally { password.fill(0); key.fill(0); }
}

beforeEach(async () => {
  vi.clearAllMocks();
  dir = await makeTempDir('clf-secrets-');
  initSecretsPath(dir);
  resetSecretsCacheForTests();
  vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(true);
  vi.mocked(safeStorage.getSelectedStorageBackend).mockReturnValue('gnome_libsecret');
  vi.mocked(safeStorage.encryptStringAsync).mockImplementation(async (value) => Buffer.from(value, 'utf8'));
  vi.mocked(safeStorage.decryptStringAsync).mockImplementation(async (buffer) => ({
    result: buffer.toString('utf8'),
    shouldReEncrypt: false
  }));
  vi.mocked(readUnlockedSafeStorageItems).mockResolvedValue([]);
});

afterEach(async () => {
  await removeTempDir(dir);
});

describe('secret store', () => {
  it('F3: isolates Slot 2/3 API, plugin and tunnel secrets while preserving legacy Slot 1 and SMTP',async()=>{
    const slot2='slot-two-profile', slot3='slot-three-profile';
    const key2=slotSetupApiKeyRef(2,slot2), key3=slotSetupApiKeyRef(3,slot3);
    const plugin2=slotPluginSecretRef(2,slot2,'calendar','token');
    const tunnel2=slotTunnelSecretRef(2,slot2,'core');
    await setSecret('openaiApiKey','legacy-slot-1-api');
    await setSecret('setup:slot-one-secondary','existing-slot-one-profile-api');
    await setSecret('plugin:calendar:token','legacy-slot-one-plugin');
    await setSecret('smtp:password' as never,'legacy-smtp-stays');
    await setSecretWithFence(key2,' slot-two-api\n',()=>{});
    await setSecretWithFence(key3,'slot-three-api',()=>{});
    await setSecretWithFence(plugin2,'slot-two-plugin',()=>{});
    await setSecretWithFence(tunnel2,'slot-two-tunnel-token',()=>{});
    expect(await getSecret(key2)).toBe('slot-two-api');
    expect(await getSecret(key3)).toBe('slot-three-api');
    expect(await getSecret(plugin2)).toBe('slot-two-plugin');
    expect(await getSecret(tunnel2)).toBe('slot-two-tunnel-token');
    expect(await getSecret('openaiApiKey')).toBe('legacy-slot-1-api');
    expect(await getSecret('plugin:calendar:token')).toBe('legacy-slot-one-plugin');
    resetSecretsCacheForTests();
    expect(await getSecret(key2)).toBe('slot-two-api');
    expect(await getSecret(key3)).toBe('slot-three-api');
    await clearSlotSecretsWithFence(2,()=>{});
    resetSecretsCacheForTests();
    expect(await getSecret(key2)).toBeNull();
    expect(await getSecret(plugin2)).toBeNull();
    expect(await getSecret(tunnel2)).toBeNull();
    expect(await getSecret(key3)).toBe('slot-three-api');
    expect(await getSecret('openaiApiKey')).toBe('legacy-slot-1-api');
    expect(await getSecret('setup:slot-one-secondary')).toBe('existing-slot-one-profile-api');
    expect(await getSecret('plugin:calendar:token')).toBe('legacy-slot-one-plugin');
    expect(await getSecret('smtp:password' as never)).toBe('legacy-smtp-stays');
  });
  it('F3: a revoked reset fence leaves all encrypted credentials unchanged after a temporary write',async()=>{
    const slot2=slotSetupApiKeyRef(2,'secondary-owner');
    await setSecretWithFence(slot2,'existing-value',()=>{});
    const before=await fs.readFile(path.join(dir,'secrets.bin'));
    let probes=0;
    await expect(clearSlotSecretsWithFence(2,()=>{
      if(++probes===4) throw new Error('Slot retired while clearing');
    })).rejects.toThrow('Slot retired while clearing');
    expect(await fs.readFile(path.join(dir,'secrets.bin'))).toEqual(before);
    expect(await getSecret(slot2)).toBe('existing-value');
  });
  it('refuses a revoked fenced Setup write after the temp file is written but before publication', async () => {
    await setSecret('bridgeToken', 'synthetic-existing-token');
    const file = path.join(dir, 'secrets.bin');
    const before = await fs.readFile(file);
    let checks = 0;
    await expect(setSecretWithFence('setup:synthetic-profile', 'synthetic-new-key', () => {
      checks += 1;
      if (checks === 4) throw new Error('Slot owner was revoked');
    })).rejects.toThrow('Slot owner was revoked');
    expect(checks).toBe(4);
    expect(await fs.readFile(file)).toEqual(before);
    await expect(fs.stat(path.join(dir, 'secrets.bin.tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await getSecret('bridgeToken')).toBe('synthetic-existing-token');
    expect(await getSecret('setup:synthetic-profile')).toBeNull();
  });
  it('retains the original macOS application identity while showing the new product name', async () => {
    const builder = await fs.readFile('electron-builder.yml', 'utf8');
    expect(builder).toMatch(/^appId: com\.chatonsteroids\.app$/m);
    expect(builder).toMatch(/^productName: ChatMarks$/m);
  });
  it('keeps preserved backups visible with an active store and refuses invalid backup names', async () => {
    const name = 'secrets.unreadable-20261110-120000-123.bin';
    const file = path.join(dir, name);
    await fs.writeFile(file, Buffer.from('synthetic-opaque-ciphertext'));
    await setSecret('markspanel:session', 'current-session');
    expect(await preservedSecretCandidates()).toEqual([name]);
    await expect(preparePreservedSecretsRecovery(['../secrets.bin'])).rejects.toThrow(/Invalid recovery/);
    expect(await fs.readFile(file)).toEqual(Buffer.from('synthetic-opaque-ciphertext'));
    expect(await getSecret('markspanel:session')).toBe('current-session');
  });

  it('records a recovery dismissal in PRESERVED_RECOVERY_MARKER and leaves each encrypted backup byte-for-byte intact', async () => {
    const names = [
      'secrets.unreadable-20261115-011449-001.bin',
      'secrets.unreadable-20261115-011449-002.bin'
    ];
    const originals = [Buffer.from('opaque-ciphertext-one'), Buffer.from('opaque-ciphertext-two')];
    for (let index = 0; index < names.length; index++) {
      await fs.writeFile(path.join(dir, names[index]!), originals[index]!);
    }
    await setSecret('markspanel:session', 'current-session');
    const metadata = await preservedSecretMetadata(names);
    expect(metadata).toHaveLength(2);
    expect(metadata[0]).toMatchObject({ name: names[0], size: originals[0]!.length });
    expect(metadata[0]!.modifiedAt).toEqual(expect.any(Number));

    await preserveRecoveryDismissal(names);
    expect(await pendingPreservedSecretCandidates()).toEqual([]);
    expect(await preservedSecretCandidates()).toEqual(names.slice().reverse());
    for (let index = 0; index < names.length; index++) {
      expect(await fs.readFile(path.join(dir, names[index]!))).toEqual(originals[index]);
    }
    resetSecretsCacheForTests();
    expect(await pendingPreservedSecretCandidates()).toEqual([]);
    for (let index = 0; index < names.length; index++) {
      expect(await fs.readFile(path.join(dir, names[index]!))).toEqual(originals[index]);
    }
  });

  it.each(['win32', 'darwin'] as const)('recovers a %s backup with safeStorage and never accesses Linux keyrings', async platform => {
    const name = 'secrets.unreadable-20261115-011449-000.bin';
    const original = Buffer.from('synthetic-native-platform-ciphertext', 'utf8');
    await fs.writeFile(path.join(dir, name), original, { mode: 0o600 });
    await setSecret('markspanel:session', 'fresh-session');
    vi.mocked(safeStorage.decryptStringAsync).mockImplementation(async blob => {
      expect(blob).toEqual(original);
      return { result: JSON.stringify({ openaiApiKey: 'synthetic-cross-platform-key',
        'marks:vaultKey': 'synthetic-wrapped-vault-key', 'markspanel:session': 'obsolete-session' }),
        shouldReEncrypt: false };
    });
    const preview = await preparePreservedSecretsRecovery([name], platform);
    expect(preview.keyNames).toEqual(['marks:vaultKey', 'openaiApiKey']);
    expect(preview.recoveredBackupCount).toBe(1);
    expect(readUnlockedSafeStorageItems).not.toHaveBeenCalled();
    expect(safeStorage.getSelectedStorageBackend).not.toHaveBeenCalled();
    // The recovery code clears the temporary ciphertext buffer after decrypt.
    expect(safeStorage.decryptStringAsync).toHaveBeenCalledTimes(1);
    await commitPreservedSecretsRecovery(preview.id);
    expect(await getSecret('markspanel:session')).toBe('fresh-session');
    expect(await getSecret('openaiApiKey')).toBe('synthetic-cross-platform-key');
    expect(await fs.readFile(path.join(dir, name))).toEqual(original);
    expect(readUnlockedSafeStorageItems).not.toHaveBeenCalled();
  });

  it('tries safeStorage before Linux Secret Service for each backup and uses unlocked keyrings only as fallback', async () => {
    const nativeName = 'secrets.unreadable-20261115-011449-000.bin';
    const fallbackName = 'secrets.unreadable-20261115-011450-000.bin';
    const nativeCiphertext = Buffer.from('synthetic-current-provider-ciphertext');
    const previousKey = Buffer.from('1111222233334444').toString('base64');
    const oldCiphertext = encryptV11Store({ openaiApiKey: 'synthetic-legacy-key' }, previousKey);
    await fs.writeFile(path.join(dir, nativeName), nativeCiphertext, { mode: 0o600 });
    await fs.writeFile(path.join(dir, fallbackName), oldCiphertext, { mode: 0o600 });
    await setSecret('markspanel:session', 'new-login-session');
    const sequence: string[] = [];
    vi.mocked(safeStorage.decryptStringAsync).mockImplementation(async blob => {
      sequence.push('safeStorage');
      if (blob.equals(oldCiphertext)) throw new Error('keyring changed');
      return { result: JSON.stringify({ 'marks:vaultKey': 'synthetic-native-vault-key' }),
        shouldReEncrypt: false };
    });
    vi.mocked(readUnlockedSafeStorageItems).mockImplementation(async () => {
      sequence.push('SecretService');
      return [{ keyringLabel: 'login_4', secret: Buffer.from(previousKey) }];
    });
    const preview = await preparePreservedSecretsRecovery(undefined, 'linux');
    expect(preview).toMatchObject({ recoveredBackupCount: 2,
      keyNames: ['marks:vaultKey', 'openaiApiKey'], keyringLabels: ['login_4'] });
    // Newest backup is visited first, then the provider succeeds on the older one.
    expect(sequence).toEqual(['safeStorage', 'SecretService', 'safeStorage']);
    expect(readUnlockedSafeStorageItems).toHaveBeenCalledOnce();
    await commitPreservedSecretsRecovery(preview.id);
    expect(await getSecret('openaiApiKey')).toBe('synthetic-legacy-key');
    expect(await getSecret('marks:vaultKey')).toBe('synthetic-native-vault-key');
    expect(await getSecret('markspanel:session')).toBe('new-login-session');
    expect(await fs.readFile(path.join(dir, fallbackName))).toEqual(oldCiphertext);
  });

  it('does not enumerate Linux keyrings when safeStorage already decrypts the v11 backup', async () => {
    const name = 'secrets.unreadable-20261115-011449-000.bin';
    const oldCiphertext = encryptV11Store({ openaiApiKey: 'synthetic-key' },
      Buffer.from('aaaa1111bbbb2222').toString('base64'));
    await fs.writeFile(path.join(dir, name), oldCiphertext, { mode: 0o600 });
    vi.mocked(safeStorage.decryptStringAsync).mockResolvedValue({
      result: JSON.stringify({ openaiApiKey: 'synthetic-current-provider-key' }), shouldReEncrypt: false
    });
    const preview = await preparePreservedSecretsRecovery([name], 'linux');
    expect(preview.keyNames).toEqual(['openaiApiKey']);
    expect(readUnlockedSafeStorageItems).not.toHaveBeenCalled();
    await commitPreservedSecretsRecovery(preview.id);
    expect(await getSecret('openaiApiKey')).toBe('synthetic-current-provider-key');
  });

  it('recovers API key and Vault K from different unlocked keyrings, re-encrypts the merged store, and survives a cache restart', async () => {
    const keyringOne = Buffer.from('1111222233334444').toString('base64');
    const keyringTwo = Buffer.from('aaaabbbbccccdddd').toString('base64');
    const firstName = 'secrets.unreadable-20261115-011449-000.bin';
    const secondName = 'secrets.unreadable-20261115-011450-000.bin';
    await setSecret('markspanel:session', 'fresh-session-after-login');
    const firstBackup = encryptV11Store({ openaiApiKey: 'synthetic-openai-api-key', 'setup:synthetic-profile': 'synthetic-setup-api-key', 'marks:vaultKey': 'synthetic-vault-unwrap-key', 'markspanel:session': 'stale-session-from-backup' }, keyringOne);
    const secondBackup = encryptV11Store({ ntfyToken: 'synthetic-notification-token' }, keyringTwo);
    await fs.writeFile(path.join(dir, firstName), firstBackup, { mode: 0o600 });
    await fs.writeFile(path.join(dir, secondName), secondBackup, { mode: 0o600 });
    vi.mocked(readUnlockedSafeStorageItems).mockResolvedValue([
      { keyringLabel: 'login_1', secret: Buffer.from(keyringOne) },
      { keyringLabel: 'login_2', secret: Buffer.from(keyringTwo) },
      { keyringLabel: 'login_3', secret: Buffer.from('unrelated-key'.toString()) }
    ]);

    const preview = await preparePreservedSecretsRecovery();
    expect(preview).toMatchObject({
      backupCount: 2, recoveredBackupCount: 2, unavailableBackupCount: 0,
      keyNames: ['marks:vaultKey', 'ntfyToken', 'openaiApiKey', 'setup:synthetic-profile'],
      keyringLabels: ['login_1', 'login_2']
    });
    const result = await commitPreservedSecretsRecovery(preview.id);
    expect(result.importedKeys).toEqual(['marks:vaultKey', 'ntfyToken', 'openaiApiKey', 'setup:synthetic-profile']);
    expect(await fs.readFile(path.join(dir, firstName))).toEqual(firstBackup);
    expect(await fs.readFile(path.join(dir, secondName))).toEqual(secondBackup);
    expect(await pendingPreservedSecretCandidates()).toEqual([]);

    // A fresh main-process module instance reloads the disk store, not the old cache.
    vi.resetModules();
    const restartedSecrets = await import('../src/main/secrets.js');
    restartedSecrets.initSecretsPath(dir);
    expect(await restartedSecrets.pendingPreservedSecretCandidates()).toEqual([]);
    expect(await restartedSecrets.getSecret('markspanel:session')).toBe('fresh-session-after-login');
    expect(await restartedSecrets.getSecret('openaiApiKey')).toBe('synthetic-openai-api-key');
    expect(await restartedSecrets.getSecret('setup:synthetic-profile')).toBe('synthetic-setup-api-key');
    expect(await restartedSecrets.getSecret('marks:vaultKey')).toBe('synthetic-vault-unwrap-key');
    expect(await restartedSecrets.getSecret('ntfyToken')).toBe('synthetic-notification-token');
  });

  it('never overwrites an existing credential unless its exact key is explicitly confirmed', async () => {
    const oldKey = Buffer.from('5555666677778888').toString('base64');
    const backupName = 'secrets.unreadable-20261115-011449-000.bin';
    await setSecret('openaiApiKey', 'current-api-key');
    await fs.writeFile(path.join(dir, backupName), encryptV11Store({
      openaiApiKey: 'recovered-api-key', 'plugin:synthetic-extra': 'synthetic-extra'
    }, oldKey), { mode: 0o600 });
    vi.mocked(readUnlockedSafeStorageItems).mockImplementation(async () => [
      { keyringLabel: 'login_4', secret: Buffer.from(oldKey) }
    ]);

    const first = await preparePreservedSecretsRecovery([backupName]);
    expect(first.conflictingKeys).toEqual(['openaiApiKey']);
    const missingOnly = await commitPreservedSecretsRecovery(first.id);
    expect(missingOnly.skippedExistingKeys).toEqual(['openaiApiKey']);
    expect(await getSecret('openaiApiKey')).toBe('current-api-key');
    expect(await getSecret('plugin:synthetic-extra')).toBe('synthetic-extra');

    const second = await preparePreservedSecretsRecovery([backupName]);
    await commitPreservedSecretsRecovery(second.id, second.conflictingKeys);
    expect(await getSecret('openaiApiKey')).toBe('recovered-api-key');
    expect(await getSecret('plugin:synthetic-extra')).toBe('synthetic-extra');
    expect(await fs.readFile(path.join(dir, backupName))).toEqual(encryptV11Store({
      openaiApiKey: 'recovered-api-key', 'plugin:synthetic-extra': 'synthetic-extra'
    }, oldKey));
  });

  it('revalidates consent after the temp write and before the atomic credential-store rename', async () => {
    const oldKey = Buffer.from('99990000aaaabbbb').toString('base64');
    const backupName = 'secrets.unreadable-20261115-011449-000.bin';
    await setSecret('markspanel:session', 'current-session');
    const before = await fs.readFile(path.join(dir, 'secrets.bin'));
    await fs.writeFile(path.join(dir, backupName), encryptV11Store({ openaiApiKey: 'synthetic-api-key' }, oldKey), { mode: 0o600 });
    vi.mocked(readUnlockedSafeStorageItems).mockImplementation(async () => [
      { keyringLabel: 'login_5', secret: Buffer.from(oldKey) }
    ]);
    const preview = await preparePreservedSecretsRecovery([backupName]);
    let checks = 0;
    await expect(commitPreservedSecretsRecovery(preview.id, [], () => {
      checks += 1;
      if (checks === 5) throw new Error('MarksPanel access revoked');
    })).rejects.toThrow('MarksPanel access revoked');
    expect(checks).toBe(5);
    expect(await fs.readFile(path.join(dir, 'secrets.bin'))).toEqual(before);
    await expect(fs.stat(path.join(dir, 'secrets.bin.tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await getSecret('openaiApiKey')).toBeNull();
    expect(await getSecret('markspanel:session')).toBe('current-session');
  });
  it('reports a Keychain read as pending while it waits, so quitting does not wait on the prompt', async () => {
    // On macOS the first read of a new build waits on the password prompt; quitting then reads
    // this to end the process instead of waiting on Chromium's teardown (2026-10-10).
    let answer!: (available: boolean) => void;
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockImplementationOnce(() => new Promise<boolean>(resolve => { answer = resolve; }));
    expect(keychainReadPending()).toBe(false);
    const status = secureStorageStatus('darwin');
    await vi.waitFor(() => expect(keychainReadPending()).toBe(true));
    answer(true);
    await status;
    expect(keychainReadPending()).toBe(false);
    // A failed read is no longer pending either.
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockRejectedValueOnce(new Error('denied'));
    await secureStorageStatus('darwin');
    expect(keychainReadPending()).toBe(false);
  });
  it('refuses Linux v10 hard-coded-key ciphertext instead of trusting the legacy backend label', async () => {
    vi.mocked(safeStorage.getSelectedStorageBackend).mockReturnValue('basic_text');
    vi.mocked(safeStorage.encryptStringAsync).mockResolvedValueOnce(Buffer.from('v10fallback-ciphertext', 'ascii'));
    expect(await secureStorageStatus('linux')).toEqual({
      available: false,
      detail: expect.stringMatching(/hard-coded-key|fallback/i)
    });
    expect(safeStorage.isAsyncEncryptionAvailable).toHaveBeenCalledTimes(1);
  });

  it('accepts a secure async Linux provider even when the legacy backend label is basic_text', async () => {
    vi.mocked(safeStorage.getSelectedStorageBackend).mockReturnValue('basic_text');
    vi.mocked(safeStorage.encryptStringAsync).mockResolvedValueOnce(Buffer.from('v11protected-ciphertext', 'ascii'));

    expect(await secureStorageStatus('linux')).toEqual({ available: true, detail: null });
  });

  it('refuses the async Linux v10 fallback even when the selected backend label looks secure', async () => {
    vi.mocked(safeStorage.getSelectedStorageBackend).mockReturnValue('gnome_libsecret');
    vi.mocked(safeStorage.encryptStringAsync).mockResolvedValueOnce(Buffer.from('v10fallback-ciphertext', 'ascii'));

    expect(await secureStorageStatus('linux')).toEqual({
      available: false,
      detail: expect.stringMatching(/hard-coded-key|fallback/i)
    });
    expect(safeStorage.isAsyncEncryptionAvailable).toHaveBeenCalledTimes(1);
    expect(safeStorage.encryptStringAsync).toHaveBeenCalledWith('chat-on-steroids-safe-storage-probe');
  });

  it('classifies only Linux v10 ciphertext as the insecure hard-coded-key provider', () => {
    const v10 = Buffer.from('v10ciphertext', 'ascii');
    const v11 = Buffer.from('v11ciphertext', 'ascii');
    expect(secureStorageCiphertextIsProtected(v10, 'linux')).toBe(false);
    expect(secureStorageCiphertextIsProtected(v11, 'linux')).toBe(true);
    // v10 is a platform-specific on-disk format distinction; do not reinterpret bytes from
    // DPAPI/Keychain hosts as Linux basic_text merely because their prefix happens to match.
    expect(secureStorageCiphertextIsProtected(v10, 'win32')).toBe(true);
    expect(secureStorageCiphertextIsProtected(v10, 'darwin')).toBe(true);
  });

  it('stores and returns API keys without invisible characters a paste can carry (#577)', async () => {
    // A soft hyphen or NEL survives trim(); OpenRouter reads "Bearer \u00ADsk-…" as a missing header.
    await setSecret('openRouterApiKey', '\u00ADsk-or-test\u0085 ');
    expect(await getSecret('openRouterApiKey')).toBe('sk-or-test');
    await setSecret('customProviderApiKey', '\u200Bsk-custom\uFEFF');
    expect(await getSecret('customProviderApiKey')).toBe('sk-custom');
    // A key stored before this check is healed when read.
    await fs.writeFile(path.join(dir, 'secrets.bin'), Buffer.from(JSON.stringify({ openRouterApiKey: '\u00ADsk-or-legacy', bridgeToken: 'bridge-token' }), 'utf8'));
    resetSecretsCacheForTests();
    expect(await getSecret('openRouterApiKey')).toBe('sk-or-legacy');
    // Only API keys are cleaned; other secrets keep their exact bytes.
    expect(await getSecret('bridgeToken')).toBe('bridge-token');
  });

  it('serializes concurrent writes so one credential cannot erase another', async () => {
    await Promise.all([
      setSecret('bridgeToken', 'bridge-token-456'),
      setSecret('openaiApiKey', 'sk-openai-789')
    ]);

    expect(await getSecret('bridgeToken')).toBe('bridge-token-456');
    expect(await getSecret('openaiApiKey')).toBe('sk-openai-789');

    // Force a disk read, not the in-process cache.
    resetSecretsCacheForTests();
    expect(await getSecret('bridgeToken')).toBe('bridge-token-456');
    expect(await getSecret('openaiApiKey')).toBe('sk-openai-789');
    expect(await fs.stat(path.join(dir, 'secrets.bin'))).toBeTruthy();
  });

  it('single-flights an async cache miss so a late read cannot publish stale credentials after a write', async () => {
    await Promise.all([
      setSecret('bridgeToken', 'bridge-before-load-race'),
      setSecret('openaiApiKey', 'sk-before-load-race')
    ]);
    resetSecretsCacheForTests();

    let releaseDecrypt: () => void = () => {};
    let markDecryptStarted: () => void = () => {};
    const decryptStarted = new Promise<void>((resolve) => {
      markDecryptStarted = resolve;
    });
    const decryptGate = new Promise<void>((resolve) => {
      releaseDecrypt = resolve;
    });
    vi.mocked(safeStorage.decryptStringAsync).mockImplementationOnce(async (buffer) => {
      markDecryptStarted();
      await decryptGate;
      return { result: buffer.toString('utf8'), shouldReEncrypt: false };
    });

    const read = getSecret('bridgeToken');
    await decryptStarted;
    const write = setSecret('openRouterApiKey', 'or-written-during-load');
    // Give the mutation a chance to reach readAll(). It must join the existing load instead of
    // starting a second decrypt of the same old ciphertext.
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseDecrypt();

    expect(await read).toBe('bridge-before-load-race');
    await write;
    expect(safeStorage.decryptStringAsync).toHaveBeenCalledTimes(1);

    // A second mutation is the destructive edge of the old race: if the late read had replaced
    // cache with its stale snapshot, this write would silently drop openRouterApiKey.
    await setSecret('openaiApiKey', 'sk-after-load-race');
    resetSecretsCacheForTests();
    expect(await getSecret('bridgeToken')).toBe('bridge-before-load-race');
    expect(await getSecret('openaiApiKey')).toBe('sk-after-load-race');
    expect(await getSecret('openRouterApiKey')).toBe('or-written-during-load');
  });

  it('does not turn a transient unavailable keyring into an empty authoritative secret store', async () => {
    await Promise.all([
      setSecret('bridgeToken', 'bridge-token-survives-keyring-lock'),
      setSecret('openaiApiKey', 'sk-survives-keyring-lock')
    ]);
    resetSecretsCacheForTests();

    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false);
    vi.mocked(safeStorage.decryptStringAsync).mockClear();
    expect(await getSecret('bridgeToken')).toBeNull();
    expect(safeStorage.decryptStringAsync).not.toHaveBeenCalled();
    await expect(setSecret('openRouterApiKey', 'must-not-overwrite')).rejects.toThrow(/credential storage is unavailable/i);

    // Unlocking the host store later in the same process must retry disk, not keep the
    // temporary empty view cached and risk overwriting the real encrypted blob on the next save.
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(true);
    expect(await getSecret('bridgeToken')).toBe('bridge-token-survives-keyring-lock');
    expect(await getSecret('openaiApiKey')).toBe('sk-survives-keyring-lock');
  });

  it('does not let an in-flight decrypt resurrect credentials after the encrypted store is deleted', async () => {
    await Promise.all([
      setSecret('bridgeToken', 'bridge-token-before-delete-race'),
      setSecret('openaiApiKey', 'sk-before-delete-race')
    ]);
    resetSecretsCacheForTests();

    let releaseDecrypt: () => void = () => {};
    let markDecryptStarted: () => void = () => {};
    const decryptStarted = new Promise<void>((resolve) => {
      markDecryptStarted = resolve;
    });
    const decryptGate = new Promise<void>((resolve) => {
      releaseDecrypt = resolve;
    });
    vi.mocked(safeStorage.decryptStringAsync).mockImplementationOnce(async (buffer) => {
      markDecryptStarted();
      await decryptGate;
      return { result: buffer.toString('utf8'), shouldReEncrypt: false };
    });

    const staleRead = getSecret('bridgeToken');
    await decryptStarted;
    await deleteAllSecrets();
    await expect(fs.access(path.join(dir, 'secrets.bin'))).rejects.toBeDefined();

    releaseDecrypt();
    expect(await staleRead).toBeNull();

    // The destructive edge: a later save must compose from the deleted empty store, not from
    // plaintext the old decrypt held before deletion, otherwise it silently recreates old keys.
    await setSecret('openRouterApiKey', 'or-after-delete-race');
    resetSecretsCacheForTests();
    expect(await getSecret('bridgeToken')).toBeNull();
    expect(await getSecret('openaiApiKey')).toBeNull();
    expect(await getSecret('openRouterApiKey')).toBe('or-after-delete-race');
  });

  it('does not overwrite secrets when storage disappears between availability check and decrypt', async () => {
    await Promise.all([
      setSecret('bridgeToken', 'bridge-token-survives-decrypt-race'),
      setSecret('openaiApiKey', 'sk-survives-decrypt-race')
    ]);
    resetSecretsCacheForTests();

    vi.mocked(safeStorage.decryptStringAsync).mockImplementationOnce(async () => {
      // Reproduce the host-only race: safeStorage was available when the read started,
      // then Keychain/Secret Service became unavailable before decryptString completed.
      vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false);
      throw new Error('credential backend became unavailable');
    });
    await expect(setSecret('openRouterApiKey', 'must-not-replace-existing-blob')).rejects.toThrow(
      /credential storage is unavailable/i
    );

    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(true);
    expect(await getSecret('bridgeToken')).toBe('bridge-token-survives-decrypt-race');
    expect(await getSecret('openaiApiKey')).toBe('sk-survives-decrypt-race');
    expect(await getSecret('openRouterApiKey')).toBeNull();
  });

  it('treats any async decrypt rejection as non-authoritative even if availability still reports true', async () => {
    await Promise.all([
      setSecret('bridgeToken', 'bridge-token-survives-ambiguous-decrypt-error'),
      setSecret('openaiApiKey', 'sk-survives-ambiguous-decrypt-error')
    ]);
    const file = path.join(dir, 'secrets.bin');
    const before = await fs.readFile(file);
    resetSecretsCacheForTests();
    vi.mocked(safeStorage.decryptStringAsync).mockRejectedValue(new Error('provider temporarily unavailable'));

    // Electron 43.4 typings do not expose the docs' temporary-unavailability marker, so a
    // rejected decrypt must never be converted into an empty authoritative store solely because
    // isAsyncEncryptionAvailable() still says that the provider exists.
    expect(await getSecret('bridgeToken')).toBeNull();
    expect(storedSecretsUnreadable()).toBe(false);
    expect(storedSecretsKeyringPending()).toBe(true);
    await expect(setSecret('openRouterApiKey', 'must-not-replace-ambiguous-blob')).rejects.toThrow(
      /credential storage is unavailable/i
    );
    expect(await fs.readFile(file)).toEqual(before);

    vi.mocked(safeStorage.decryptStringAsync).mockImplementation(async (buffer) => ({
      result: buffer.toString('utf8'),
      shouldReEncrypt: false
    }));
    expect(await getSecret('bridgeToken')).toBe('bridge-token-survives-ambiguous-decrypt-error');
    expect(await getSecret('openaiApiKey')).toBe('sk-survives-ambiguous-decrypt-error');
  });

  it('automatically restores API and SMTP credentials when the keyring becomes available after boot', async () => {
    // SMTP is encrypted in Vault K; its local unwrap key lives in secrets.bin.
    await setSecrets({ openaiApiKey: 'synthetic-api-key', 'marks:vaultKey': 'synthetic-vault-unwrap-key' });
    const file = path.join(dir, 'secrets.bin');
    const original = await fs.readFile(file);
    resetSecretsCacheForTests();
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false);
    const restored = vi.fn();
    const unsubscribe = onStoredSecretsRestored(restored);
    vi.useFakeTimers();
    try {
      expect(await getSecret('openaiApiKey')).toBeNull();
      expect(storedSecretsUnreadable()).toBe(false);
      expect(storedSecretsKeyringPending()).toBe(true);
      await expect(setSecret('bridgeToken', 'must-not-overwrite')).rejects.toThrow(/unavailable/i);
      expect(await fs.readFile(file)).toEqual(original);
      vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(restored).toHaveBeenCalledOnce());
      expect(storedSecretsKeyringPending()).toBe(false);
      expect(await getSecret('openaiApiKey')).toBe('synthetic-api-key');
      expect(await getSecret('marks:vaultKey')).toBe('synthetic-vault-unwrap-key');
      expect(await fs.readFile(file)).toEqual(original);
      expect((await fs.readdir(dir)).filter(name => name.includes('unreadable'))).toEqual([]);
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it('retries a decrypt rejection after boot without making the original blob writable as an empty store', async () => {
    await setSecret('openaiApiKey', 'synthetic-preserved-key');
    const file = path.join(dir, 'secrets.bin');
    const original = await fs.readFile(file);
    resetSecretsCacheForTests();
    vi.mocked(safeStorage.decryptStringAsync)
      .mockRejectedValueOnce(new Error('keyring waking up'))
      .mockRejectedValueOnce(new Error('keyring still waking up'));
    vi.useFakeTimers();
    try {
      expect(await getSecret('openaiApiKey')).toBeNull();
      expect(storedSecretsKeyringPending()).toBe(true);
      await expect(setSecret('bridgeToken', 'must-not-overwrite')).rejects.toThrow(/unavailable/i);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await getSecret('openaiApiKey')).toBe('synthetic-preserved-key');
      expect(storedSecretsKeyringPending()).toBe(false);
      expect(await fs.readFile(file)).toEqual(original);
    } finally { vi.useRealTimers(); }
  });

  it('bounds unattended keyring retries to one minute and leaves the encrypted file untouched', async () => {
    await setSecret('marks:vaultKey', 'synthetic-vault-key');
    const file = path.join(dir, 'secrets.bin');
    const before = await fs.readFile(file);
    resetSecretsCacheForTests();
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false);
    vi.useFakeTimers();
    try {
      expect(await getSecret('marks:vaultKey')).toBeNull();
      await vi.advanceTimersByTimeAsync(60_000);
      const callsAfterMinute = vi.mocked(safeStorage.isAsyncEncryptionAvailable).mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(safeStorage.isAsyncEncryptionAvailable).toHaveBeenCalledTimes(callsAfterMinute);
      expect(storedSecretsKeyringPending()).toBe(true);
      expect(storedSecretsUnreadable()).toBe(false);
      expect(await fs.readFile(file)).toEqual(before);
    } finally { vi.useRealTimers(); }
  });

  it('waits through an insecure Linux v10 provider fallback and restores the secure original after unlock', async () => {
    await setSecret('openaiApiKey', 'synthetic-v11-preserved-key');
    const file = path.join(dir, 'secrets.bin');
    const original = await fs.readFile(file);
    resetSecretsCacheForTests();
    let fallback = true;
    vi.mocked(safeStorage.encryptStringAsync).mockImplementation(async value =>
      value === 'chat-on-steroids-safe-storage-probe' && fallback
        ? Buffer.from('v10basic-text-fallback', 'ascii')
        : Buffer.from(value, 'utf8'));
    vi.useFakeTimers();
    try {
      expect(await getSecret('openaiApiKey')).toBeNull();
      expect(storedSecretsUnreadable()).toBe(false);
      expect(storedSecretsKeyringPending()).toBe(true);
      await expect(setSecret('bridgeToken', 'must-not-overwrite')).rejects.toThrow(/unavailable/i);
      expect(await fs.readFile(file)).toEqual(original);
      fallback = false;
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(storedSecretsKeyringPending()).toBe(false));
      expect(await getSecret('openaiApiKey')).toBe('synthetic-v11-preserved-key');
      expect(await fs.readFile(file)).toEqual(original);
    } finally { vi.useRealTimers(); }
  });

  it('manual Retry recovers secrets without resetting or changing the original file', async () => {
    await setSecret('openaiApiKey', 'synthetic-manual-retry-key');
    const file = path.join(dir, 'secrets.bin');
    const before = await fs.readFile(file);
    resetSecretsCacheForTests();
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false);
    expect(await getSecret('openaiApiKey')).toBeNull();
    expect(await retryStoredSecrets()).toBe(false);
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(true);
    expect(await retryStoredSecrets()).toBe(true);
    expect(await getSecret('openaiApiKey')).toBe('synthetic-manual-retry-key');
    expect(await fs.readFile(file)).toEqual(before);
  });

  it('preserves ciphertext when decrypt succeeds but the stored secret map is malformed', async () => {
    await Promise.all([
      setSecret('bridgeToken', 'bridge-token-before-malformed-store'),
      setSecret('openaiApiKey', 'sk-before-malformed-store')
    ]);
    const file = path.join(dir, 'secrets.bin');
    // The test safeStorage mock is identity encryption. This reproduces a decryptable payload
    // whose shape cannot be safely treated as a string secret map.
    await fs.writeFile(file, Buffer.from(JSON.stringify({ bridgeToken: 'still-there', openaiApiKey: 123 }), 'utf8'));
    resetSecretsCacheForTests();
    const before = await fs.readFile(file);

    expect(await getSecret('bridgeToken')).toBeNull();
    await expect(setSecret('openRouterApiKey', 'must-not-replace-malformed-blob')).rejects.toThrow(
      /saved keys could not be read/i
    );
    expect(await fs.readFile(file)).toEqual(before);
    expect(storedSecretsUnreadable()).toBe(true);
  });

  // After a keychain reset, or a profile copied to another computer, the file can never be
  // decrypted again. The store then refused every new key, with nothing the person could do
  // short of deleting a file by hand.
  describe('a saved file that can no longer be read', () => {
    const seed = async (): Promise<{ file: string; before: Buffer }> => {
      await Promise.all([setSecret('bridgeToken', 'old-bridge-token'), setSecret('openaiApiKey', 'sk-old')]);
      const file = path.join(dir, 'secrets.bin');
      const before = await fs.readFile(file);
      resetSecretsCacheForTests();
      return { file, before };
    };

    it('is set aside as a backup when asked, and the store then takes new keys', async () => {
      const { file, before } = await seed();
      expect(storedSecretsUnreadable()).toBe(false);
      vi.mocked(safeStorage.decryptStringAsync).mockRejectedValue(new Error('key not found'));
      vi.useFakeTimers();
      expect(await getSecret('openaiApiKey')).toBeNull();
      expect(storedSecretsUnreadable()).toBe(false);
      expect(storedSecretsKeyringPending()).toBe(true);
      await expect(setSecret('openaiApiKey', 'sk-new')).rejects.toThrow(/unavailable/i);
      expect(await fs.readFile(file)).toEqual(before);

      await expect(setAsideUnreadableSecrets()).rejects.toThrow(/keyring may still be starting/i);
      vi.setSystemTime(Date.now() + 61_000);
      const backup = await setAsideUnreadableSecrets();
      vi.useRealTimers();
      expect(backup).toMatch(/^secrets\.unreadable-[0-9-]+\.bin$/);
      expect(await fs.readFile(path.join(dir, backup!))).toEqual(before);
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(storedSecretsUnreadable()).toBe(false);

      await setSecret('openaiApiKey', 'sk-new');
      vi.mocked(safeStorage.decryptStringAsync).mockImplementation(async (buffer) => ({ result: buffer.toString('utf8'), shouldReEncrypt: false }));
      resetSecretsCacheForTests();
      expect(await getSecret('openaiApiKey')).toBe('sk-new');
      expect(await getSecret('bridgeToken')).toBeNull();
      // The backup is never touched again.
      expect(await fs.readFile(path.join(dir, backup!))).toEqual(before);
    });

    it('stays where it is when it can be read again after all', async () => {
      // A locked keychain looks the same as a lost key. Asking again is the only way to tell.
      const { file, before } = await seed();
      vi.mocked(safeStorage.decryptStringAsync).mockRejectedValueOnce(new Error('provider temporarily unavailable'));
      expect(await getSecret('openaiApiKey')).toBeNull();
      expect(storedSecretsKeyringPending()).toBe(true);

      expect(await setAsideUnreadableSecrets()).toBeNull();
      expect(await fs.readFile(file)).toEqual(before);
      expect((await fs.readdir(dir)).filter(name => name.includes('unreadable'))).toEqual([]);
      expect(storedSecretsUnreadable()).toBe(false);
      expect(await getSecret('openaiApiKey')).toBe('sk-old');
    });

    it('is not touched while secure storage itself is unavailable', async () => {
      const { file, before } = await seed();
      vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false);
      expect(await getSecret('openaiApiKey')).toBeNull();
      // That is the other state, with its own message: nothing says the file is unreadable.
      expect(storedSecretsUnreadable()).toBe(false);
      await expect(setAsideUnreadableSecrets()).rejects.toThrow(/credential storage is unavailable/i);
      expect(await fs.readFile(file)).toEqual(before);
    });
  });

  it('re-encrypts a successfully decrypted blob when Electron reports key rotation', async () => {
    await Promise.all([
      setSecret('bridgeToken', 'bridge-token-rotated'),
      setSecret('openaiApiKey', 'sk-rotated')
    ]);
    resetSecretsCacheForTests();
    vi.mocked(safeStorage.encryptStringAsync).mockClear();
    vi.mocked(safeStorage.decryptStringAsync).mockImplementationOnce(async (buffer) => ({
      result: buffer.toString('utf8'),
      shouldReEncrypt: true
    }));

    expect(await getSecret('bridgeToken')).toBe('bridge-token-rotated');
    // Linux proves the selected async provider is not Chromium's hard-coded-key fallback by
    // encrypting a harmless probe before each real write. Count the secret-blob reseal itself,
    // not platform-specific availability probes.
    const reseals = vi.mocked(safeStorage.encryptStringAsync).mock.calls
      .map(([value]) => value)
      .filter((value) => value !== 'chat-on-steroids-safe-storage-probe');
    expect(reseals).toHaveLength(1);
    expect(JSON.parse(reseals[0]!)).toEqual({
      bridgeToken: 'bridge-token-rotated',
      openaiApiKey: 'sk-rotated'
    });

    resetSecretsCacheForTests();
    expect(await getSecret('openaiApiKey')).toBe('sk-rotated');
  });

  it('keeps the old ciphertext and readable cache when key-rotation reseal is temporarily unavailable', async () => {
    await Promise.all([
      setSecret('bridgeToken', 'bridge-token-before-failed-rotation'),
      setSecret('openaiApiKey', 'sk-before-failed-rotation')
    ]);
    const file = path.join(dir, 'secrets.bin');
    const before = await fs.readFile(file);
    resetSecretsCacheForTests();
    vi.mocked(safeStorage.decryptStringAsync).mockImplementationOnce(async (buffer) => ({
      result: buffer.toString('utf8'),
      shouldReEncrypt: true
    }));
    let failNextSecretReseal = true;
    vi.mocked(safeStorage.encryptStringAsync).mockImplementation(async (value) => {
      // Linux performs this non-secret provider probe before the actual reseal. The failure
      // under test is the current key becoming unavailable for the credential blob itself.
      if (value === 'chat-on-steroids-safe-storage-probe') return Buffer.from(value, 'utf8');
      if (failNextSecretReseal) {
        failNextSecretReseal = false;
        throw new Error('new key temporarily unavailable');
      }
      return Buffer.from(value, 'utf8');
    });

    // The read already succeeded, so failed best-effort resealing must not hide the credential.
    expect(await getSecret('bridgeToken')).toBe('bridge-token-before-failed-rotation');
    expect(await fs.readFile(file)).toEqual(before);

    // A later read in the same process retries the pending rotation and keeps all fields.
    expect(await getSecret('openaiApiKey')).toBe('sk-before-failed-rotation');
    resetSecretsCacheForTests();
    expect(await getSecret('bridgeToken')).toBe('bridge-token-before-failed-rotation');
    expect(await getSecret('openaiApiKey')).toBe('sk-before-failed-rotation');
  });

  it('does not leak a credential through the diagnostics renderer/export path', () => {
    // There is no registry of live secrets to consult any more — an agent is the chat it
    // runs in, and nothing is minted for it — so the backstop is shape alone: a long opaque
    // run of token characters is masked wherever it appears.
    const secret = 'bridge-token-abcdefghijklmnopqrstuvwxyz012345';
    logInfo(`tunnel opened with ${secret} while bootstrapping`);

    const latest = getLog().at(-1)!;
    expect(latest.message).not.toContain(secret);
    expect(latest.message).toContain('***');
    expect(formatLogAsJson()).not.toContain(secret);
  });
});

describe('reading and writing several keys at once (settings backup)', () => {
  it('reads only the keys asked for, cleaned like single reads', async () => {
    await setSecret('openaiApiKey', 'sk-one\u200b-key');
    await setSecret('bridgeToken', 'local');
    expect(await readSecretsFor(key => key === 'openaiApiKey')).toEqual({ openaiApiKey: 'sk-one-key' });
  });

  it('writes several keys in one go and keeps the others', async () => {
    await setSecret('bridgeToken', 'local');
    await setSecrets({ openaiApiKey: 'sk-a', 'plugin:github:token': 'ghp-b', openRouterApiKey: '  ' });
    expect(await getSecret('openaiApiKey')).toBe('sk-a');
    expect(await getSecret('plugin:github:token')).toBe('ghp-b');
    expect(await getSecret('openRouterApiKey')).toBeNull();
    expect(await getSecret('bridgeToken')).toBe('local');
  });

  it('refuses to read when secure storage cannot, instead of answering with nothing', async () => {
    await setSecret('openaiApiKey', 'sk-a');
    resetSecretsCacheForTests();
    vi.mocked(safeStorage.isAsyncEncryptionAvailable).mockResolvedValue(false);
    await expect(readSecretsFor(() => true)).rejects.toThrow(/unavailable|could not be read/);
    await expect(setSecrets({ openaiApiKey: 'sk-b' })).rejects.toThrow(/unavailable/);
  });
});
