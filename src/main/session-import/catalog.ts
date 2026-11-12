/** No source database is opened for writing; the renderer only chooses opaque IDs. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactPersonalText, redactSecretText } from '../redaction.js';
import { redactVaultText } from '../marks-vault-redaction.js';
import { SESSION_IMPORT_PAGE_SIZE, type SessionImportDatabase, type SessionImportPage, type SessionImportRow } from '../../shared/session-import.js';
import { listTranscriptSessions, listTranscriptSources, transcriptSourceKind } from './transcripts.js';
import { authorizedImportRoot, selectedImportFolders } from './selected-sources.js';

const MAX_DATABASES = 48;
/** Snapshot is intentionally bounded by disk usage; read-only SQLite handles larger files in place. */
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_READ_DB_BYTES = 128 * 1024 * 1024 * 1024;
let beforeSecureOpenForTests: (() => void) | null = null;
export function setBeforeImportSqliteOpenForTests(hook: (() => void) | null): void { beforeSecureOpenForTests = hook; }
let beforeImportSnapshotForTests: (() => void) | null = null;
export function setBeforeImportSnapshotForTests(hook: (() => void) | null): void { beforeImportSnapshotForTests = hook; }
export function configureSessionImportDirectoriesForTests(_folders: string[] | null): void {
  // Test candidates do not grant read permission; only the explicit selected source does.
}

export const redactImportText = (value: string): string =>
  redactPersonalText(redactVaultText(redactSecretText(value)));

function directories(): string[] {
  // Discovery never scans the current user's XDG/config locations, CLI state or
  // environment-configured directories until their exact root is approved.
  // Test overrides are only candidates: they do not bypass authorization.
  return selectedImportFolders('database');
}
function regular(file: string): boolean {
  try { const stat = lstatSync(file); return stat.isFile() && !stat.isSymbolicLink(); }
  catch { return false; }
}
function candidates(): string[] {
  const found: string[] = [];
  let inspected = 0;
  for (const folder of directories()) {
    try {
      if (!lstatSync(folder).isDirectory() || lstatSync(folder).isSymbolicLink()) continue;
      // Only the named source root is enumerated. We never traverse another
      // person's home or follow links, even when an explicit source was chosen.
      const queue: Array<{ dir: string; depth: number }> = [{ dir: folder, depth: 0 }];
      while (queue.length && inspected < 5000 && found.length < MAX_DATABASES) {
        const { dir, depth } = queue.shift()!;
        let entries;
        try {
          if (!safeWithinRoot(folder, dir) || !authorizedImportRoot(folder, 'database')) continue;
          // A directory can become a symlink *after* lstat. Resolve the actual
          // opened directory fd, and enumerate through that pinned inode.
          if (process.platform !== 'linux') continue; // Fail closed until dirfd traversal is available.
          const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0));
          try {
            if (!fstatSync(fd).isDirectory() ||
                realpathSync(`/proc/self/fd/${fd}`) !== path.resolve(dir) ||
                !authorizedImportRoot(folder, 'database')) continue;
            entries = readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true }).slice(0, 500);
          } finally { closeSync(fd); }
        }
        catch { continue; }
        for (const entry of entries) {
          if (++inspected > 5000) break;
          if (entry.isSymbolicLink()) continue;
          const file = path.join(dir, entry.name);
          if (!safeWithinRoot(folder, file)) continue;
          if (entry.isFile() && entry.name.endsWith('.db') && regular(file) && !found.includes(file)) found.push(file);
          else if (entry.isDirectory() && depth < 2 && queue.length < 200) queue.push({ dir: file, depth: depth + 1 });
          if (found.length >= MAX_DATABASES) break;
        }
      }
    } catch { /* Missing directories are legitimate on a new installation. */ }
    if (found.length >= MAX_DATABASES || inspected >= 5000) break;
  }
  return found;
}
const idFor = (file: string): string => createHash('sha256').update(file).digest('hex').slice(0, 24);
const ident = (name: string): string => `"${name.replaceAll('"', '""')}"`;
function tables(db: DatabaseSync): Set<string> {
  return new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session','session_v2')").all() as Array<{ name: string }>).map(x => x.name));
}
function fields(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${ident(table)})`).all() as Array<{ name: string }>).map(row => row.name));
}
function safeWithinRoot(root: string, file: string): boolean {
  try {
    const relative = path.relative(root, file);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
    const segments = relative.split(path.sep).filter(Boolean);
    let current = root;
    if (realpathSync(root) !== path.resolve(root)) return false;
    for (const segment of segments) {
      current = path.join(current, segment);
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || realpathSync(current) !== path.resolve(current)) return false;
    }
    return true;
  } catch { return false; }
}

/** Open the actual database inode, never a pathname supplied to SQLite later.
 * VACUUM INTO produces one SQLite-consistent snapshot including committed WAL
 * frames; copying the db, WAL and SHM files one at a time is not atomic. */
function snapshotVerifiedDatabase(file: string, root: string, dest: string): void {
  if (!authorizedImportRoot(root, 'database') || !safeWithinRoot(root, file))
    throw new Error('Source database is no longer available or has escaped its approved folder');
  if (process.platform !== 'linux') throw new Error('Secure import snapshot is unavailable on this platform');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = fstatSync(fd);
    const named = lstatSync(file);
    if (!before.isFile() || before.size <= 0 || before.size > MAX_SNAPSHOT_BYTES ||
        before.dev !== named.dev || before.ino !== named.ino ||
        !authorizedImportRoot(root, 'database') || !safeWithinRoot(root, file))
      throw new Error('Source database changed identity before read');
    const inodePath = `/proc/self/fd/${fd}`;
    if (realpathSync(inodePath) !== path.resolve(file))
      throw new Error('Source database moved outside its approved folder');
    // SQLite's online VACUUM reads a stable transaction through the pinned DB
    // inode and its associated WAL, rather than copying uncoordinated sidecars.
    // The resulting self-contained file is the only path later opened for import.
    const source = new DatabaseSync(inodePath, { readOnly: true });
    try {
      beforeImportSnapshotForTests?.();
      if (realpathSync(inodePath) !== path.resolve(file) || !authorizedImportRoot(root, 'database') || !safeWithinRoot(root, file))
        throw new Error('Source database escaped its approved folder before snapshot');
      source.exec(`VACUUM INTO '${dest.replaceAll("'", "''")}'`);
    } finally { source.close(); }
    const after = fstatSync(fd);
    if (after.dev !== before.dev || after.ino !== before.ino ||
        realpathSync(inodePath) !== path.resolve(file) ||
        !authorizedImportRoot(root, 'database') || !safeWithinRoot(root, file))
      throw new Error('Source database moved during snapshot');
  } finally { closeSync(fd); }
}

function openReadOnly<T>(file: string, action: (db: DatabaseSync) => T): T {
  const root = directories().find(candidate => path.relative(candidate, file) !== '..' &&
    !path.relative(candidate, file).startsWith(`..${path.sep}`));
  if (!root) throw new Error('Source database is no longer available');
  beforeSecureOpenForTests?.();
  if (!authorizedImportRoot(root, 'database') || !safeWithinRoot(root, file))
    throw new Error('Source database is no longer available or has escaped its approved folder');
  if (process.platform !== 'linux') throw new Error('Secure import is unavailable on this platform');
  const sourceFd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(sourceFd);
    const named = lstatSync(file);
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino ||
        !authorizedImportRoot(root, 'database') || !safeWithinRoot(root, file) ||
        realpathSync(`/proc/self/fd/${sourceFd}`) !== path.resolve(file))
      throw new Error('Source database changed identity before read');
    if (opened.size <= 0) throw new Error('Source database is empty');
    if (opened.size > MAX_READ_DB_BYTES)
      throw new Error('Database too large (128 GiB limit)');
    if (opened.size > MAX_SNAPSHOT_BYTES) {
      // The SQLite handle resolves the pinned inode rather than reopening an attacker-
      // replaceable pathname. Read-only mode never writes to the original database.
      const db = new DatabaseSync(`/proc/self/fd/${sourceFd}`, { readOnly: true });
      try {
        db.exec('PRAGMA query_only=ON');
        if (!authorizedImportRoot(root, 'database') || !safeWithinRoot(root, file) ||
            realpathSync(`/proc/self/fd/${sourceFd}`) !== path.resolve(file))
          throw new Error('Source database changed identity during read');
        return action(db);
      } finally { db.close(); }
    }
  } finally { closeSync(sourceFd); }
  // Snapshot into a private directory and always dispose it. Opening SQLite at
  // the original path would reintroduce the TOCTOU window after validation.
  const privateFolder = mkdtempSync(path.join(tmpdir(), 'chatmarks-import-'));
  const snapshot = path.join(privateFolder, 'source.db');
  try {
    snapshotVerifiedDatabase(file, root, snapshot);
    const db = new DatabaseSync(snapshot, { readOnly: true });
    try { db.exec('PRAGMA query_only=ON'); return action(db); }
    finally { db.close(); }
  } finally { rmSync(privateFolder, { recursive: true, force: true }); }
}
export function withSessionSource<T>(sourceId: string, action: (db: DatabaseSync, file: string) => T): T {
  const file = candidates().find(item => idFor(item) === sourceId);
  if (!file) throw new Error('Source database is no longer available');
  return openReadOnly(file, db => {
    if (!tables(db).size) throw new Error('This database has no supported sessions');
    return action(db, file);
  });
}

export function listSessionImportDatabases(): SessionImportDatabase[] {
  const found: SessionImportDatabase[] = [];
  for (const file of candidates()) {
    let size = 0;
    try { size = lstatSync(file).size; }
    catch { continue; }
    const base = { id: idFor(file), name: redactImportText(path.basename(file)),
      folder: redactImportText(path.basename(path.dirname(file))), path: file, size };
    try {
      openReadOnly(file, db => {
        const available = tables(db);
        if (!available.size) {
          found.push({ ...base, count: 0, error: 'No supported sessions' });
          return;
        }
        const count = Math.max(...[...available].map(table => Number((db.prepare(`SELECT count(*) AS n FROM ${ident(table)}`).get() as { n: number }).n)));
        found.push({ ...base, count, ...(count ? {} : { error: 'No supported sessions' }) });
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Database unavailable';
      found.push({ ...base, count: 0, error: /EACCES|EPERM/i.test(reason) ? 'Permission denied' :
        /Database too large/.test(reason) ? reason :
        /no such table|not a database/i.test(reason) ? 'No supported sessions' : 'Database unavailable' });
    }
  }
  return [...found, ...listTranscriptSources()];
}

function union(db: DatabaseSync): string {
  const available = tables(db);
  const choices: string[] = [];
  for (const table of ['session', 'session_v2']) {
    if (!available.has(table)) continue;
    const cols = fields(db, table);
    if (!cols.has('id')) continue;
    const value = (column: string, fallback: string): string => cols.has(column) ? ident(column) : fallback;
    // An archived source is historical, not an eligible live import/operation.
    // SQL filters it before any pagination or selected-session lookup.
    const v1Archived = table === 'session_v2' && available.has('session') &&
      fields(db, 'session').has('time_archived') && fields(db, 'session').has('id')
      ? `NOT EXISTS (SELECT 1 FROM session old WHERE old.id=${ident(table)}.id AND old.time_archived IS NOT NULL)` : '';
    const notArchived = [cols.has('time_archived') ? 'time_archived IS NULL' : '', v1Archived].filter(Boolean);
    choices.push(`SELECT CAST(id AS TEXT) AS id, CAST(${value('title', 'id')} AS TEXT) AS title,
      CAST(${value('directory', "''")} AS TEXT) AS directory,
      COALESCE(${value('time_updated', '0')}, 0) AS updated,
      CAST(${value('parent_id', 'NULL')} AS TEXT) AS parent_id,
      '${table === 'session' ? 'v1' : 'v2'}' AS kind,
      ${table === 'session' ? 2 : 1} AS priority FROM ${ident(table)}${notArchived.length ? ` WHERE ${notArchived.join(' AND ')}` : ''}`);
  }
  if (!choices.length) throw new Error('No compatible session table');
  return `WITH imported AS (${choices.join(' UNION ALL ')}),
    ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY id ORDER BY priority DESC) AS rn FROM imported)
    SELECT id, title, directory, updated, parent_id, kind FROM ranked WHERE rn=1`;
}

function searchSql(db: DatabaseSync, filter: string): { sql: string; args: string[] } {
  const base = union(db);
  const cleaned = filter.normalize('NFC').trim().slice(0, 200);
  if (!cleaned) return { sql: base, args: [] };
  const match = `%${cleaned.replace(/[\\%_]/g, char => `\\${char}`)}%`;
  return { sql: `SELECT * FROM (${base}) WHERE (title LIKE ? ESCAPE '\\' COLLATE NOCASE
    OR directory LIKE ? ESCAPE '\\' COLLATE NOCASE OR id LIKE ? ESCAPE '\\' COLLATE NOCASE)`, args: [match, match, match] };
}
function rowOf(row: Record<string, unknown>): SessionImportRow {
  return { id: String(row.id), title: redactImportText(String(row.title ?? row.id)).slice(0, 240),
    directory: redactImportText(String(row.directory ?? '')).slice(0, 400),
    updated: Number(row.updated ?? 0), kind: row.kind === 'v2' ? 'v2' : 'v1',
    parentId: typeof row.parent_id === 'string' ? row.parent_id : null };
}
export function listSessionImports(sourceId: string, query = '', page = 0): SessionImportPage {
  if (!Number.isSafeInteger(page) || page < 0 || page > 10000 || query.length > 200) throw new Error('Invalid session page');
  const transcriptKind = transcriptSourceKind(sourceId);
  if (transcriptKind) return listTranscriptSessions(transcriptKind, sourceId, query, page);
  return withSessionSource(sourceId, db => {
    const { sql, args } = searchSql(db, query);
    const count = Number((db.prepare(`SELECT count(*) AS n FROM (${sql})`).get(...args) as { n: number }).n);
    const rows = db.prepare(`SELECT * FROM (${sql}) ORDER BY updated DESC, id ASC LIMIT ? OFFSET ?`)
      .all(...args, SESSION_IMPORT_PAGE_SIZE, page * SESSION_IMPORT_PAGE_SIZE) as Array<Record<string, unknown>>;
    return { total: count, page, pageSize: SESSION_IMPORT_PAGE_SIZE, sessions: rows.map(rowOf) };
  });
}

/** Re-proves the selected session's identity instead of accepting title/row data from the UI. */
export function selectedSession(db: DatabaseSync, id: string): SessionImportRow {
  const sql = union(db);
  const found = db.prepare(`SELECT * FROM (${sql}) WHERE id=?`).get(id) as Record<string, unknown> | undefined;
  if (!found) throw new Error('Selected session no longer exists in this source');
  return rowOf(found);
}
