/** Optional native OpenCode export: one explicit atomic transaction, never writes the source. */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactImportText, selectedSession, withSessionSource } from './catalog.js';

const TABLES = ['project', 'session', 'session_v2', 'message', 'session_message', 'part', 'todo'] as const;
const MAX_SESSIONS = 250;
const MAX_RECORDS = 40_000;
const MAX_PAYLOAD_BYTES = 30 * 1024 * 1024;
let testTarget: string | null = null;
export function configureOpenCodeTargetForTests(target: string | null): void { testTarget = target; }

function targetFile(): string {
  const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return testTarget ?? path.join(data, 'opencode', 'opencode.db');
}
function names(db: DatabaseSync): Set<string> {
  return new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name:string}>).map(row => row.name));
}
function columns(db: DatabaseSync, name: string): string[] {
  return (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{name:string}>).map(row => row.name);
}
type RecordRow = Record<string, string | number | bigint | Uint8Array | null>;
function queryIds(db: DatabaseSync, name: string, column: string, ids: ReadonlySet<string>): RecordRow[] {
  const result: RecordRow[] = [];
  const list = [...ids];
  for (let i = 0; i < list.length; i += 250) {
    const subset = list.slice(i, i + 250);
    result.push(...db.prepare(`SELECT * FROM "${name}" WHERE "${column}" IN (${subset.map(() => '?').join(',')})`)
      .all(...subset) as RecordRow[]);
    if (result.length > MAX_RECORDS) throw new Error('The selected session exceeds the safe export size');
  }
  return result;
}
function family(db: DatabaseSync, id: string): Set<string> {
  const available = names(db);
  const parentById = new Map<string, string | null>();
  for (const name of ['session', 'session_v2']) {
    if (!available.has(name)) continue;
    const cols = columns(db, name);
    if (!cols.includes('id')) continue;
    const all = db.prepare(`SELECT id, ${cols.includes('parent_id') ? 'parent_id' : 'NULL AS parent_id'} FROM "${name}" LIMIT 200001`)
      .all() as Array<{id:string;parent_id:string|null}>;
    if (all.length > 200_000) throw new Error('This database has too many sessions to export safely');
    for (const row of all) parentById.set(row.id, row.parent_id);
  }
  if (!parentById.has(id)) throw new Error('Selected source session is unavailable');
  const included = new Set<string>([id]);
  let parent = parentById.get(id);
  while (parent && !included.has(parent)) {
    included.add(parent); parent = parentById.get(parent) ?? null;
    if (included.size > MAX_SESSIONS) throw new Error('Too many related sessions to export');
  }
  const children = new Map<string, string[]>();
  for (const [child, owner] of parentById) if (owner) {
    const siblings = children.get(owner) ?? []; siblings.push(child); children.set(owner, siblings);
  }
  const queue = [id];
  while (queue.length) {
    for (const child of children.get(queue.pop()!) ?? []) if (!included.has(child)) {
      included.add(child); queue.push(child);
      if (included.size > MAX_SESSIONS) throw new Error('Too many related sessions to export');
    }
  }
  return included;
}
function payload(source: DatabaseSync, selectedId: string): Map<string, RecordRow[]> {
  const available = names(source);
  const ids = family(source, selectedId);
  if (!available.has('session') || !source.prepare('SELECT 1 FROM session WHERE id=?').get(selectedId))
    throw new Error('Native OpenCode export requires the legacy session/message format');
  const result = new Map<string, RecordRow[]>();
  const selected = queryIds(source, 'session', 'id', ids);
  if (!selected.length) throw new Error('No compatible session rows');
  result.set('session', selected);
  const projects = new Set(selected.map(row => row.project_id).filter((id): id is string => typeof id === 'string'));
  if (projects.size && available.has('project')) result.set('project', queryIds(source, 'project', 'id', projects));
  if (available.has('session_v2')) result.set('session_v2', queryIds(source, 'session_v2', 'id', ids));
  for (const table of ['message', 'session_message', 'todo'] as const) {
    if (available.has(table) && columns(source, table).includes('session_id')) result.set(table, queryIds(source, table, 'session_id', ids));
  }
  if (available.has('part')) {
    const cols = columns(source, 'part');
    if (cols.includes('session_id')) result.set('part', queryIds(source, 'part', 'session_id', ids));
    else if (cols.includes('message_id')) {
      const messageIds = new Set((result.get('message') ?? []).map(row => row.id).filter((id): id is string => typeof id === 'string'));
      if (messageIds.size) result.set('part', queryIds(source, 'part', 'message_id', messageIds));
    }
  }
  let count = 0, bytes = 0;
  for (const rows of result.values()) for (const row of rows) {
    count++; bytes += Object.values(row).reduce<number>((size, value) => size + (typeof value === 'string' ? Buffer.byteLength(value) : value instanceof Uint8Array ? value.byteLength : 16), 0);
    if (count > MAX_RECORDS || bytes > MAX_PAYLOAD_BYTES) throw new Error('The selected session is too large for safe native export');
  }
  return result;
}
function fingerprint(file: string): string {
  const description = (item: string): string => {
    try { const s = statSync(item); return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`; } catch { return 'missing'; }
  };
  return `${description(file)}|${description(`${file}-wal`)}`;
}

export function exportSessionToOpenCode(sourceId: string, sessionId: string): { status: 'already-imported' | 'exported'; inserted: Record<string, number> } {
  return withSessionSource(sourceId, (source, sourcePath) => {
    selectedSession(source, sessionId);
    const destination = targetFile();
    if (lstatSync(destination).isSymbolicLink() || !lstatSync(destination).isFile()) throw new Error('The OpenCode database must exist as a regular file');
    if (realpathSync(sourcePath) === realpathSync(destination)) throw new Error('Source and OpenCode destination must be different databases');
    const before = fingerprint(sourcePath);
    const rows = payload(source, sessionId);
    const target = new DatabaseSync(destination, { readOnly: false });
    try {
      target.exec('PRAGMA foreign_keys=ON');
      target.exec('PRAGMA busy_timeout=1000');
      const targetTables = names(target);
      if (!targetTables.has('session') || !targetTables.has('project')) throw new Error('OpenCode has not initialized its database');
      if (target.prepare('SELECT 1 FROM session WHERE id=?').get(sessionId))
        return { status: 'already-imported', inserted: {} };
      for (const table of rows.keys()) if (!targetTables.has(table) && (rows.get(table)?.length ?? 0))
        throw new Error(`Target OpenCode schema does not support ${table}; nothing was copied`);
      target.exec('BEGIN IMMEDIATE');
      try {
        target.exec('PRAGMA defer_foreign_keys=ON');
        const inserted: Record<string, number> = {};
        for (const table of TABLES) {
          const items = rows.get(table) ?? [];
          if (!items.length) continue;
          const targetColumns = columns(target, table);
          const common = targetColumns.filter(col => Object.hasOwn(items[0]!, col));
          if (!common.includes('id') && table !== 'todo') throw new Error(`Incompatible ${table} columns`);
          if (!common.length) throw new Error(`No compatible ${table} columns`);
          const quoted = common.map(col => `"${col}"`).join(',');
          const insert = target.prepare(`INSERT INTO "${table}" (${quoted}) VALUES (${common.map(() => '?').join(',')})`);
          let count = 0;
          for (const row of items) {
            if (table === 'project' && target.prepare('SELECT 1 FROM project WHERE id=?').get(String(row.id))) continue;
            insert.run(...common.map(col => row[col] ?? null)); count++;
          }
          inserted[table] = count;
        }
        if (target.prepare('PRAGMA foreign_key_check').all().length) throw new Error('OpenCode foreign key integrity check failed');
        if (fingerprint(sourcePath) !== before) throw new Error('Source database changed during export; changes rolled back');
        target.exec('COMMIT');
        return { status: 'exported', inserted };
      } catch (error) { target.exec('ROLLBACK'); throw error; }
    } finally { target.close(); }
  });
}

export interface ExportTranscript {
  /** Opaque, stable source selection; no arbitrary path from the renderer. */
  sourceId: string;
  kind: 'claude' | 'codex';
  directory: string;
  title: string;
  updated: number;
  /** Source decoder reports unread trailing records/lines; export must refuse them. */
  truncated: boolean;
  messages: ReadonlyArray<{ role: 'user' | 'assistant'; text: string; time: number; model?: string }>;
}

/** Explicit export of an already-read, bounded transcript into the existing native OpenCode schema. */
export function exportTranscriptToOpenCode(transcript: ExportTranscript): { status: 'already-imported' | 'exported'; inserted: Record<string, number> } {
  const { sourceId, kind, directory, messages } = transcript;
  if (transcript.truncated) throw new Error('Transcript is truncated; native export requires the complete history');
  if (!/^[a-f0-9]{24}$/.test(sourceId) || messages.length === 0 || messages.length > 400 ||
      !directory || !path.isAbsolute(directory) || messages.some(item =>
        !['user', 'assistant'].includes(item.role) || item.text.length > 4000 || !Number.isFinite(item.time)))
    throw new Error('Transcript is not compatible with bounded native export');
  if (messages.reduce((size, item) => size + Buffer.byteLength(item.text), 0) > MAX_PAYLOAD_BYTES)
    throw new Error('Transcript exceeds native export limits');
  const targetPath = targetFile();
  if (!lstatSync(targetPath).isFile() || lstatSync(targetPath).isSymbolicLink())
    throw new Error('The OpenCode database must exist as a regular file');
  const target = new DatabaseSync(targetPath);
  try {
    target.exec('PRAGMA foreign_keys=ON');
    target.exec('PRAGMA busy_timeout=1000');
    const present = names(target);
    if (['project', 'session', 'message', 'part'].some(table => !present.has(table)))
      throw new Error('The OpenCode database has no compatible native session schema');
    const sessionId = `ses_${createHash('sha256').update(`${kind}:${sourceId}`).digest('hex').slice(0, 24)}`;
    if (target.prepare('SELECT 1 FROM session WHERE id=?').get(sessionId))
      return { status: 'already-imported', inserted: {} };
    const projectFields = columns(target, 'project');
    if (!projectFields.includes('worktree')) throw new Error('Target OpenCode project schema is not compatible');
    const project = target.prepare('SELECT id FROM project WHERE worktree=? LIMIT 1').get(directory) as {id:string}|undefined;
    if (!project) throw new Error('Open the matching project in OpenCode before exporting this transcript');
    const now = Date.now();
    const safeTitle = redactImportText(transcript.title).replace(/\s+/g, ' ').slice(0, 100);
    const slug = safeTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'imported-session';
    const version = (columns(target, 'session').includes('version')
      ? (target.prepare('SELECT version FROM session WHERE version IS NOT NULL LIMIT 1').get() as {version?:string}|undefined)?.version : null) ?? '1.0.0';
    const sessionValues: Record<string, string|number|null> = { id:sessionId, project_id:project.id,
      slug:`${slug}-${sessionId.slice(-6)}`, directory, title:`${kind === 'claude' ? 'Claude' : 'Codex'}: ${safeTitle}`,
      version, time_created:Math.min(...messages.map(item => item.time)), time_updated:Math.max(now, transcript.updated),
      parent_id:null, time_archived:null };
    const put = (table: 'session'|'message'|'part', values: Record<string, string|number|null>): void => {
      const cols = columns(target, table).filter(column => Object.hasOwn(values, column));
      if (!cols.includes('id') || !cols.length) throw new Error(`Incompatible OpenCode ${table} columns`);
      target.prepare(`INSERT INTO "${table}" (${cols.map(col => `"${col}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
        .run(...cols.map(col => values[col] ?? null));
    };
    target.exec('BEGIN IMMEDIATE');
    try {
      target.exec('PRAGMA defer_foreign_keys=ON');
      put('session', sessionValues);
      let parent = '';
      for (const item of messages) {
        const stamp = Math.max(0, item.time);
        const messageId = `msg_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
        const model = (item.model ?? kind).slice(0, 100);
        const provider = kind === 'claude' ? 'anthropic' : 'openai';
        const data = item.role === 'user'
          ? {role:'user',time:{created:stamp},agent:'build',model:{providerID:provider,modelID:model}}
          : {role:'assistant',time:{created:stamp,completed:stamp},parentID:parent || messageId,modelID:model,providerID:provider,mode:'build'};
        put('message', {id:messageId,session_id:sessionId,time_created:stamp,time_updated:stamp,data:JSON.stringify(data)});
        put('part', {id:`prt_${randomUUID().replaceAll('-', '').slice(0, 24)}`,message_id:messageId,
          session_id:sessionId,time_created:stamp,time_updated:stamp,
          data:JSON.stringify({type:'text',text:redactImportText(item.text).slice(0, 4000)})});
        if (item.role === 'user') parent = messageId;
      }
      if (target.prepare('PRAGMA foreign_key_check').all().length) throw new Error('OpenCode foreign key integrity check failed');
      target.exec('COMMIT');
      return { status:'exported', inserted:{session:1,message:messages.length,part:messages.length} };
    } catch (error) { target.exec('ROLLBACK'); throw error; }
  } finally { target.close(); }
}
