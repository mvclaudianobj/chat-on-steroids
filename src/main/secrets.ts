/**
 * Secret storage backed by the OS.
 *
 * Electron safeStorage delegates to the host OS: DPAPI on Windows, Keychain on macOS,
 * and a desktop secret store such as libsecret/KWallet on Linux. The plaintext key exists
 * only inside the main process: it is never sent over IPC, never written to config.json,
 * and never logged. Linux's `basic_text` fallback is deliberately rejected below because
 * presenting obfuscation as credential encryption would weaken the app on the new port.
 */

import { constants, promises as fs, renameSync } from 'node:fs';
import { createDecipheriv, pbkdf2Sync, randomUUID } from 'node:crypto';
import path from 'node:path';
import { safeStorage } from 'electron';
import type { SecureStorageInfo } from '../shared/types.js';
import { logError, logInfo, logWarn } from './logger.js';
import { afterKeychainRead, beforeKeychainRead } from './keychain-notice.js';
import { readUnlockedSafeStorageItems } from './linux-secret-service.js';

const FILE_NAME = 'secrets.bin';
const PRESERVED_NAME = /^secrets\.unreadable-\d{8}-\d{6}-\d{3}\.bin$/;
const LINUX_BASIC_TEXT_PREFIX = Buffer.from('v10', 'ascii');
const LINUX_STORAGE_PROBE = 'chat-on-steroids-safe-storage-probe';

let secretsPath = '';
let cache: Record<string, string> | null = null;
/** A successful decrypt asked us to reseal the blob with the current async key. */
let rotationPending = false;
/**
 * True only after a protected decrypt produces malformed data or the file has an
 * explicitly insecure format. A failed decrypt is NOT corruption evidence: an
 * OS keyring that is still starting can reject the same intact ciphertext.
 * Unresolved reads remain non-authoritative and block all credential writes.
 */
let unreadable = false;
/** An encrypted file was found, but the host keyring/provider has not proved it readable. */
let keyringPending = false;
const BOOT_RETRY_WINDOW_MS = 60_000;
const BOOT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
let retryStartedAt: number | null = null;
let retryAttempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const restoredListeners = new Set<() => void>();

/** Status only; encrypted file bytes and credential values never leave main. */
export function storedSecretsKeyringPending(): boolean { return keyringPending; }
export function onStoredSecretsRestored(listener: () => void): () => void {
  restoredListeners.add(listener);
  return () => restoredListeners.delete(listener);
}
function stopBootRetry(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  retryStartedAt = null;
  retryAttempt = 0;
  keyringPending = false;
}
function scheduleBootRetry(): void {
  if (retryTimer !== null || cache !== null || !keyringPending) return;
  retryStartedAt ??= Date.now();
  const remaining = BOOT_RETRY_WINDOW_MS - (Date.now() - retryStartedAt);
  if (remaining <= 0) return; // Keep the encrypted file and allow a manual Retry later.
  const delay = Math.min(remaining, BOOT_RETRY_DELAYS_MS[Math.min(retryAttempt++, BOOT_RETRY_DELAYS_MS.length - 1)]!);
  const generation = loadGeneration;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (generation !== loadGeneration || !keyringPending || cache !== null) return;
    void readAll().catch(() => undefined).finally(() => scheduleBootRetry());
  }, delay);
  retryTimer.unref?.();
}
function noteKeyringPending(): void {
  unreadable = false;
  keyringPending = true;
  scheduleBootRetry();
}
const UNAVAILABLE = 'Secure OS credential storage is unavailable, so the key was not saved';
const UNREADABLE = 'The saved keys could not be read, so the key was not saved';

export function storedSecretsUnreadable(): boolean {
  return unreadable;
}
/** Invalidates a decrypt that started before an explicit store reset/delete boundary. */
let loadGeneration = 0;
/** Counts every change to the stored secrets this process sees, read or written. */
let revision = 0;
function setCache(values: Record<string, string> | null): void {
  cache = values;
  revision += 1;
}
/**
 * Changes whenever the stored secrets may have: lets a cache scoped to a credential notice a new
 * one without keeping the credential or anything derived from it.
 */
export function secretsRevision(): number {
  return revision;
}
/**
 * Coalesces concurrent cache misses into one disk/keyring read.
 *
 * Async safeStorage makes a load genuinely long-lived: without a single-flight promise, a
 * read-only getSecret() and a queued setSecret() can both decrypt the old blob, the mutation
 * can commit a new blob, and then the slower read can publish its old snapshot back into cache.
 * The next mutation would then compose from stale credentials and could erase the just-written
 * value. One authoritative load shared by all callers closes that race at its source.
 */
let loadInFlight: Promise<Record<string, string>> | null = null;
/**
 * Every mutation is a read-modify-write of one small encrypted blob. Saving the OpenAI key
 * while the bridge token is being minted would otherwise have both calls clone the same
 * snapshot, and the later write would erase the other's key — as well as racing on
 * secrets.bin.tmp. Same shape as config.ts's queue, for the same reason.
 */
let mutationQueue: Promise<void> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(operation);
  mutationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * `bridgeToken` is not a user credential: it is the bearer token the paired browser
 * extension presents. It lives here anyway so it is encrypted at rest and stays out of
 * config.json, the log and the renderer.
 */
/**
 * `bridgeToken` is not a user credential either way; `openRouterApiKey` and
 * `customProviderApiKey` are the two credentials a *model* can cause to be spent (Goal/Loop
 * drafts, one per active provider), so they live under the same OS-backed encrypted blob
 * as the rest and never leave the main process.
 */
export type SecretKey = 'openaiApiKey' | 'bridgeToken' | 'openRouterApiKey' | 'customProviderApiKey' | 'ntfyToken' | 'telegramBotToken' | 'marks:vaultKey' | 'markspanel:session' | 'marks:credentialRecoveryBackups' | 'marks:cliproxyApiKey' | 'marks:cliproxyManagementKey' | 'marks:chatMarksAiApiKey' | `plugin:${string}` | `setup:${string}` | `slots/${number}/profiles/${string}/${string}` | `mcp:path:${string}`;
const PRESERVED_RECOVERY_MARKER: SecretKey = 'marks:credentialRecoveryBackups';

export function initSecretsPath(userDataDir: string): void {
  stopBootRetry();
  secretsPath = path.join(userDataDir, FILE_NAME);
}

/** Lists only stamped local names; no ciphertext bytes or keyring operation. */
export async function preservedSecretCandidates(): Promise<string[]> {
  const entries = await fs.readdir(path.dirname(secretsPath), { withFileTypes: true }).catch(() => []);
  return entries.filter(item => item.isFile() && PRESERVED_NAME.test(item.name))
    .map(item => item.name).sort().reverse().slice(0, 20);
}

/** Backups not yet imported into the active encrypted store. */
export async function pendingPreservedSecretCandidates(): Promise<string[]> {
  const candidates = await preservedSecretCandidates();
  const marker = await getSecret(PRESERVED_RECOVERY_MARKER);
  let recovered: string[] = [];
  if (marker) {
    try {
      const parsed: unknown = JSON.parse(marker);
      if (Array.isArray(parsed)) recovered = parsed.filter((item): item is string => typeof item === 'string' && PRESERVED_NAME.test(item));
    } catch { /* An invalid marker cannot hide any preserved backup. */ }
  }
  const completed = new Set(recovered);
  return candidates.filter(name => !completed.has(name));
}

export interface PreservedSecretMetadata {
  name: string;
  modifiedAt: number | null;
  size: number | null;
}

/** File metadata for native recovery notices; encrypted bytes and contents stay private. */
export async function preservedSecretMetadata(names: string[]): Promise<PreservedSecretMetadata[]> {
  const safeNames = [...new Set(names.filter(name => PRESERVED_NAME.test(name)))].slice(0, 40);
  return Promise.all(safeNames.map(async name => {
    try {
      const info = await fs.stat(path.join(path.dirname(secretsPath), name));
      return { name, modifiedAt: info.mtimeMs, size: info.size };
    } catch {
      return { name, modifiedAt: null, size: null };
    }
  }));
}

/** Marks attempted backups as handled without removing or modifying their encrypted files. */
export function preserveRecoveryDismissal(names: string[]): Promise<void> {
  const safeNames = [...new Set(names.filter(name => PRESERVED_NAME.test(name)))].slice(0, 40);
  if (!safeNames.length) return Promise.resolve();
  return enqueue(async () => {
    const current = await readAll();
    if (cache === null) throw new Error(unreadable ? UNREADABLE : UNAVAILABLE);
    let handled: string[] = [];
    const marker = current[PRESERVED_RECOVERY_MARKER];
    if (marker) {
      try {
        const parsed: unknown = JSON.parse(marker);
        if (Array.isArray(parsed)) handled = parsed.filter((item): item is string => typeof item === 'string' && PRESERVED_NAME.test(item));
      } catch { /* A malformed marker is rebuilt from the validated names. */ }
    }
    const merged = { ...current, [PRESERVED_RECOVERY_MARKER]: JSON.stringify([...new Set([...handled, ...safeNames])].slice(-40)) };
    await writeAll(merged);
  });
}

export interface PreservedSecretsRecoveryPreview {
  id: string;
  backupCount: number;
  recoveredBackupCount: number;
  unavailableBackupCount: number;
  keyNames: string[];
  conflictingKeys: string[];
  duplicateBackupKeys: string[];
  keyringLabels: string[];
}

interface PendingPreservedSecretsRecovery {
  values: Record<string, string>;
  baseRevision: number;
  conflictingKeys: string[];
  backupNames: string[];
  keyringLabels: string[];
  duplicateBackupKeys: string[];
}

const pendingPreservedSecretsRecoveries = new Map<string, PendingPreservedSecretsRecovery>();

async function readPreservedCiphertext(name: string): Promise<Buffer> {
  if (!PRESERVED_NAME.test(name)) throw new Error('Invalid recovery candidate.');
  const source = path.join(path.dirname(secretsPath), name);
  const sourceStat = await fs.lstat(source);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) throw new Error('Invalid preserved credential file.');
  const handle = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 19 || stat.size > 1024 * 1024 ||
        stat.dev !== sourceStat.dev || stat.ino !== sourceStat.ino)
      throw new Error('Invalid preserved credential file.');
    return await handle.readFile();
  } finally { await handle.close(); }
}

/** Chromium OSCrypt Linux v11: PBKDF2-HMAC-SHA1(password, saltysalt, 1), AES-128-CBC. */
function decryptSecretStoreV11(blob: Buffer, secret: Buffer): Record<string, string> | null {
  if (blob.length < 19 || blob.subarray(0, 3).toString('ascii') !== 'v11') return null;
  const ciphertext = blob.subarray(3);
  if (!ciphertext.length || ciphertext.length % 16 !== 0) return null;
  const passphrase = Buffer.from(secret);
  const encoded = passphrase.toString('ascii');
  if (!/^[A-Za-z0-9+/]{22}==$/.test(encoded)) {
    passphrase.fill(0);
    return null;
  }
  const decodedSecret = Buffer.from(encoded, 'base64');
  const validSecret = decodedSecret.length === 16 && decodedSecret.toString('base64') === encoded;
  decodedSecret.fill(0);
  if (!validSecret) { passphrase.fill(0); return null; }
  let key: Buffer | null = null;
  let plaintext: Buffer | null = null;
  try {
    key = pbkdf2Sync(passphrase, Buffer.from('saltysalt', 'ascii'), 1, 16, 'sha1');
    const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return parseSecretStore(plaintext.toString('utf8'));
  } catch {
    return null;
  } finally {
    passphrase.fill(0);
    key?.fill(0);
    plaintext?.fill(0);
  }
}

/**
 * Decrypts every preserved v11 backup using only exact Safe Storage items in
 * already-unlocked Secret Service collections. Plaintext stays in this process
 * and in a one-shot in-memory plan until the native confirmation is committed.
 */
export async function preparePreservedSecretsRecovery(
  names?: string[], platform: NodeJS.Platform = process.platform
): Promise<PreservedSecretsRecoveryPreview> {
  if (!(await isEncryptionAvailable(platform))) throw new Error(UNAVAILABLE);
  const current = await readAll();
  if (cache === null) throw new Error(unreadable ? UNREADABLE : UNAVAILABLE);
  const baseRevision = revision;
  const available = await preservedSecretCandidates();
  // Newest backup wins irrespective of IPC caller order.
  const selected = names === undefined ? available : [...names].sort().reverse();
  if (selected.some(name => !PRESERVED_NAME.test(name) || !available.includes(name)))
    throw new Error('Invalid recovery candidate.');

  // Electron's selected-storage-backend API is Linux-specific. Do not depend
  // on that method on DPAPI/Keychain platforms merely for diagnostics.
  const backend = platform === 'linux' ? safeStorage.getSelectedStorageBackend()
    : platform === 'win32' ? 'dpapi' : platform === 'darwin' ? 'keychain' : 'os_safe_storage';
  const values: Record<string, string> = {};
  const recoveredBackups: string[] = [];
  const usedKeyrings = new Set<string>();
  const duplicateBackupKeys = new Set<string>();
  let usedSafeStorage = false;
  let keyItems: Awaited<ReturnType<typeof readUnlockedSafeStorageItems>> | null = null;

  try {
    // Candidate names are newest-first. Prefer the Electron provider that
    // originally encrypted each backup on Windows, macOS, and Linux.
    for (const name of selected) {
      let blob: Buffer;
      try { blob = await readPreservedCiphertext(name); }
      catch { continue; }
      try {
        // Linux v10 is Chromium's insecure hard-coded-key fallback. On other
        // platforms, ciphertext formats are owned by DPAPI/Keychain and must
        // not be filtered by the Linux prefix.
        if (!secureStorageCiphertextIsProtected(blob, platform)) continue;
        let parsed: Record<string, string> | null = null;
        let keyringLabel: string | null = null;
        try {
          const decrypted = await keychain(() => safeStorage.decryptStringAsync(blob));
          parsed = parseSecretStore(decrypted.result);
          usedSafeStorage = true;
        } catch {
          // A provider rejection or invalid payload is not corruption proof.
          // Only Linux v11 offers a known, secure multi-keyring fallback.
        }
        if (!parsed && platform === 'linux' && blob.subarray(0, 3).toString('ascii') === 'v11') {
          // Enumerate unlocked collections only if the Electron provider failed.
          // Reuse the same in-memory keys for later backups in this recovery.
          keyItems ??= await readUnlockedSafeStorageItems();
          for (const item of keyItems) {
            parsed = decryptSecretStoreV11(blob, item.secret);
            if (parsed) { keyringLabel = item.keyringLabel; break; }
          }
        }
        if (!parsed) continue;
        recoveredBackups.push(name);
        if (keyringLabel) usedKeyrings.add(keyringLabel);
        for (const [key, value] of Object.entries(parsed)) {
          // Never revive an obsolete MarksPanel session or recovery marker.
          if (key === 'markspanel:session' || key === PRESERVED_RECOVERY_MARKER) continue;
          if (Object.prototype.hasOwnProperty.call(values, key)) {
            if (values[key] !== value) duplicateBackupKeys.add(key);
          } else values[key] = value;
        }
        for (const key of Object.keys(parsed)) delete parsed[key];
      } finally {
        blob.fill(0);
      }
    }
  } finally {
    for (const item of keyItems ?? []) item.secret.fill(0);
  }

  const keyringLabels = [...usedKeyrings].map(label => label.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80)).filter(Boolean).sort();
  if (usedSafeStorage) logInfo(`Credential recovery used backend=${backend}`);
  for (const keyringLabel of keyringLabels) {
    logInfo(`Credential recovery used backend=${backend} keyring=${keyringLabel}`);
  }
  const conflictingKeys = Object.keys(values).filter(key =>
    Object.prototype.hasOwnProperty.call(current, key) && current[key] !== values[key]
  ).sort();
  const duplicateKeys = [...duplicateBackupKeys].sort();
  const id = randomUUID();
  pendingPreservedSecretsRecoveries.set(id, {
    values, baseRevision, conflictingKeys, backupNames: recoveredBackups,
    keyringLabels, duplicateBackupKeys: duplicateKeys
  });
  return {
    id,
    backupCount: selected.length,
    recoveredBackupCount: recoveredBackups.length,
    unavailableBackupCount: selected.length - recoveredBackups.length,
    keyNames: Object.keys(values).sort(),
    conflictingKeys,
    duplicateBackupKeys: duplicateKeys,
    keyringLabels
  };
}

/** Re-encrypts recovered values with the currently selected OS key; backups remain byte-identical. */
export function commitPreservedSecretsRecovery(id: string, overwriteKeys: string[] = [], assertCurrent: () => void = () => {}): Promise<{
  importedKeys: string[]; skippedExistingKeys: string[]; recoveredBackupCount: number; keyringLabels: string[];
}> {
  return enqueue(async () => {
    const plan = pendingPreservedSecretsRecoveries.get(id);
    if (!plan) throw new Error('Credential recovery preview expired. Try again.');
    assertCurrent();
    if (revision !== plan.baseRevision) {
      pendingPreservedSecretsRecoveries.delete(id);
      throw new Error('Saved credentials changed during recovery. Preview them again before importing.');
    }
    if (!(await isEncryptionAvailable())) throw new Error(UNAVAILABLE);
    assertCurrent();
    const current = await readAll();
    assertCurrent();
    if (cache === null || revision !== plan.baseRevision) throw new Error(unreadable ? UNREADABLE : 'Saved credentials changed during recovery.');
    const allowed = new Set(overwriteKeys);
    if (overwriteKeys.some(key => !plan.conflictingKeys.includes(key))) throw new Error('Invalid overwrite confirmation.');
    const merged = { ...current };
    const importedKeys: string[] = [];
    const skippedExistingKeys: string[] = [];
    for (const [key, value] of Object.entries(plan.values)) {
      if (Object.prototype.hasOwnProperty.call(current, key)) {
        if (current[key] === value) continue;
        if (!allowed.has(key)) { skippedExistingKeys.push(key); continue; }
      }
      merged[key] = value;
      importedKeys.push(key);
    }
    const previousMarker = current[PRESERVED_RECOVERY_MARKER];
    let recoveredNames: string[] = [];
    if (previousMarker) {
      try {
        const parsed: unknown = JSON.parse(previousMarker);
        if (Array.isArray(parsed)) recoveredNames = parsed.filter((item): item is string => typeof item === 'string' && PRESERVED_NAME.test(item));
      } catch { recoveredNames = []; }
    }
    const nextMarker = [...new Set([...recoveredNames, ...plan.backupNames])].slice(-40);
    merged[PRESERVED_RECOVERY_MARKER] = JSON.stringify(nextMarker);
    try {
      if (importedKeys.length || JSON.stringify(recoveredNames) !== JSON.stringify(nextMarker)) await writeAll(merged, assertCurrent);
      pendingPreservedSecretsRecoveries.delete(id);
      for (const key of Object.keys(plan.values)) delete plan.values[key];
      return {
        importedKeys: importedKeys.sort(), skippedExistingKeys: skippedExistingKeys.sort(),
        recoveredBackupCount: plan.backupNames.length, keyringLabels: plan.keyringLabels
      };
    } catch (error) {
      pendingPreservedSecretsRecoveries.delete(id);
      for (const key of Object.keys(plan.values)) delete plan.values[key];
      throw error;
    }
  });
}

export function discardPreservedSecretsRecovery(id: string): void {
  const plan = pendingPreservedSecretsRecoveries.get(id);
  if (plan) for (const key of Object.keys(plan.values)) delete plan.values[key];
  pendingPreservedSecretsRecoveries.delete(id);
}

/**
 * Electron 43's Linux async safeStorage stack always includes Chromium's PosixKeyProvider as
 * its last-resort provider. That provider is deliberately sync-compatible `v10` encryption and
 * uses Chromium's public hard-coded "peanuts" key. `getSelectedStorageBackend()` describes the
 * legacy/selected desktop backend, not which async provider actually supplied a key, so a GNOME
 * session whose Secret Service is down can still report `gnome_libsecret` while async encryption
 * silently falls back to `v10`. The bytes are the authority.
 */
export function secureStorageCiphertextIsProtected(
  encrypted: Buffer,
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform !== 'linux' || !encrypted.subarray(0, LINUX_BASIC_TEXT_PREFIX.length).equals(LINUX_BASIC_TEXT_PREFIX);
}

/**
 * Every safeStorage call goes through here. The first one sets up Electron's encryptor, which on
 * macOS reads the key from the Keychain, and after an update that read waits on the password
 * prompt; keychain-notice.ts lets the window say so before it starts.
 */
let keychainCallsInFlight = 0;

/**
 * Whether a safeStorage call is still waiting on the Keychain, typically on the macOS password
 * prompt after an update. Quitting reads this: Chromium's own teardown waits for that read, so
 * `app.exit()` never returns while the prompt is open.
 */
export function keychainReadPending(): boolean {
  return keychainCallsInFlight > 0;
}

async function keychain<T>(operation: () => Promise<T>, ok: (result: T) => boolean = () => true): Promise<T> {
  await beforeKeychainRead();
  keychainCallsInFlight += 1;
  try {
    const result = await operation();
    void afterKeychainRead(ok(result));
    return result;
  } catch (error) {
    void afterKeychainRead(false);
    throw error;
  } finally {
    keychainCallsInFlight -= 1;
  }
}

export async function secureStorageStatus(platform: NodeJS.Platform = process.platform): Promise<SecureStorageInfo> {
  try {
    if (!(await keychain(() => safeStorage.isAsyncEncryptionAvailable(), available => available))) {
      return {
        available: false,
        detail:
          platform === 'linux'
            ? 'Secure credential storage is unavailable. Start or unlock a Linux desktop keyring/Secret Service (for example GNOME Keyring or KWallet), then try again.'
            : platform === 'darwin'
              ? 'macOS Keychain credential storage is unavailable. Unlock the login keychain, then try again.'
              : 'Secure operating-system credential storage is unavailable on this machine.'
      };
    }
    if (platform === 'linux') {
      // Probe the provider Electron actually chose, not only the desktop/backend label above.
      // The probe contains no credential and is never persisted.
      const probe = await keychain(() => safeStorage.encryptStringAsync(LINUX_STORAGE_PROBE));
      if (!secureStorageCiphertextIsProtected(probe, platform)) {
        return {
          available: false,
          detail:
            'Linux secure storage fell back to Electron’s insecure hard-coded-key provider. Start or unlock a desktop keyring/Secret Service (for example GNOME Keyring or KWallet), then restart Chat Marks.'
        };
      }
    }
    return { available: true, detail: null };
  } catch {
    return { available: false, detail: 'Secure operating-system credential storage could not be initialized.' };
  }
}

export async function isEncryptionAvailable(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  return (await secureStorageStatus(platform)).available;
}

/**
 * A decrypt succeeding proves only that the host key was usable, not that the plaintext is a
 * secret-store snapshot this version can safely rewrite. Treat malformed shapes/values like any
 * other non-authoritative read: callers may degrade to "no credential", but a later mutation
 * must not compose from `{}` and destroy ciphertext whose contents we did not understand.
 *
 * Unknown string-valued fields are deliberately preserved for forward compatibility. The store
 * is a tiny string map, so a future release can add a key without an older build deleting it.
 */
function parseSecretStore(json: string): Record<string, string> {
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stored credential payload is not an object');
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') throw new Error(`Stored credential field ${key} is not a string`);
  }
  return parsed as Record<string, string>;
}

async function loadAll(): Promise<Record<string, string>> {
  const generation = loadGeneration;
  // Keychain / Secret Service availability can be transient on macOS/Linux (for example while
  // the login keychain is locked or no desktop keyring has been unlocked yet). Do not attempt
  // decryption in that state and, crucially, do not cache an empty object: once secure storage
  // becomes available later in the same process, the next read must retry the real encrypted
  // file. Caching `{}` here would make a later setSecret() overwrite the existing blob and erase
  // credentials that were merely temporarily inaccessible.
  if (!(await isEncryptionAvailable())) {
    if (generation !== loadGeneration) return cache ?? {};
    // A cold Linux login may start Electron before Secret Service becomes usable.
    // Only retry when an existing encrypted file needs that service.
    if (await fs.stat(secretsPath).then(stat => stat.isFile(), () => false) && generation === loadGeneration)
      noteKeyringPending();
    return {};
  }
  try {
    const blob = await fs.readFile(secretsPath);
    if (generation !== loadGeneration) return cache ?? {};
    if (!secureStorageCiphertextIsProtected(blob)) {
      // Do not turn a historical/insecure Linux v10 blob into authoritative plaintext merely
      // because a secure keyring became available later. Linux support first ships in 2.0.2, so
      // there is no supported secure Linux v10 format to migrate here.
      logWarn('Stored Linux credentials use Electron’s insecure hard-coded-key fallback; the file was left untouched');
      rotationPending = false;
      unreadable = true;
      return {};
    }
    let decrypted: Awaited<ReturnType<typeof safeStorage.decryptStringAsync>>;
    try {
      decrypted = await keychain(() => safeStorage.decryptStringAsync(blob));
    } catch {
      if (generation !== loadGeneration) return cache ?? {};
      // An async decrypt rejection does not prove corruption: on Linux the
      // Secret Service can initialize AFTER safeStorage reported availability.
      logWarn('Stored credentials could not be decrypted yet; system keyring may still be starting; encrypted file left intact');
      rotationPending = false;
      noteKeyringPending();
      return {};
    }
    const parsed = parseSecretStore(decrypted.result);
    // `deleteAllSecrets()` is allowed to race a Keychain decrypt without waiting for a prompt or
    // unavailable provider. Once deletion starts, plaintext from the older generation must never
    // republish credentials that have just been removed from disk.
    if (generation !== loadGeneration) return cache ?? {};
    const recovered = keyringPending;
    stopBootRetry();
    setCache(parsed);
    unreadable = false;
    rotationPending = decrypted.shouldReEncrypt;
    if (recovered) for (const listener of restoredListeners) queueMicrotask(() => {
      try { listener(); } catch { /* A status listener cannot undo recovered credentials. */ }
    });
  } catch (err) {
    if (generation !== loadGeneration) return cache ?? {};
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      stopBootRetry();
      setCache({});
      unreadable = false;
      rotationPending = false;
    } else {
      // A successful decrypt whose parsed payload is invalid is distinct from
      // the temporary provider failures handled above. Neither permits a write.
      logWarn('Stored credentials have an invalid encrypted payload; the original file was left untouched');
      stopBootRetry();
      rotationPending = false;
      unreadable = true;
      return {};
    }
  }
  return cache ?? {};
}

/** Manual retry does not delete, rename, or reseal an unresolved ciphertext. */
export async function retryStoredSecrets(): Promise<boolean> {
  if (cache !== null) return true;
  if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; }
  await readAll();
  return cache !== null;
}

async function readAll(): Promise<Record<string, string>> {
  if (cache) return cache;
  if (loadInFlight) return loadInFlight;
  const load = loadAll();
  loadInFlight = load;
  try {
    return await load;
  } finally {
    if (loadInFlight === load) loadInFlight = null;
  }
}

async function writeAll(values: Record<string, string>, beforePublish?: () => void): Promise<void> {
  if (!(await isEncryptionAvailable())) {
    throw new Error('Secure OS credential storage is unavailable, so the key was not saved');
  }
  const blob = await keychain(() => safeStorage.encryptStringAsync(JSON.stringify(values)));
  if (!secureStorageCiphertextIsProtected(blob)) {
    throw new Error('Secure OS credential storage is unavailable, so the key was not saved');
  }
  // The configured slot/profile or CEO authority may have changed during encryption.
  // Keep the old ciphertext and refuse before any write when a fenced admin edit is stale.
  beforePublish?.();
  const tmp = `${secretsPath}.tmp`;
  try {
    await fs.mkdir(path.dirname(secretsPath), { recursive: true });
    await fs.writeFile(tmp, blob, { mode: 0o600 });
    // Revalidate after the async disk write, with no await between this fence
    // and the atomic rename that publishes the newly encrypted credential map.
    beforePublish?.();
    // Fenced CEO writes must commit in the same event-loop turn as the final
    // authority check. An async rename could publish a key after slot reset.
    if (beforePublish) renameSync(tmp, secretsPath);
    else await fs.rename(tmp, secretsPath);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
  // Published only once the rename succeeded. A failed disk write must leave the
  // process believing the old state, not a credential it never actually saved.
  setCache(values);
  rotationPending = false;
}

/**
 * Reseals a successfully decrypted blob when Electron reports key rotation.
 *
 * Decryption has already proved the plaintext and JSON are valid. Re-encryption is still
 * best-effort for reads: if the new key is temporarily unavailable, keep both the in-memory
 * plaintext and the old ciphertext intact and try again after the next process restart/read.
 * The mutation queue prevents a rotation rewrite from racing a user/API-key update through
 * the shared `secrets.bin.tmp` path.
 */
async function rotateIfNeeded(): Promise<void> {
  if (!rotationPending || cache === null) return;
  await enqueue(async () => {
    if (!rotationPending || cache === null) return;
    try {
      // Chromium sets `should_reencrypt` when this plaintext was successfully decrypted by a
      // provider other than the one now selected for encryption. Electron forwards that flag and
      // plaintext verbatim, so migration is encrypting the returned plaintext with the current
      // provider. Calling decrypt on the old ciphertext again cannot change which provider sealed
      // those bytes and would never perform the requested rotation.
      await writeAll({ ...cache });
    } catch (err) {
      logWarn(`Stored credentials could not be re-encrypted with the current secure-storage key: ${(err as Error).message}`);
    }
  });
}

/**
 * API keys never contain whitespace or invisible characters, but a copied key can carry one that
 * trim() keeps, such as a soft hyphen (U+00AD) or NEL (U+0085). OpenRouter then reads
 * "Bearer \u00ADsk-…" as "Missing Authentication header" (#577). Removing them when a key is
 * stored and when it is read also heals a key stored before this check existed.
 */
const INVISIBLE_IN_KEYS = /[\s\u0085\u00AD\u180E\u200B-\u200F\u2028-\u202F\u205F-\u2064\u2066-\u206F\uFEFF]/g;
function isApiKey(key: SecretKey): boolean {
  return key === 'openaiApiKey' || key === 'openRouterApiKey' || key === 'customProviderApiKey' || key === 'marks:cliproxyApiKey' || key === 'marks:cliproxyManagementKey' || key.startsWith('setup:') ||
    /^slots\/[23]\/profiles\/[a-zA-Z0-9._:-]+\/setup\/openai-api-key$/.test(key);
}
export function cleanApiKey(value: string): string {
  return value.replace(INVISIBLE_IN_KEYS, '');
}

export async function getSecret(key: SecretKey): Promise<string | null> {
  const all = await readAll();
  const stored = all[key];
  await rotateIfNeeded();
  const value = stored && isApiKey(key) ? cleanApiKey(stored) : stored;
  return value && value.length > 0 ? value : null;
}

export async function hasSecret(key: SecretKey): Promise<boolean> {
  return (await getSecret(key)) !== null;
}

export function setSecret(key: SecretKey, value: string): Promise<void> {
  return enqueue(async () => {
    if (!(await isEncryptionAvailable())) {
      throw new Error('Secure OS credential storage is unavailable, so the key was not saved');
    }
    // Read inside the queue, so this composes from the latest committed state rather
    // than from a snapshot taken before the call ahead of it finished.
    const current = await readAll();
    // `readAll()` deliberately degrades to an empty *view* for startup/status callers while
    // Keychain/Secret Service is unavailable. A mutation must never compose from that view:
    // if the read did not establish an authoritative cache, writing it would replace real
    // encrypted credentials with a partial/empty blob after a transient unlock race.
    if (cache === null) throw new Error(unreadable ? UNREADABLE : UNAVAILABLE);
    const all = { ...current };
    const trimmed = isApiKey(key) ? cleanApiKey(value) : value.trim();
    if (trimmed === '') {
      delete all[key];
    } else {
      all[key] = trimmed;
    }
    await writeAll(all);
  });
}

/** CEO-approved Setup write. The callback runs inside the serialized secret write,
 * after decryption AND encryption, immediately before publishing ciphertext. */
export function setSecretWithFence(key: SecretKey, value: string, assertCurrent: () => void): Promise<void> {
  return enqueue(async () => {
    assertCurrent();
    if (!(await isEncryptionAvailable())) throw new Error(UNAVAILABLE);
    const current = await readAll();
    if (cache === null) throw new Error(unreadable ? UNREADABLE : UNAVAILABLE);
    assertCurrent();
    const all = { ...current };
    const cleaned = isApiKey(key) ? cleanApiKey(value) : value.trim();
    if (cleaned) all[key] = cleaned;
    else delete all[key];
    await writeAll(all, assertCurrent);
  });
}

/** Retire one slot's encrypted entries atomically; never touch other slots or legacy SMTP/API keys. */
export function clearSlotSecretsWithFence(slot: 2 | 3, assertCurrent: () => void): Promise<void> {
  return enqueue(async () => {
    assertCurrent();
    if (!(await isEncryptionAvailable())) throw new Error(UNAVAILABLE);
    const current = await readAll();
    if (cache === null) throw new Error(unreadable ? UNREADABLE : UNAVAILABLE);
    assertCurrent();
    const prefix = `slots/${slot}/profiles/`;
    const remaining = Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith(prefix)));
    await writeAll(remaining, assertCurrent);
  });
}

/**
 * The saved values whose keys `wanted` accepts, for a settings backup. Unlike `getSecret` it never
 * answers with an empty view: storage that is unavailable or unreadable is an error, so a backup
 * that asked for keys cannot quietly come out without them.
 */
export async function readSecretsFor(wanted: (key: string) => boolean): Promise<Record<string, string>> {
  const all = await readAll();
  await rotateIfNeeded();
  if (cache === null) throw new Error(unreadable ? 'The saved keys could not be read' : 'Secure OS credential storage is unavailable');
  return Object.fromEntries(Object.entries(all).filter(([key, value]) => wanted(key) && value.length > 0)
    .map(([key, value]) => [key, isApiKey(key as SecretKey) ? cleanApiKey(value) : value]));
}

/** Several keys in one write, as a settings backup brings them; all are saved or none is. */
export function setSecrets(values: Partial<Record<SecretKey, string>>): Promise<void> {
  return enqueue(async () => {
    if (!(await isEncryptionAvailable())) throw new Error(UNAVAILABLE);
    const current = await readAll();
    if (cache === null) throw new Error(unreadable ? UNREADABLE : UNAVAILABLE);
    const all = { ...current };
    for (const [key, value] of Object.entries(values) as Array<[SecretKey, string]>) {
      const trimmed = isApiKey(key) ? cleanApiKey(value) : value.trim();
      if (trimmed) all[key] = trimmed;
    }
    await writeAll(all);
  });
}

export function clearSecret(key: SecretKey): Promise<void> {
  return setSecret(key, '');
}

export function deleteAllSecrets(): Promise<void> {
  return enqueue(async () => {
    // Invalidate first, before touching disk. A decrypt may already hold the old ciphertext in
    // memory and can complete after rm(); its generation check above then returns the new empty
    // view instead of resurrecting the deleted credentials into cache.
    loadGeneration += 1;
    stopBootRetry();
    rotationPending = false;
    setCache(null);
    try {
      await fs.rm(secretsPath, { force: true });
      setCache({});
      unreadable = false;
    } catch (err) {
      logError(`Could not remove stored credentials: ${(err as Error).message}`);
      throw err;
    }
  });
}

/**
 * The way out of an unreadable file, taken only when the person asks for it: the file is renamed
 * and kept, and the store starts empty. Returns the backup's name, or null when the file could
 * be read after all (a keychain that was only locked) and nothing was changed.
 */
export function setAsideUnreadableSecrets(now: Date = new Date()): Promise<string | null> {
  return enqueue(async () => {
    if (!(await isEncryptionAvailable())) throw new Error('Secure OS credential storage is unavailable, so nothing was changed');
    if (cache === null) await readAll();
    if (cache !== null || (!unreadable && !keyringPending)) return null;
    if (keyringPending && retryStartedAt !== null && Date.now() - retryStartedAt < BOOT_RETRY_WINDOW_MS)
      throw new Error('The system keyring may still be starting. The encrypted file was not changed.');
    const stamp = now.toISOString().replace(/[^0-9]/g, '');
    const name = `secrets.unreadable-${stamp.slice(0, 8)}-${stamp.slice(8, 14)}-${stamp.slice(14, 17)}.bin`;
    // A decrypt still under way must not publish the old file's contents afterwards.
    loadGeneration += 1;
    stopBootRetry();
    rotationPending = false;
    // Exclusive backup creation: never overwrite a prior preserved ciphertext.
    await fs.link(secretsPath, path.join(path.dirname(secretsPath), name));
    await fs.unlink(secretsPath);
    setCache({});
    unreadable = false;
    logWarn(`Stored credentials could not be read; at the user's request the file was set aside as ${name}`);
    return name;
  });
}

/** Test seam: forgets the decrypted blob so the next read comes from disk. */
export function resetSecretsCacheForTests(): void {
  loadGeneration += 1;
  stopBootRetry();
  unreadable = false;
  setCache(null);
  rotationPending = false;
  loadInFlight = null;
}
