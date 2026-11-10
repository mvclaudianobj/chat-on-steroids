/** No source database is opened for writing; the renderer only chooses opaque IDs. */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactPersonalText, redactSecretText } from '../redaction.js';
import { redactVaultText } from '../marks-vault-redaction.js';
import { SESSION_IMPORT_PAGE_SIZE, type SessionImportDatabase, type SessionImportPage, type SessionImportRow } from '../../shared/session-import.js';
import { listTranscriptSessions, listTranscriptSources, transcriptSourceKind } from './transcripts.js';

const MAX_DATABASES = 48;
const MAX_DB_BYTES = 8 * 1024 * 1024 * 1024;
let testDirectories: string[] | null = null;
export function configureSessionImportDirectoriesForTests(folders: string[] | null): void { testDirectories = folders; }

export const redactImportText = (value: string): string =>
  redactPersonalText(redactVaultText(redactSecretText(value)));

function directories(): string[] {
  if (testDirectories) return [...testDirectories];
  const roots = [process.env.XDG_DATA_HOME, path.join(homedir(), '.local', 'share')]
    .filter((value): value is string => !!value && path.isAbsolute(value));
  // Other installations can keep their data outside XDG (including a shared drive).
  // Locations are chosen by the desktop owner, never supplied by the renderer or imported text.
  const extras = (process.env.CHAT_MARKS_SESSION_IMPORT_DIRS ?? '').split(path.delimiter)
    .filter(folder => folder && path.isAbsolute(folder)).slice(0, 32);
  const installed = [process.env.MARKSCODE_DATA_DIR, process.env.OPENCODE_DATA_DIR]
    .filter((value): value is string => !!value && path.isAbsolute(value));
  return [...new Set([...roots.flatMap(root => [path.join(root, 'markscode'), path.join(root, 'opencode')]),
    ...installed, ...extras.flatMap(folder => [folder, path.join(folder, 'markscode'), path.join(folder, 'opencode')])])];
}
function regular(file: string): boolean {
  try { const stat = lstatSync(file); return stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= MAX_DB_BYTES; }
  catch { return false; }
}
function candidates(): string[] {
  const found: string[] = [];
  for (const folder of directories()) {
    try {
      if (!lstatSync(folder).isDirectory() || lstatSync(folder).isSymbolicLink()) continue;
      for (const name of readdirSync(folder).filter(value => value.endsWith('.db')).sort()) {
        const file = path.join(folder, name);
        if (regular(file) && !found.includes(file)) found.push(file);
        if (found.length >= MAX_DATABASES) return found;
      }
    } catch { /* Missing directories are legitimate on a new installation. */ }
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
function openReadOnly(file: string): DatabaseSync {
  if (!regular(file)) throw new Error('Source database is unavailable or has changed type');
  const db = new DatabaseSync(file, { readOnly: true });
  try { db.exec('PRAGMA query_only=ON'); return db; }
  catch (error) { db.close(); throw error; }
}
export function withSessionSource<T>(sourceId: string, action: (db: DatabaseSync, file: string) => T): T {
  const file = candidates().find(item => idFor(item) === sourceId);
  if (!file) throw new Error('Source database is no longer available');
  const db = openReadOnly(file);
  try {
    if (!tables(db).size) throw new Error('This database has no supported sessions');
    return action(db, file);
  } finally { db.close(); }
}

export function listSessionImportDatabases(): SessionImportDatabase[] {
  const found: SessionImportDatabase[] = [];
  for (const file of candidates()) {
    try {
      const db = openReadOnly(file);
      try {
        const available = tables(db);
        if (!available.size) continue;
        const count = Math.max(...[...available].map(table => Number((db.prepare(`SELECT count(*) AS n FROM ${ident(table)}`).get() as { n: number }).n)));
        found.push({ id: idFor(file), name: path.basename(file), folder: redactImportText(path.basename(path.dirname(file))), count });
      } finally { db.close(); }
    } catch { /* Non-session or inaccessible SQLite files do not become options. */ }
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
