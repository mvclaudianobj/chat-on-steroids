/**
 * Restoring a backup over the app's data folder, as safely as a file operation can be.
 *
 * Order: read the whole archive and compare every sha256 with its manifest; show the person what
 * will happen and wait for their yes (the caller's `confirm`, a native dialog); unpack to a staging
 * folder inside the data folder, hashing again; make a safety backup of the CURRENT state (the
 * undo); then swap files in with a journal, so any failure puts every file back. Nothing is ever
 * written outside the data folder: entries must be plain files with clean relative paths, are
 * created exclusively (never through an existing link), and every parent directory is checked not
 * to be a link before a file is moved into it. Vault files are moved as bytes, never read.
 */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  BACKUP_FORMAT_VERSION, DATA_PREFIX, VAULT_FILES, applyRetention, collectFiles, compareVersions, createBackup, isBackupName, isExcluded, isPreservedSecret,
  verifyBackup, type BackupManifest
} from './data-backup.js';
import { readTarGz, safeRelativePath, TarError } from './data-backup-tar.js';
import { relocateBackupProfilePaths } from './data-backup-profile-paths.js';

export type RestoreErrorCode = 'bad-name' | 'not-found' | 'verify-failed' | 'newer-format' | 'unsafe-target' | 'safety-backup-failed' | 'apply-failed';
export class RestoreError extends Error {
  constructor(readonly code: RestoreErrorCode, message: string, readonly problems: string[] = []) {
    super(message);
    this.name = 'RestoreError';
  }
}

export interface RestorePreview {
  name: string;
  createdAt: string;
  appVersion: string;
  currentVersion: string;
  /** The backup was made by a newer, older or the same app version. */
  versionRelation: 'newer' | 'older' | 'same';
  fileCount: number;
  hasVault: boolean;
  /** Both vault files are in this backup, so they are restored together. */
  vaultComplete: boolean;
}

export interface RestoreResult {
  restored: boolean;
  preview: RestorePreview;
  /** Name of the safety copy of the state before the restore (the undo), when one was made. */
  safetyBackup: string | null;
}

export interface RestoreOptions {
  userData: string;
  folder: string;
  name: string;
  appVersion: string;
  now: Date;
  /** Asks the person. Called once, after the archive passed its checks and before anything changes. */
  confirm: (preview: RestorePreview) => Promise<boolean>;
}

function previewOf(manifest: BackupManifest, name: string, currentVersion: string): RestorePreview {
  const paths = new Set(manifest.files.map(file => file.path));
  const present = VAULT_FILES.filter(file => paths.has(file));
  const relation = compareVersions(manifest.appVersion, currentVersion);
  return { name, createdAt: manifest.createdAt, appVersion: manifest.appVersion, currentVersion, versionRelation: relation > 0 ? 'newer' : relation < 0 ? 'older' : 'same',
    fileCount: manifest.files.length, hasVault: present.length > 0 || manifest.files.some(file => isPreservedSecret(file.path)),
    vaultComplete: present.length === VAULT_FILES.length };
}

/** Checks a backup and describes what restoring it would do. Changes nothing. */
export async function previewRestore(folder: string, name: string, currentVersion: string): Promise<{ preview: RestorePreview; manifest: BackupManifest }> {
  if (!isBackupName(name)) throw new RestoreError('bad-name', 'Not a backup of this app.');
  const file = path.join(folder, name);
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile()) throw new RestoreError('not-found', 'That backup is no longer there.');
  const checked = await verifyBackup(file);
  if (checked.problems.includes('newer-format')) throw new RestoreError('newer-format', 'This backup was made by a newer version of the app and cannot be read by this one.', checked.problems);
  if (!checked.ok || !checked.manifest) throw new RestoreError('verify-failed', 'This backup is damaged or was changed, so it was not restored.', checked.problems);
  if (checked.manifest.formatVersion > BACKUP_FORMAT_VERSION) throw new RestoreError('newer-format', 'This backup was made by a newer version of the app and cannot be read by this one.');
  return { preview: previewOf(checked.manifest, name, currentVersion), manifest: checked.manifest };
}

/** Every existing ancestor of `target` below `root` must be a real directory, not a link. */
async function assertPlainParents(root: string, target: string): Promise<void> {
  const relative = path.relative(root, path.dirname(target));
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new RestoreError('unsafe-target', 'A file would land outside the data folder.');
  let current = root;
  for (const part of relative ? relative.split(path.sep) : []) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(() => null);
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new RestoreError('unsafe-target', 'A folder inside the data folder is a link, so nothing was restored.');
  }
}

const join = (root: string, rel: string) => path.join(root, ...rel.split('/'));

async function unpack(file: string, manifest: BackupManifest, staging: string): Promise<Set<string>> {
  const expected = new Map(manifest.files.filter(item => !isExcluded(item.path)).map(item => [item.path, item]));
  const extracted = new Set<string>();
  let manifestSeen = false;
  await readTarGz(file, async entry => {
    if (entry.name === 'manifest.json') {
      if (manifestSeen || entry.size > 64 * 1024 * 1024) throw new RestoreError('verify-failed', 'The backup manifest changed after confirmation.');
      const chunks: Buffer[] = [];
      for await (const chunk of entry.chunks) chunks.push(chunk);
      let value: unknown;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw new RestoreError('verify-failed', 'The backup manifest changed after confirmation.'); }
      if (JSON.stringify(value) !== JSON.stringify(manifest))
        throw new RestoreError('verify-failed', 'The backup manifest changed after confirmation.');
      manifestSeen = true;
      return;
    }
    if (!entry.name.startsWith(DATA_PREFIX)) throw new RestoreError('verify-failed', 'Unexpected backup archive entry.');
    const rel = entry.name.slice(DATA_PREFIX.length);
    if (isExcluded(rel)) {
      // Older archives can list machine-specific helpers. Validate their bytes
      // as part of the approved manifest, but never restore them.
      const declared = manifest.files.find(item => item.path === rel);
      if (!declared || entry.size !== declared.size) throw new RestoreError('verify-failed', 'Backup entries changed after confirmation.');
      const hash = createHash('sha256');
      for await (const chunk of entry.chunks) hash.update(chunk);
      if (hash.digest('hex') !== declared.sha256) throw new RestoreError('verify-failed', 'An excluded backup entry changed after confirmation.');
      return;
    }
    const item = expected.get(rel);
    if (!item || !safeRelativePath(rel) || isExcluded(rel) || extracted.has(rel) || entry.size !== item.size)
      throw new RestoreError('verify-failed', 'The backup entries changed after confirmation.', ['missing-or-unexpected-file']);
    const target = join(staging, rel);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const handle = await fs.open(target, 'wx', entry.mode & 0o100 ? 0o700 : 0o600);
    const hash = createHash('sha256');
    try {
      for await (const chunk of entry.chunks) { hash.update(chunk); await handle.write(chunk); }
      await handle.sync();
    } finally { await handle.close(); }
    if (hash.digest('hex') !== item.sha256) throw new RestoreError('verify-failed', 'This backup changed while it was being restored, so nothing was changed.', ['hash-mismatch']);
    extracted.add(rel);
  });
  if (!manifestSeen || extracted.size !== expected.size || [...expected.keys()].some(rel => !extracted.has(rel)))
    throw new RestoreError('verify-failed', 'The backup was changed or files were missing after confirmation.', ['missing-file']);
  return extracted;
}

interface Journal { rel: string; movedOld: boolean; placed: boolean }

async function swapIn(userData: string, staging: string, oldDir: string, staged: Set<string>, skip: string[]): Promise<void> {
  // The archive has only SQLite database snapshots, so existing -wal/-shm/
  // -journal files must be retired in the SAME journal as the main database.
  // Including orphaned auxiliaries also prevents them applying to a newly
  // created database after cold start. Undo moves every original one back.
  const current = new Set(await collectFiles(userData, skip, true));
  const all = [...new Set([...current, ...staged])].sort();
  const journal: Journal[] = [];
  const undo = async (): Promise<string[]> => {
    const errors: string[] = [];
    for (const step of journal.reverse()) {
      const target = join(userData, step.rel);
      try {
        if (step.placed) await fs.rm(target, { force: true });
        if (step.movedOld) {
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.rename(join(oldDir, step.rel), target);
        }
      } catch {
        // Never delete oldDir: the original may now exist only in that directory.
        errors.push(step.rel);
      }
    }
    return errors;
  };
  try {
    for (const rel of all) {
      const target = join(userData, rel);
      await assertPlainParents(userData, target);
      const step: Journal = { rel, movedOld: false, placed: false };
      journal.push(step);
      const existing = await fs.lstat(target).catch(() => null);
      if (existing) {
        if (!existing.isFile() || existing.isSymbolicLink()) {
          if (staged.has(rel)) throw new RestoreError('unsafe-target', 'Something that is not a plain file is where a backed-up file belongs, so nothing was restored.');
        } else {
          await fs.mkdir(path.dirname(join(oldDir, rel)), { recursive: true, mode: 0o700 });
          await fs.rename(target, join(oldDir, rel));
          step.movedOld = true;
        }
      }
      if (staged.has(rel)) {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.rename(join(staging, rel), target);
        step.placed = true;
      }
    }
    // Folders left empty by files that are gone from the restored state.
    for (const step of journal) {
      if (!step.movedOld || step.placed) continue;
      for (let dir = path.dirname(join(userData, step.rel)); dir !== userData && dir.startsWith(userData); dir = path.dirname(dir)) {
        if (!(await fs.rmdir(dir).then(() => true, () => false))) break;
      }
    }
  } catch (error) {
    const failures = await undo();
    if (failures.length) throw new RestoreError('apply-failed',
      'The rollback did not finish. Original files were preserved in the .restore-old folder; do not restart until they are recovered.',
      ['rollback-incomplete', ...failures]);
    throw error instanceof RestoreError ? error : new RestoreError('apply-failed', 'The restore could not finish; your data was put back as it was.');
  }
}

/** Restores one backup. Returns `restored: false` when the person declines; throws RestoreError when something is wrong. */
export async function restoreBackup(options: RestoreOptions): Promise<RestoreResult> {
  const { userData, folder, name, appVersion, now, confirm } = options;
  const { preview, manifest } = await previewRestore(folder, name, appVersion);
  if (!(await confirm(preview))) return { restored: false, preview, safetyBackup: null };
  // The native dialog can stay open while the file on disk is replaced with a
  // different, internally valid archive. Consent applies to THIS manifest.
  const archiveStat = await fs.lstat(path.join(folder, name)).catch(() => null);
  if (!archiveStat?.isFile() || archiveStat.isSymbolicLink())
    throw new RestoreError('verify-failed', 'The confirmed archive was replaced.');
  const checked = await verifyBackup(path.join(folder, name));
  if (!checked.ok || JSON.stringify(checked.manifest) !== JSON.stringify(manifest))
    throw new RestoreError('verify-failed', 'The backup changed after confirmation, so nothing was restored.', checked.problems);

  const id = randomBytes(6).toString('hex');
  const staging = path.join(userData, `.restore-staging-${id}`);
  const oldDir = path.join(userData, `.restore-old-${id}`);
  let preserveOriginals = false;
  const cleanup = async () => {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (!preserveOriginals) await fs.rm(oldDir, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    await fs.mkdir(staging, { recursive: true, mode: 0o700 });
    let staged: Set<string>;
    try {
      staged = await unpack(path.join(folder, name), manifest, staging);
      await relocateBackupProfilePaths(staging, staged, manifest.sourceUserData, userData);
    }
    catch (error) {
      if (error instanceof RestoreError) throw error;
      throw new RestoreError('verify-failed', error instanceof TarError ? error.message : 'This backup could not be read, so nothing was changed.');
    }
    // The undo: a full backup of what is there now, before anything moves.
    let safetyBackup: string;
    try {
      const safety = await createBackup({ userData, folder, appVersion, now, kind: 'prerestore' });
      safetyBackup = safety.name;
    } catch {
      throw new RestoreError('safety-backup-failed', 'A safety copy of your current data could not be made, so nothing was restored.');
    }
    try { await swapIn(userData, staging, oldDir, staged, [folder, staging, oldDir]); }
    catch (error) {
      preserveOriginals = error instanceof RestoreError && error.problems.includes('rollback-incomplete');
      throw error;
    }
    await applyRetention(folder, 3, ['prerestore']).catch(() => undefined);
    return { restored: true, preview, safetyBackup };
  } finally {
    await cleanup();
  }
}
