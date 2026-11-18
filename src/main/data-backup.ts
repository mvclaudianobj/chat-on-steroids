/**
 * Local backup of the app's data folder (Electron `userData`, whichever of the historical folders
 * the app really uses: the caller passes it, nothing here assumes a name).
 *
 * One backup is one `.tar.gz` plus a small `.meta.json` beside it. The archive is written to a
 * `.partial` file in the same folder, checked by reading it back, and only then renamed, so a
 * backup either exists whole or does not exist. Its last entry is `manifest.json`: app version,
 * date and the sha256 of every file. Vault files (`marks-vault.json`, `secrets.bin`
 * and preserved `secrets.unreadable-*.bin`) are copied
 * byte for byte, never opened, parsed or logged. Everything stays on this disk.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readTarGz, safeRelativePath, TarError, TarGzWriter } from './data-backup-tar.js';
import { BackupCaptureChanged, captureConsistentFiles, isSqliteJournal } from './data-backup-capture.js';

export const BACKUP_FORMAT = 'chatmarks-data-backup';
export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_SUBDIR = 'ChatMarks Backups';
export const MANIFEST_NAME = 'manifest.json';
/** Archive entries live under this prefix; the manifest sits at the root. */
export const DATA_PREFIX = 'data/';
export const VAULT_FILES = ['marks-vault.json', 'secrets.bin'] as const;
/** Damaged/foreign-key originals are recoverable evidence, not disposable cache. */
export const isPreservedSecret = (rel: string): boolean =>
  rel === 'secrets.bin' || /^secrets\.unreadable[^/]*$/i.test(rel);
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

export type BackupKind = 'auto' | 'manual' | 'prerestore';
export interface ManifestFile { path: string; size: number; sha256: string; mode: number }
export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  appVersion: string;
  createdAt: string;
  kind: BackupKind;
  platform: string;
  /** Absolute source profile folder, for safe relocation of structured paths on restore. */
  sourceUserData?: string;
  files: ManifestFile[];
  /** Complete per-file snapshots whose source pathname changed during capture. */
  warnings?: { code: 'volatile-file'; path: string }[];
}
export interface BackupMeta {
  /** Archive file name, inside the backup folder. */
  name: string;
  kind: BackupKind;
  createdAt: string;
  appVersion: string | null;
  size: number;
  fileCount: number;
  hasVault: boolean;
  /** true: read back and every hash matched; false: known to be wrong; null: not checked yet. */
  verified: boolean | null;
  volatileFiles?: string[];
}

// Regenerable or machine-specific: web caches, browser profile internals, installed helpers, logs.
const EXCLUDED_TOP = new Set([
  '.pending-data-restore.json',
  'Cache', 'Code Cache', 'GPUCache', 'Crashpad', 'DawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'GrpcShaderCache', 'ShaderCache',
  'blob_storage', 'Service Worker', 'Shared Dictionary', 'component_crx_cache', 'extensions_crx_cache', 'Network', 'Local Storage',
  'IndexedDB', 'Session Storage', 'WebStorage', 'Partitions', 'Dictionaries', 'logs', 'node_modules', 'updates', 'modules', 'runtimes',
  'speech', 'remote-mirrors', 'extension', 'tmp', 'control-api', 'Cookies', 'Cookies-journal', 'Preferences', 'Local State',
  'SharedStorage', 'Trust Tokens', 'Trust Tokens-journal', 'TransportSecurity', 'DIPS', 'DIPS-wal', 'Visited Links', 'Shortcuts',
  'BrowserMetrics', 'BrowserMetrics-spare.pma', 'Singleton', 'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile',
  // Backup preferences are per computer and must survive a restore.
  'data-backup-settings.json',
  // Installation identity is bound to this installation and must never clone through a data restore.
  'cluster-identity.json'
]);
const EXCLUDED_PREFIX = ['brain/engine-mcp'];
const EXCLUDED_SUFFIX = /\.(log|tmp|partial|sock|lock)$|\.log\.\d+$/;

export function isExcluded(rel: string): boolean {
  const parts = rel.split('/');
  if (isPreservedSecret(rel)) return false;
  if (EXCLUDED_TOP.has(parts[0]!) || parts[0]!.startsWith('.restore-')) return true;
  if (parts.includes('node_modules')) return true;
  if (EXCLUDED_PREFIX.some(prefix => rel === prefix || rel.startsWith(`${prefix}/`))) return true;
  return isSqliteJournal(rel) || EXCLUDED_SUFFIX.test(parts[parts.length - 1]!);
}

/**
 * Relative paths of regular files. The archive excludes SQLite WAL/SHM/journals because its
 * database entries are online snapshots. Restoring must ALSO enumerate these live sidecars
 * (including orphaned ones) so the swap journal removes them and undo can put them back.
 */
export async function collectFiles(root: string, skipAbsolute: readonly string[] = [],
  includeSqliteAuxiliaries = false): Promise<string[]> {
  const skip = skipAbsolute.map(item => path.resolve(item));
  const out: string[] = [];
  const walk = async (dir: string, rel: string): Promise<void> => {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT' && rel) return; throw error; }
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const absolute = path.join(dir, entry.name);
      const sqliteAuxiliary = includeSqliteAuxiliaries && isSqliteJournal(childRel)
        && !isExcluded(childRel.replace(/-(?:wal|shm|journal)$/i, ''));
      if (skip.includes(path.resolve(absolute)) || (isExcluded(childRel) && !sqliteAuxiliary) || !safeRelativePath(childRel)) continue;
      // Never leave an old auxiliary link in place: opening the restored DB would
      // follow it, even though the archive itself contains no such entry.
      if (sqliteAuxiliary && !entry.isFile()) throw new Error('A SQLite auxiliary is not a plain file.');
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(absolute, childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  await walk(root, '');
  return out;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');
export function backupFileName(kind: BackupKind, now: Date): string {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
  return `chatmarks-${kind}-${stamp}.tar.gz`;
}
const NAME_PATTERN = /^chatmarks-(auto|manual|prerestore)-\d{8}-\d{6}-\d{3}\.tar\.gz$/;
export const isBackupName = (name: string): boolean => NAME_PATTERN.test(name);
const metaName = (name: string) => `${name}.meta.json`;

/** The folder backups are written to: the chosen one (or the default) plus our own sub-folder, created private. */
export function backupFolder(chosen: string | null | undefined, defaultParent: string): string {
  return path.join(chosen && path.isAbsolute(chosen) ? chosen : defaultParent, BACKUP_SUBDIR);
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory()) throw new Error('The backup folder is not a folder.');
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) await fs.chmod(dir, 0o700);
}

async function writeFileAtomic(target: string, data: string): Promise<void> {
  const temporary = `${target}.partial`;
  try {
    await fs.writeFile(temporary, data, { mode: 0o600, flag: 'w' });
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface CreateBackupOptions {
  userData: string;
  /** Final backup folder (see backupFolder). */
  folder: string;
  appVersion: string;
  now: Date;
  kind: BackupKind;
}

/** Makes one backup from verified per-file snapshots; structural and append-only changes retry the capture. */
export async function createBackup(options: CreateBackupOptions): Promise<BackupMeta> {
  const { userData, folder, appVersion, now, kind } = options;
  await ensurePrivateDir(folder);
  await removeStalePartials(folder);
  const name = backupFileName(kind, now);
  const finalPath = path.join(folder, name);
  const partial = path.join(folder, `${name}.partial`);
  const attempt = async (): Promise<BackupManifest> => {
    const files = await collectFiles(userData, [folder]);
    const captured = await fs.mkdtemp(path.join(folder, '.capture-'));
    try {
      const skipped = new Set<string>();
      const volatile = await captureConsistentFiles(userData, captured, files, () => collectFiles(userData, [folder]), skipped);
      return await packCaptured(files.filter(rel => !skipped.has(rel)), captured, volatile);
    } finally { await fs.rm(captured, { recursive: true, force: true }); }
  };
  const packCaptured = async (files: string[], captured: string, volatile: string[]): Promise<BackupManifest> => {
    const writer = TarGzWriter.open(partial);
    try {
      const manifestFiles: ManifestFile[] = [];
      for (const rel of files) {
        const result = await writer.addFile(DATA_PREFIX + rel, path.join(captured, ...rel.split('/')));
        manifestFiles.push({ path: rel, ...result });
      }
      const manifest: BackupManifest = { format: BACKUP_FORMAT, formatVersion: BACKUP_FORMAT_VERSION, appVersion, createdAt: now.toISOString(), kind, platform: process.platform,
        sourceUserData: path.resolve(userData), files: manifestFiles,
        ...(volatile.length ? { warnings: volatile.map(file => ({ code: 'volatile-file' as const, path: file })) } : {}) };
      await writer.addBuffer(MANIFEST_NAME, Buffer.from(JSON.stringify(manifest), 'utf8'));
      await writer.finish();
      return manifest;
    } catch (error) {
      await writer.abort();
      throw error;
    }
  };
  let manifest: BackupManifest;
  try {
    const maxAttempts = 5;
    for (let index = 0; ; index++) {
      try { manifest = await attempt(); break; }
      catch (error) {
        // Files with changed types, unsafe links, IO errors and corrupted snapshots
        // are not transient ledger edits and must not be converted into retry success.
        if (!(error instanceof BackupCaptureChanged)) throw error;
        // An inode replaced by a link disappears from collectFiles on the next
        // attempt; reject it here rather than accepting a silently smaller archive.
        if (safeRelativePath(error.relativePath)) {
          const source = path.join(userData, ...error.relativePath.split('/'));
          const stat = await fs.lstat(source).catch(failure => {
            if ((failure as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw failure;
          });
          if (stat && (!stat.isFile() || stat.isSymbolicLink()))
            throw new Error(`A backup source changed type: ${error.relativePath}`);
        }
        if (index + 1 >= maxAttempts)
          throw new Error(`Backup capture could not stabilize after ${maxAttempts} attempts; changing file: ${error.relativePath}.`);
        await fs.rm(partial, { force: true }).catch(() => undefined);
        // Brief bounded exponential delay with jitter; all files are enumerated afresh.
        const delay = 20 * (2 ** index) + Math.floor(Math.random() * 20);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    const checked = await verifyBackup(partial);
    if (!checked.ok) throw new Error('The new backup did not pass its own check, so it was discarded.');
    await fs.rename(partial, finalPath);
  } catch (error) {
    await fs.rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
  const stat = await fs.stat(finalPath);
  const meta: BackupMeta = { name, kind, createdAt: manifest.createdAt, appVersion, size: stat.size, fileCount: manifest.files.length,
    hasVault: manifest.files.some(file => file.path === 'marks-vault.json' || isPreservedSecret(file.path)), verified: true,
    ...(manifest.warnings?.length ? { volatileFiles: manifest.warnings.filter(warning => warning.code === 'volatile-file').map(warning => warning.path) } : {}) };
  await writeFileAtomic(path.join(folder, metaName(name)), JSON.stringify(meta));
  return meta;
}

async function removeStalePartials(folder: string): Promise<void> {
  for (const entry of await fs.readdir(folder).catch(() => [] as string[])) {
    if (entry.endsWith('.partial')) await fs.rm(path.join(folder, entry), { force: true }).catch(() => undefined);
  }
}

export interface VerifyResult { ok: boolean; manifest: BackupManifest | null; problems: string[] }

/** Reads a backup end to end and compares every file with the manifest. Opens nothing for writing. */
export async function verifyBackup(file: string): Promise<VerifyResult> {
  const seen = new Map<string, { size: number; sha256: string }>();
  let manifest: BackupManifest | null = null;
  const problems: string[] = [];
  try {
    await readTarGz(file, async entry => {
      const hash = createHash('sha256');
      const parts: Buffer[] = [];
      const isManifest = entry.name === MANIFEST_NAME;
      if (isManifest && entry.size > MAX_MANIFEST_BYTES) throw new TarError('corrupt', 'The manifest is too large.');
      let size = 0;
      for await (const chunk of entry.chunks) { hash.update(chunk); size += chunk.length; if (isManifest) parts.push(chunk); }
      if (isManifest) {
        if (manifest) problems.push('duplicate-manifest');
        manifest = JSON.parse(Buffer.concat(parts).toString('utf8')) as BackupManifest;
      } else if (!entry.name.startsWith(DATA_PREFIX)) problems.push('unexpected-entry');
      else if (seen.has(entry.name.slice(DATA_PREFIX.length))) problems.push('duplicate-file');
      else seen.set(entry.name.slice(DATA_PREFIX.length), { size, sha256: hash.digest('hex') });
    });
  } catch (error) {
    problems.push(error instanceof TarError ? error.code : 'unreadable');
    return { ok: false, manifest, problems };
  }
  const found = manifest as BackupManifest | null;
  if (!found || found.format !== BACKUP_FORMAT || !Array.isArray(found.files)) return { ok: false, manifest: null, problems: [...problems, 'no-manifest'] };
  if (found.warnings !== undefined) {
    const warningPaths = new Set<string>();
    if (!Array.isArray(found.warnings) || found.warnings.some(warning => {
      if (!warning || warning.code !== 'volatile-file' || typeof warning.path !== 'string' ||
          !safeRelativePath(warning.path) || warningPaths.has(warning.path) ||
          !found.files.some(file => file?.path === warning.path)) return true;
      warningPaths.add(warning.path);
      return false;
    })) problems.push('invalid-warnings');
  }
  if (found.formatVersion > BACKUP_FORMAT_VERSION) problems.push('newer-format');
  const listed = new Set<string>();
  for (const item of found.files) {
    if (!item || typeof item.path !== 'string' || !safeRelativePath(item.path)) { problems.push('unsafe-path'); continue; }
    listed.add(item.path);
    const actual = seen.get(item.path);
    if (!actual) problems.push('missing-file');
    else if (actual.size !== item.size || actual.sha256 !== item.sha256) problems.push('hash-mismatch');
  }
  for (const rel of seen.keys()) if (!listed.has(rel)) problems.push('unlisted-file');
  return { ok: problems.length === 0, manifest: found, problems: [...new Set(problems)] };
}

/** Backups in a folder, newest first. Reads only the small sidecar files and stats, never the archives. */
export async function listBackups(folder: string): Promise<BackupMeta[]> {
  const names = await fs.readdir(folder).catch(() => [] as string[]);
  const out: BackupMeta[] = [];
  for (const name of names.filter(isBackupName)) {
    const stat = await fs.lstat(path.join(folder, name)).catch(() => null);
    if (!stat?.isFile()) continue;
    let meta: BackupMeta | null = null;
    try { meta = JSON.parse(await fs.readFile(path.join(folder, metaName(name)), 'utf8')) as BackupMeta; } catch { /* missing or unreadable sidecar */ }
    const valid = meta && meta.name === name && typeof meta.createdAt === 'string';
    if (valid && meta) out.push({ ...meta, size: stat.size, verified: meta.size === stat.size ? meta.verified : false });
    else out.push({ name, kind: NAME_PATTERN.exec(name)![1] as BackupKind, createdAt: new Date(stat.mtimeMs).toISOString(), appVersion: null, size: stat.size, fileCount: 0, hasVault: false, verified: null });
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.name < b.name ? 1 : -1));
}

/** Verifies one listed backup and records the answer beside it. */
export async function verifyListed(folder: string, name: string): Promise<VerifyResult> {
  if (!isBackupName(name)) throw new Error('Not a backup of this app.');
  const result = await verifyBackup(path.join(folder, name));
  const listed = (await listBackups(folder)).find(item => item.name === name);
  if (listed) await writeFileAtomic(path.join(folder, metaName(name)), JSON.stringify({ ...listed, verified: result.ok,
    ...(result.manifest ? { appVersion: result.manifest.appVersion, fileCount: result.manifest.files.length,
      hasVault: result.manifest.files.some(file => (VAULT_FILES as readonly string[]).includes(file.path)) } : {}) })).catch(() => undefined);
  return result;
}

/**
 * Keeps the newest `keep` backups of the given kinds and removes the rest (archive and sidecar).
 * Backups of other kinds, and anything that is not one of ours, are never touched.
 */
export async function applyRetention(folder: string, keep: number, kinds: readonly BackupKind[]): Promise<string[]> {
  const count = Math.max(1, Math.floor(keep));
  const removed: string[] = [];
  const older = (await listBackups(folder)).filter(item => kinds.includes(item.kind)).slice(count);
  for (const item of older) {
    await fs.rm(path.join(folder, item.name), { force: true });
    await fs.rm(path.join(folder, metaName(item.name)), { force: true });
    removed.push(item.name);
  }
  return removed;
}

/** `a.b.c` compared numerically; anything after `+` or `-` is ignored. */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string) => value.split(/[+-]/)[0]!.split('.').map(part => Number.parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return delta < 0 ? -1 : 1;
  }
  return 0;
}
