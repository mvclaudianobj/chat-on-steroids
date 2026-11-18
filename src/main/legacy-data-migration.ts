/**
 * One-time profile migration. Only the main process calls this, before opening any app data.
 * Approval is a native Electron dialog; neither IPC, MCP nor the control API exposes it.
 *
 * The original tree is never written. A separate, resumable staging tree is verified against
 * per-file SHA-256 and then atomically renamed into place. An existing ChatMarks tree is moved
 * to a sibling safety directory, retained permanently for a human decision. A failed rollback
 * retains that directory even when the filesystem refuses to put it back.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const LEGACY_PROFILE_NAME = 'chat-on-steroids';
/** Historical productName used by packaged Windows builds before the package-name slug. */
export const LEGACY_PRODUCT_PROFILE_NAME = 'Chat On Steroids';
export const CHATMARKS_PROFILE_NAME = 'chatmarks';
export const LEGACY_PROFILE_NAMES = [LEGACY_PROFILE_NAME, LEGACY_PRODUCT_PROFILE_NAME] as const;
const WORK_NAME = '.chatmarks-profile-migration';
const MAX_FILES = 200_000;
const MAX_BYTES = 32 * 1024 * 1024 * 1024;
const COPY_BUFFER_SIZE = 64 * 1024;
const EXCLUDED_TOP = new Set([
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'GrShaderCache', 'ShaderCache',
  'Crashpad', 'Crash Reports', 'logs', 'app.log', 'app.log.crash',
  'SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile',
  'extension', 'updates', 'temp', 'tmp'
]);
// Old safeStorage ciphertext may be tied to the previous product's OS keyring. Copy it
// byte-for-byte for recovery/audit, but never load it as the new app's active secrets.bin.
// The NEW profile must establish its own OS-backed slot when the human uses Vault Recover.
const destinationRel = (sourceRel: string): string =>
  sourceRel === 'secrets.bin' ? 'secrets.legacy-encrypted.bin' : sourceRel;

interface FileEntry { rel: string; bytes: number; sha256: string; link?: string }
interface MigrationState {
  version: 1;
  phase: 'staging' | 'swapping' | 'done';
  /** Exact recognized source directory; absent only in migration journals written by older builds. */
  sourceName?: typeof LEGACY_PROFILE_NAMES[number];
  sourceDigest: string;
  files: FileEntry[];
  archive: string | null;
  hadCurrent: boolean;
  /** Hash inventory of the prior ChatMarks profile, including its distinct vault. */
  previousFiles: FileEntry[] | null;
}
export interface MigrationNotice {
  sourceName: typeof LEGACY_PROFILE_NAMES[number];
  destinationExists: boolean;
  destinationHasData: boolean;
  interrupted: boolean;
  archive: string;
}
export interface MigrationOptions {
  appData: string;
  confirm: (notice: MigrationNotice) => Promise<boolean>;
  /** Synthetic failure injection only, never wired in the Electron entrypoint. */
  testHook?: (point: 'copied-file' | 'archived-current' | 'installed-new') => Promise<void>;
}
export type MigrationOutcome = 'nothing-to-migrate' | 'declined' | 'migrated' | 'already-migrated';

const safeRel = (rel: string): boolean => rel.length > 0 && rel.length <= 4096 &&
  !rel.includes('\\') && !rel.includes('\0') &&
  rel.split('/').every(part => part.length > 0 && part !== '.' && part !== '..' && !part.includes(':'));
const within = (root: string, rel: string): string => {
  if (!safeRel(rel)) throw Error('Unsafe migration path');
  const candidate = path.resolve(root, ...rel.split('/'));
  if (!candidate.startsWith(path.resolve(root) + path.sep)) throw Error('Unsafe migration path');
  return candidate;
};

async function plainDirectory(dir: string, optional = false): Promise<boolean> {
  const stat = await fs.lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) {
    if (optional) return false;
    throw Error('Migration folder is missing');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Migration refuses linked or non-directory profile');
  return true;
}

async function legacyProfileNames(parent: string): Promise<(typeof LEGACY_PROFILE_NAMES[number])[]> {
  const found: (typeof LEGACY_PROFILE_NAMES[number])[] = [];
  for (const name of LEGACY_PROFILE_NAMES)
    if (await plainDirectory(path.join(parent, name), true)) found.push(name);
  return found;
}

async function hashFile(file: string): Promise<{ bytes: number; sha256: string }> {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Error('Migration refuses special files');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(COPY_BUFFER_SIZE);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      bytes += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    if (bytes !== stat.size) throw Error('Source changed during migration');
    return { bytes, sha256: hash.digest('hex') };
  } finally { await handle.close(); }
}

/** Only relative links whose resolved target stays inside this profile are portable. */
async function internalLink(root: string, file: string): Promise<string> {
  const link = await fs.readlink(file);
  if (!link || path.isAbsolute(link) || link.includes('\0')) throw Error('Migration refuses external symbolic links');
  const target = path.resolve(path.dirname(file), link);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw Error('Migration refuses external symbolic links');
  const actual = await fs.realpath(file);
  if (!actual.startsWith(path.resolve(root) + path.sep)) throw Error('Migration refuses external symbolic links');
  const stat = await fs.stat(file);
  if (!stat.isFile() && !stat.isDirectory()) throw Error('Migration refuses symbolic links to special files');
  return link;
}

function rebaseConfig(value: unknown, oldRoot: string, newRoot: string): unknown {
  if (typeof value === 'string') {
    const old = path.resolve(oldRoot);
    return value === old ? newRoot : value.startsWith(old + path.sep)
      ? newRoot + value.slice(old.length) : value;
  }
  if (Array.isArray(value)) return value.map(item => rebaseConfig(item, oldRoot, newRoot));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rebaseConfig(item, oldRoot, newRoot)]));
  return value;
}

async function projectedConfig(file: string, oldRoot: string, newRoot: string): Promise<Buffer> {
  const original = await fs.readFile(file);
  if (original.length > 8 * 1024 * 1024) throw Error('Migration config is too large to rewrite safely');
  let value: unknown;
  try { value = JSON.parse(original.toString('utf8')); }
  catch { return original; } // Preserve unreadable legacy settings for the normal config recovery owner.
  if (!value || typeof value !== 'object' || Array.isArray(value)) return original;
  const mapped = rebaseConfig(value, oldRoot, newRoot);
  if (JSON.stringify(mapped) === JSON.stringify(value)) return original;
  return Buffer.from(JSON.stringify(mapped, null, 2) + '\n');
}

async function projectedEntry(file: FileEntry, sourceRoot: string, targetRoot: string): Promise<FileEntry> {
  if (file.rel !== 'config.json') return { ...file, rel: destinationRel(file.rel) };
  const transformed = await projectedConfig(within(sourceRoot, file.rel), sourceRoot, targetRoot);
  return { rel: file.rel, bytes: transformed.length, sha256: createHash('sha256').update(transformed).digest('hex') };
}

async function filesIn(root: string, excluded = false): Promise<FileEntry[]> {
  const files: FileEntry[] = [];
  let total = 0;
  const visit = async (dir: string, prefix: string): Promise<void> => {
    for (const name of (await fs.readdir(dir)).sort()) {
      if (excluded && !prefix && EXCLUDED_TOP.has(name)) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      const file = within(root, rel);
      const stat = await fs.lstat(file);
      if (stat.isSymbolicLink()) {
        const link = await internalLink(root, file);
        files.push({ rel, bytes: 0, sha256: createHash('sha256').update(link).digest('hex'), link });
      }
      else if (stat.isDirectory()) await visit(file, rel);
      else if (stat.isFile()) {
        const hashed = await hashFile(file);
        total += hashed.bytes;
        if (files.length >= MAX_FILES || total > MAX_BYTES) throw Error('Migration exceeds safety limits');
        files.push({ rel, ...hashed });
      } else throw Error('Migration refuses special files');
    }
  };
  await visit(root, '');
  return files;
}

function inventoryDigest(files: FileEntry[]): string {
  return createHash('sha256').update(JSON.stringify(files)).digest('hex');
}
const equals = (a: FileEntry, b: FileEntry): boolean =>
  a.rel === b.rel && a.bytes === b.bytes && a.sha256 === b.sha256 && a.link === b.link;

/**
 * Staging renames the old OS-key ciphertext to an inert filename. The existing
 * ChatMarks profile and its safety archive NEVER use that projection: they may
 * contain a distinct, still-active secrets.bin and vault.
 */
async function verifyTree(root: string, files: FileEntry[], layout: 'staging' | 'original', sourceName = LEGACY_PROFILE_NAME): Promise<void> {
  await plainDirectory(root);
  const present = await filesIn(root);
  const parent = path.basename(root) === 'staging' ? path.dirname(path.dirname(root)) : path.dirname(root);
  const expected = await Promise.all(files.map(file => layout === 'staging'
    ? projectedEntry(file, path.join(parent, sourceName), path.join(parent, CHATMARKS_PROFILE_NAME))
    : file));
  expected.sort((a, b) => a.rel.localeCompare(b.rel));
  const sortedPresent = present.sort((a, b) => a.rel.localeCompare(b.rel));
  if (sortedPresent.length !== expected.length || sortedPresent.some((file, i) => !equals(file, expected[i]!)))
    throw Error(layout === 'staging'
      ? 'Migration staged data differs from the source inventory'
      : 'Existing ChatMarks data differs from its protected inventory');
}

async function ensurePlainParents(root: string, rel: string): Promise<string> {
  const target = within(root, rel);
  let dir = root;
  for (const part of rel.split('/').slice(0, -1)) {
    dir = path.join(dir, part);
    if (!(await plainDirectory(dir, true))) await fs.mkdir(dir, { mode: 0o700 });
  }
  return target;
}

async function copyChecked(source: string, target: string, expected: FileEntry, work: string): Promise<void> {
  const original = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  // An interrupted write remains outside staging. Only complete, hash-checked files
  // enter the staged tree; the next launch may copy the incomplete file again.
  const temporary = path.join(work, `copy-${randomUUID()}.partial`);
  let output: import('node:fs/promises').FileHandle | null = null;
  try {
    const before = await original.stat();
    if (!before.isFile() || before.size !== expected.bytes) throw Error('Migration source changed');
    output = await fs.open(temporary, 'wx', 0o600);
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(COPY_BUFFER_SIZE);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await original.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      let written = 0;
      while (written < bytesRead) {
        const next = await output.write(buffer, written, bytesRead - written);
        if (!next.bytesWritten) throw Error('Migration copy did not advance');
        written += next.bytesWritten;
      }
      bytes += bytesRead;
    }
    if (bytes !== expected.bytes || hash.digest('hex') !== expected.sha256) throw Error('Migration source changed while copying');
    // Restrict copied files to the current user while retaining an executable's
    // owner-execute bit (installed plugin helpers may require it).
    await output.chmod(before.mode & 0o111 ? 0o700 : 0o600);
    await output.utimes(before.atime, before.mtime);
    await output.sync();
    await output.close(); output = null;
    const after = await original.stat();
    if (after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw Error('Migration source changed while copying');
    await fs.rename(temporary, target);
  } finally {
    await output?.close().catch(() => undefined);
    await original.close();
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function storeState(root: string, state: MigrationState): Promise<void> {
  const file = path.join(root, 'state.json');
  const temporary = path.join(root, `state.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }).catch(() => undefined); }
}
async function clearInterruptedCopies(work: string): Promise<void> {
  for (const name of await fs.readdir(work)) {
    if (!/^copy-[a-f0-9-]{36}\.partial$/.test(name)) continue;
    const file = path.join(work, name);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Unsafe interrupted migration copy');
    await fs.rm(file);
  }
}
async function loadState(root: string): Promise<MigrationState | null> {
  const file = path.join(root, 'state.json');
  let raw: string;
  try {
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try { raw = await handle.readFile('utf8'); } finally { await handle.close(); }
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const state: unknown = JSON.parse(raw);
  if (!state || typeof state !== 'object') throw Error('Invalid migration state');
  const value = state as MigrationState;
  if (value.version !== 1 || !['staging', 'swapping', 'done'].includes(value.phase) ||
    (value.sourceName !== undefined && !LEGACY_PROFILE_NAMES.includes(value.sourceName)) ||
    !/^[a-f0-9]{64}$/.test(value.sourceDigest) || !Array.isArray(value.files) ||
    value.files.length > MAX_FILES || typeof value.hadCurrent !== 'boolean' ||
    !(value.previousFiles === null || (Array.isArray(value.previousFiles) &&
      value.previousFiles.length <= MAX_FILES &&
      value.previousFiles.every(file => safeRel(file.rel) && Number.isSafeInteger(file.bytes) && file.bytes >= 0 &&
        /^[a-f0-9]{64}$/.test(file.sha256) && (file.link === undefined || typeof file.link === 'string')))) ||
    (value.archive !== null && (typeof value.archive !== 'string' ||
      !/^chatmarks\.before-migration-[a-f0-9-]{36}$/.test(value.archive))) ||
    value.files.some(file => !safeRel(file.rel) || !Number.isSafeInteger(file.bytes) || file.bytes < 0 ||
      !/^[a-f0-9]{64}$/.test(file.sha256) || (file.link !== undefined &&
      (typeof file.link !== 'string' || !file.link || path.isAbsolute(file.link)))) || inventoryDigest(value.files) !== value.sourceDigest)
    throw Error('Invalid migration state; existing data was not touched');
  return value;
}

/** The caller must have acquired the application's single-instance lock already. */
export async function migrateLegacyData(options: MigrationOptions): Promise<MigrationOutcome> {
  const parent = path.resolve(options.appData);
  await plainDirectory(parent);
  const current = path.join(parent, CHATMARKS_PROFILE_NAME);
  const work = path.join(parent, WORK_NAME);
  const staging = path.join(work, 'staging');
  const workExists = await plainDirectory(work, true);
  let state = workExists ? await loadState(work) : null;
  const currentExists = await plainDirectory(current, true);
  if (state?.phase === 'done') {
    if (!currentExists) throw Error('Migrated profile is missing; manual recovery required');
    return 'already-migrated';
  }
  const foundLegacyNames = await legacyProfileNames(parent);
  if (foundLegacyNames.length > 1)
    throw Error('Multiple recognized legacy profiles exist; migration was not started');
  const sourceName = state?.sourceName ?? foundLegacyNames[0] ?? LEGACY_PROFILE_NAME;
  if (state?.sourceName && foundLegacyNames[0] !== state.sourceName)
    throw Error('The legacy profile selected by the interrupted migration is missing or changed; migration was not started');
  if (!foundLegacyNames.length) {
    if (state) throw Error('Legacy profile is missing during an interrupted migration; manual review required');
    return 'nothing-to-migrate';
  }
  const legacy = path.join(parent, sourceName);

  const archive = state?.archive ?? `chatmarks.before-migration-${randomUUID()}`;
  const archived = path.join(parent, archive);
  const stagingExists = state?.phase === 'swapping' ? await plainDirectory(staging, true) : false;
  const archivedExists = state?.phase === 'swapping' ? await plainDirectory(archived, true) : false;
  if (state?.phase === 'swapping' && currentExists && !stagingExists) {
    // The new profile was already installed; a crash occurred before phase=done.
    // Prove that the prior ChatMarks profile still has its own distinct safety archive.
    if (state.hadCurrent) {
      if (!archivedExists || !state.previousFiles)
        throw Error('Missing safety archive; manual reconciliation required');
      await verifyTree(archived, state.previousFiles, 'original');
    } else if (archivedExists) {
      throw Error('Unexpected safety archive; manual reconciliation required');
    }
    await verifyTree(current, state.files, 'staging', sourceName);
    state.phase = 'done';
    await storeState(work, state);
    return 'already-migrated';
  }
  const hasData = currentExists && (await fs.readdir(current)).length > 0;
  if (!(await options.confirm({
    sourceName, destinationExists: currentExists, destinationHasData: hasData,
    interrupted: !!state, archive: archived
  }))) return 'declined';

  // The durable swapping state is written BEFORE the first rename. A crash or
  // EIO/EPERM on that rename leaves BOTH current + staging in place, with no
  // archive. This is a safe retry, not a conflict: reverify the original
  // ChatMarks inventory before resetting to staging and trying the swap again.
  //
  // A crash after archiving but before publishing the staged copy leaves the
  // old ChatMarks profile in its archive. Restore and verify it before retrying.
  if (state?.phase === 'swapping') {
    if (currentExists && stagingExists && !archivedExists && state.hadCurrent) {
      if (!state.previousFiles) throw Error('Missing original profile hashes; manual reconciliation required');
      await verifyTree(current, state.previousFiles, 'original');
    } else if (!currentExists && stagingExists && state.hadCurrent && archivedExists) {
      if (!state.previousFiles) throw Error('Missing safety archive hashes; manual reconciliation required');
      await verifyTree(archived, state.previousFiles, 'original');
      try { await fs.rename(archived, current); }
      catch { throw Error('Could not restore current ChatMarks profile; archived data was preserved'); }
    } else if (!currentExists && stagingExists && !state.hadCurrent && !archivedExists) {
      // No prior profile was present. Only the staged files exist; retry.
    } else {
      throw Error('Interrupted migration needs manual reconciliation; both profiles are preserved');
    }
    state = { ...state, phase: 'staging' };
    await storeState(work, state);
  }

  const sourceFiles = await filesIn(legacy, true);
  if (!sourceFiles.length) {
    if (state) throw Error('Legacy data disappeared during an interrupted migration; manual review required');
    return 'nothing-to-migrate';
  }
  if (sourceFiles.some(file => file.rel === 'secrets.legacy-encrypted.bin') &&
    sourceFiles.some(file => file.rel === 'secrets.bin'))
    throw Error('Legacy encrypted secrets backup name is already occupied; manual review required');
  const digest = inventoryDigest(sourceFiles);
  if (state && state.sourceDigest !== digest)
    throw Error('Legacy data changed during an interrupted migration; manual review required');
  if (!workExists) await fs.mkdir(work, { mode: 0o700 });
  if (!state) {
    state = { version: 1, phase: 'staging', sourceName, sourceDigest: digest, files: sourceFiles, archive,
      hadCurrent: currentExists, previousFiles: null };
    await storeState(work, state);
  }
  await clearInterruptedCopies(work);
  if (!(await plainDirectory(staging, true))) await fs.mkdir(staging, { mode: 0o700 });
  for (const file of sourceFiles) {
    const dest = await ensurePlainParents(staging, destinationRel(file.rel));
    const expected = await projectedEntry(file, legacy, current);
    const existing = await fs.lstat(dest).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (file.link !== undefined) {
      if (existing) {
        if (!existing.isSymbolicLink() || await fs.readlink(dest) !== file.link)
          throw Error('Migration staging link changed unexpectedly');
        continue;
      }
      await fs.symlink(file.link, dest);
      await options.testHook?.('copied-file');
      continue;
    }
    if (existing && (!existing.isFile() || existing.isSymbolicLink()))
      throw Error('Migration staging contains an unsafe entry');
    if (existing && existing.size === expected.bytes &&
      (await hashFile(dest)).sha256 === expected.sha256) continue;
    if (existing) throw Error('Migration staging file changed unexpectedly; manual review required');
    await copyChecked(within(legacy, file.rel), dest, file, work);
    if (file.rel === 'config.json' && expected.sha256 !== file.sha256) {
      const rewritten = await projectedConfig(within(legacy, file.rel), legacy, current);
      // The source is immutable. Only the staged copy receives rewritten profile paths.
      const sourceNow = await hashFile(within(legacy, file.rel));
      if (sourceNow.sha256 !== file.sha256) throw Error('Migration config changed during rewrite');
      await fs.writeFile(dest, rewritten, { mode: 0o600 });
    }
    await options.testHook?.('copied-file');
  }
  await verifyTree(staging, sourceFiles, 'staging', sourceName);
  const latest = await filesIn(legacy, true);
  if (latest.length !== sourceFiles.length || latest.some((file, i) => !equals(file, sourceFiles[i]!)))
    throw Error('Migration source changed; no data was replaced');
  if (await plainDirectory(archived, true)) throw Error('Migration backup already exists; no files were replaced');

  const currentFiles = (await plainDirectory(current, true)) ? await filesIn(current) : null;
  if (state.hadCurrent !== (currentFiles !== null))
    throw Error('Chat Marks profile changed during migration; no data was replaced');
  if (state.previousFiles && currentFiles &&
      (currentFiles.length !== state.previousFiles.length ||
        currentFiles.some((file, i) => !equals(file, state.previousFiles![i]!))))
    throw Error('Chat Marks profile changed since the interrupted swap; no data was replaced');
  state.previousFiles = currentFiles;
  state.phase = 'swapping';
  await storeState(work, state);
  let movedCurrent = false;
  try {
    if (await plainDirectory(current, true)) {
      await fs.rename(current, archived);
      movedCurrent = true;
      await verifyTree(archived, currentFiles!, 'original');
    }
    await options.testHook?.('archived-current');
    await fs.rename(staging, current);
    await options.testHook?.('installed-new');
    state.phase = 'done';
    await storeState(work, state);
    return 'migrated';
  } catch (error) {
    // If the new copy is already installed, leave it and its verified archive untouched.
    // A later launch verifies against the persisted inventory before proceeding.
    if (await plainDirectory(current, true)) throw error;
    if (movedCurrent) {
      try { await fs.rename(archived, current); }
      catch { throw Error('Migration rollback failed; original ChatMarks profile remains in the safety archive'); }
    }
    state.phase = 'staging';
    await storeState(work, state);
    throw error;
  }
}

/** Expose a migration proof to the existing plugin storage owner; never read the old files. */
export async function completedLegacyProfileFor(userData: string): Promise<string | null> {
  const parent = path.dirname(path.resolve(userData));
  if (path.basename(userData) !== CHATMARKS_PROFILE_NAME) return null;
  const work = path.join(parent, WORK_NAME);
  if (!(await plainDirectory(work, true))) return null;
  const state = await loadState(work);
  return state?.phase === 'done'
    ? path.join(parent, state.sourceName ?? LEGACY_PROFILE_NAME)
    : null;
}

/** Rebase only paths belonging to the plugin's own installed generation; never external paths. */
export function rebaseMigratedPluginRecord<T extends {
  id: string; directory: string; launch: { command: string; args: string[] }
}>(record: T, oldPlugins: string, newPlugins: string): T {
  if (!/^[0-9a-f-]{36}$/i.test(record.id)) return record;
  const oldPlugin = path.resolve(oldPlugins, record.id);
  const newPlugin = path.resolve(newPlugins, record.id);
  const mapped = (value: string): string => {
    if (!path.isAbsolute(value)) return value;
    const rel = path.relative(oldPlugin, path.resolve(value));
    return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
      ? path.join(newPlugin, rel) : value;
  };
  const directory = mapped(record.directory);
  if (directory === record.directory) return record;
  return {
    ...record, directory,
    launch: { ...record.launch, command: mapped(record.launch.command), args: record.launch.args.map(mapped) }
  };
}
