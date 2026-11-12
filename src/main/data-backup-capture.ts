/**
 * Capture verified per-file snapshots of userData before writing the archive.
 * Regular files are copied to private staging and re-read from the same inode;
 * complete coherent snapshots survive pathname changes with a volatile warning.
 * Append-only ledgers use complete-line prefixes. SQLite uses the online-backup
 * API and integrity check; raw WAL bytes are never copied.
 */
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

export const isSqliteDatabase = (rel: string): boolean => /\.(?:sqlite|sqlite3|db)$/i.test(rel);
export const isSqliteJournal = (rel: string): boolean => /\.(?:sqlite|sqlite3|db)-(?:wal|shm|journal)$/i.test(rel);
/** Only formats whose writer appends records qualify for prefix snapshots. */
export const isAppendOnlyLedger = (rel: string): boolean => /\.(?:jsonl|ndjson|jsonlines)$/i.test(rel);
/** Session summaries are replaced by atomic rename, not appended in place. */
export const isHotSessionMetadata = (rel: string): boolean =>
  /^sessions\/[^/]+\/meta(?:\.backup)?\.json$/.test(rel);

export class BackupCaptureChanged extends Error {
  constructor(readonly relativePath: string, reason = 'A ledger changed during backup') {
    super(`${reason}: ${relativePath}`);
    this.name = 'BackupCaptureChanged';
  }
}

/** Every non-SQLite, non-append file owns its own coherent capture epoch. */
async function captureRegular(source: string, destination: string, rel: string): Promise<boolean> {
  const json = /\.json$/i.test(rel);
  const maxAttempts = 5;
  let changed = false;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let handle: fs.FileHandle;
    try { handle = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt + 1 === maxAttempts) throw error;
      changed = true;
      await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)));
      continue;
    }
    try {
      const before = await handle.stat({ bigint: true });
      const pathname = await fs.lstat(source, { bigint: true });
      if (!before.isFile() || !pathname.isFile() || pathname.isSymbolicLink())
        throw new Error(`A backup source changed type: ${rel}`);
      // An atomic rename between open and lstat is a transient version race,
      // never a reason to follow an unexpected inode or copy a special file.
      if (before.dev !== pathname.dev || before.ino !== pathname.ino) {
        changed = true;
        if (attempt + 1 === maxAttempts) throw new BackupCaptureChanged(rel);
        continue;
      }
      if (before.size < 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER))
        throw new Error(`Invalid backup file size: ${rel}`);
      if (json && (before.size === 0n || before.size > 64n * 1024n * 1024n))
        throw new Error(`Invalid JSON file size: ${rel}`);
      const size = Number(before.size);
      const digest = createHash('sha256');
      const chunks: Buffer[] = [];
      const destinationFile = await fs.open(destination, 'wx', 0o600);
      let incomplete = false;
      try {
        const buffer = Buffer.allocUnsafe(256 * 1024);
        for (let offset = 0; offset < size;) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
          if (!bytesRead) { incomplete = true; break; }
          const piece = Buffer.from(buffer.subarray(0, bytesRead));
          digest.update(piece);
          if (json) chunks.push(piece);
          let written = 0;
          while (written < bytesRead) {
            const result = await destinationFile.write(piece, written, bytesRead - written);
            if (!result.bytesWritten) throw new Error(`Could not write backup snapshot: ${rel}`);
            written += result.bytesWritten;
          }
          offset += bytesRead;
        }
      } finally { await destinationFile.close(); }
      const after = await handle.stat({ bigint: true });
      const complete = !incomplete && before.dev === after.dev && before.ino === after.ino;
      if (!complete) {
        changed = true;
        await fs.rm(destination, { force: true });
        if (attempt + 1 === maxAttempts)
          throw new Error(`Backup capture could not stabilize after ${maxAttempts} attempts; changing file: ${rel}.`);
        await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)));
        continue;
      }
      if (json && rel !== 'marks-vault.json' && !/^secrets(?:\.unreadable[^/]*)?\.json$/i.test(rel)) {
        let value: unknown;
        try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
        catch { throw new Error(`Invalid JSON file during backup: ${rel}`); }
        if (isHotSessionMetadata(rel) && (!value || typeof value !== 'object' || Array.isArray(value) ||
            (value as { id?: unknown }).id !== rel.split('/')[1]))
          throw new Error(`Invalid session metadata JSON: ${rel}`);
      }
      // Second bounded read of the same open inode detects concurrent writes,
      // but a first *coherent* copy remains valid even if newer bytes exist now.
      const check = createHash('sha256');
      const scan = Buffer.allocUnsafe(256 * 1024);
      for (let offset = 0; offset < size;) {
        const { bytesRead } = await handle.read(scan, 0, Math.min(scan.length, size - offset), offset);
        if (!bytesRead) { changed = true; break; }
        check.update(scan.subarray(0, bytesRead));
        offset += bytesRead;
      }
      if (check.digest('hex') !== digest.digest('hex')) {
        changed = true;
        await fs.rm(destination, { force: true });
        if (attempt + 1 === maxAttempts)
          throw new Error(`Backup capture could not stabilize after ${maxAttempts} attempts; changing file: ${rel}.`);
        await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)));
        continue;
      }
      if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) changed = true;
      const finalEntry = await fs.lstat(source, { bigint: true }).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      if (finalEntry && (!finalEntry.isFile() || finalEntry.isSymbolicLink()))
        throw new Error(`A backup source changed type: ${rel}`);
      if (!finalEntry || finalEntry.dev !== before.dev || finalEntry.ino !== before.ino ||
          finalEntry.size !== before.size || finalEntry.mtimeNs !== before.mtimeNs) changed = true;
      // Changed source is a warning, not loss of integrity: staging contains
      // the complete coherent bytes from one opened inode.
      return changed;
    } finally {
      await handle.close();
      if (attempt + 1 < maxAttempts && changed) await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)));
    }
  }
  throw new Error(`Could not capture a complete file: ${rel}`);
}

/** Read exactly the snapshotted byte count. Later appends are not part of this epoch. */
async function prefixDigest(handle: fs.FileHandle, size: number, destination?: string): Promise<string> {
  const digest = createHash('sha256');
  const output = destination ? await fs.open(destination, 'wx', 0o600) : null;
  const buffer = Buffer.allocUnsafe(256 * 1024);
  try {
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (bytesRead === 0) throw new Error('Append-only ledger was truncated during capture');
      const bytes = buffer.subarray(0, bytesRead);
      digest.update(bytes);
      if (output) {
        let written = 0;
        while (written < bytesRead) {
          const result = await output.write(bytes, written, bytesRead - written);
          if (result.bytesWritten === 0) throw new Error('Unable to write ledger snapshot');
          written += result.bytesWritten;
        }
      }
      offset += bytesRead;
    }
  } finally { await output?.close(); }
  return digest.digest('hex');
}

type Prefix = { size: number; dev: bigint; ino: bigint; hash: string };
/** Avoid ending a JSONL snapshot in the middle of an in-flight record or UTF-8 codepoint. */
async function completedLineSize(handle: fs.FileHandle, size: number): Promise<number> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - buffer.length);
    const { bytesRead } = await handle.read(buffer, 0, end - start, start);
    if (bytesRead !== end - start) throw new Error('Append-only ledger was truncated during capture');
    const last = buffer.lastIndexOf(10, bytesRead - 1);
    if (last >= 0) return start + last + 1;
    end = start;
  }
  return 0;
}
async function prefixIdentity(file: string, rel: string, previous?: Prefix, destination?: string): Promise<Prefix> {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat({ bigint: true });
    const pathname = await fs.lstat(file, { bigint: true });
    if (!stat.isFile() || !pathname.isFile() || pathname.isSymbolicLink() || stat.dev !== pathname.dev || stat.ino !== pathname.ino)
      throw new Error(`A backup source changed type: ${rel}`);
    if (previous && (stat.dev !== previous.dev || stat.ino !== previous.ino || stat.size < BigInt(previous.size)))
      throw new BackupCaptureChanged(rel);
    let size = previous?.size ?? Number(stat.size);
    if (!Number.isSafeInteger(size)) throw new Error(`Append-only ledger is too large: ${rel}`);
    if (!previous) size = await completedLineSize(handle, size);
    let hash: string;
    try { hash = await prefixDigest(handle, size, destination); }
    catch (error) {
      if (error instanceof Error && /truncated/.test(error.message)) throw new BackupCaptureChanged(rel);
      throw error;
    }
    if (previous && hash !== previous.hash) throw new BackupCaptureChanged(rel);
    const after = await handle.stat({ bigint: true });
    if (after.size < BigInt(size) || after.dev !== stat.dev || after.ino !== stat.ino)
      throw new BackupCaptureChanged(rel);
    return { size, dev: stat.dev, ino: stat.ino, hash };
  } finally { await handle.close(); }
}

async function sqliteSnapshot(source: string, destination: string): Promise<void> {
  const stat = await fs.lstat(source);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('SQLite source changed during backup');
  const connection = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  try {
    await backup(connection, destination);
    const check = new DatabaseSync(destination, { readOnly: true });
    try {
      if (check.prepare('PRAGMA quick_check').all().some(row => row.quick_check !== 'ok'))
        throw new Error('SQLite snapshot failed its integrity check');
    } finally { check.close(); }
  } finally { connection.close(); }
}

export async function captureConsistentFiles(userData: string, staging: string, paths: readonly string[],
  list: () => Promise<string[]>, skipped?: Set<string>): Promise<string[]> {
  const regular = paths.filter(rel => !isSqliteDatabase(rel));
  const prefixes = new Map<string, Prefix>();
  const volatile: string[] = [];
  for (const rel of regular) {
    const file = path.join(userData, ...rel.split('/'));
    if (isHotSessionMetadata(rel)) continue;
    if (isAppendOnlyLedger(rel)) prefixes.set(rel, await prefixIdentity(file, rel));
    // Regular files are verified and copied independently below. A global
    // pre-hash makes a busy profile impossible to capture.
  }
  for (const rel of paths) {
    const source = path.join(userData, ...rel.split('/'));
    const destination = path.join(staging, ...rel.split('/'));
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    // A rotating file (a messaging pre-key, a temp token) can vanish between listing and capture. The
    // live profile owns it; the backup leaves it out instead of failing every scheduled run.
    const vanished = async (): Promise<void> => {
      skipped!.add(rel);
      await fs.rm(destination, { force: true });
    };
    try {
      const stat = await fs.lstat(source);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`A backup source changed type: ${rel}`);
      if (isSqliteDatabase(rel)) await sqliteSnapshot(source, destination);
      else if (isHotSessionMetadata(rel)) {
        if (await captureRegular(source, destination, rel)) volatile.push(rel);
      }
      else if (isAppendOnlyLedger(rel)) await prefixIdentity(source, rel, prefixes.get(rel), destination);
      else if (await captureRegular(source, destination, rel)) volatile.push(rel);
    } catch (error) {
      if (skipped && (error as NodeJS.ErrnoException).code === 'ENOENT') { await vanished(); continue; }
      throw error;
    }
  }
  // Each SQLite file is an online snapshot with its own integrity check.
  // Never copy raw WAL/SHM bytes or compare two snapshots from different instants.
  const after = await list();
  const fixedPaths = paths.filter(rel => !isHotSessionMetadata(rel));
  const fixedAfter = after.filter(rel => !isHotSessionMetadata(rel));
  if (fixedAfter.length !== fixedPaths.length || fixedPaths.some((rel, i) => rel !== fixedAfter[i])) {
    // collectFiles intentionally hides symbolic links and special files. A source
    // replaced by either must never disappear from a retried backup silently.
    const current = new Set(after);
    for (const rel of paths) {
      if (current.has(rel)) continue;
      const source = path.join(userData, ...rel.split('/'));
      const stat = await fs.lstat(source).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error(`A backup source changed type: ${rel}`);
    }
    // With the caller opting in (skipped), files that appeared or disappeared are the live profile moving on:
    // new ones were never part of this point-in-time list, vanished ones were recorded above.
    if (!skipped) throw new BackupCaptureChanged(fixedPaths.find((rel, i) => rel !== fixedAfter[i]) ?? fixedAfter[fixedPaths.length] ?? '(file set)', 'The set of backup files changed during capture');
  }
  return [...new Set(volatile)].sort();
}
