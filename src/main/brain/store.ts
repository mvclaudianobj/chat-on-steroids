/** Chat Marks: one local SQLite/FTS5 Brain database, no external history or services. */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { brainMemorySchema, brainSaveSchema, type BrainMemory, type BrainSaveInput } from '../../shared/brain.js';
import { redactSecretText } from '../redaction.js';
import { redactVaultText } from '../marks-vault-redaction.js';

let filePath = '';
let db: DatabaseSync | null = null;
let unavailable = false;
let writes: Promise<unknown> = Promise.resolve();
const LIMIT = 10000;
const AUTO_CAPTURE_DAILY_LIMIT = 24;
const AGENT_MEMORY_LIMIT = 100;
/** Stable employee identity, never a caller-supplied SQL fragment or project title. */
export function brainAgentScope(name: string): string {
  const slug = name.normalize('NFC').trim().toLowerCase();
  if (!/^marks(?:[1-9][0-9]?|-(?:coo|cto|cio|cpo|cko|cqo|cco))$/.test(slug))
    throw new Error('Invalid Brain agent identity');
  return `agent:${slug}`;
}
const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
 id TEXT PRIMARY KEY, content TEXT NOT NULL, title TEXT, subject TEXT,
 tags TEXT NOT NULL, type TEXT NOT NULL, mode TEXT NOT NULL, importance REAL NOT NULL,
 scope TEXT NOT NULL, provenance TEXT NOT NULL, created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL, deleted_at INTEGER, content_hash TEXT NOT NULL UNIQUE, remote TEXT
);
CREATE TABLE IF NOT EXISTS auto_capture_receipts (
 key TEXT PRIMARY KEY, session_id TEXT NOT NULL, captured_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auto_capture_by_session ON auto_capture_receipts (session_id, captured_at);
CREATE INDEX IF NOT EXISTS auto_capture_by_day ON auto_capture_receipts (captured_at);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, title, subject, tags,
 content='memories', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS brain_ai AFTER INSERT ON memories BEGIN
 INSERT INTO memories_fts(rowid, content, title, subject, tags)
 VALUES (new.rowid, new.content, new.title, new.subject, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS brain_ad AFTER DELETE ON memories BEGIN
 INSERT INTO memories_fts(memories_fts, rowid, content, title, subject, tags)
 VALUES ('delete', old.rowid, old.content, old.title, old.subject, old.tags);
END;
CREATE TRIGGER IF NOT EXISTS brain_au AFTER UPDATE ON memories BEGIN
 INSERT INTO memories_fts(memories_fts, rowid, content, title, subject, tags)
 VALUES ('delete', old.rowid, old.content, old.title, old.subject, old.tags);
 INSERT INTO memories_fts(rowid, content, title, subject, tags)
 VALUES (new.rowid, new.content, new.title, new.subject, new.tags);
END;`;

export function initBrain(userData: string): void {
  db?.close(); db = null; unavailable = false;
  filePath = path.join(userData, 'brain', 'brain.sqlite');
  writes = Promise.resolve();
}
/** Explicit test path so no test opens the installed user's database. */
export function configureBrainForTests(filename: string): void {
  db?.close(); db = null; unavailable = false; filePath = filename; writes = Promise.resolve();
}
function open(): DatabaseSync {
  if (unavailable || !filePath) throw new Error('Brain is unavailable');
  if (db) return db;
  try {
    const parent = path.dirname(filePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const exists = existsSync(filePath);
    if (exists) {
      const stat = lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid Brain database');
    }
    const candidate = new DatabaseSync(filePath, { timeout: 5000 });
    try {
      // Check existing bytes before schema alterations. Corruption must never be replaced.
      if (exists && candidate.prepare('PRAGMA quick_check').all().some(row => row.quick_check !== 'ok')) throw new Error('Damaged Brain database');
      if (exists) {
        const objects = candidate.prepare("SELECT name FROM sqlite_master WHERE name IN ('memories','memories_fts')").all();
        if (objects.length !== 2) throw new Error('Unrecognized existing Brain schema');
      }
      candidate.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
      candidate.exec(SCHEMA);
      chmodSync(filePath, 0o600);
      db = candidate;
      return candidate;
    } catch (error) { candidate.close(); throw error; }
  } catch {
    unavailable = true;
    throw new Error('Local Brain database unavailable; original files preserved');
  }
}
const clean = (text: string) => redactVaultText(redactSecretText(text));
const hash = (content: string) => createHash('sha256').update(content.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase()).digest('hex');
// Automatic memories are bound to one project; equal words in two projects
// must not deduplicate to a record belonging to another project.
const memoryHash = (memory: { content: string; scope: string; tags: string[] }): string =>
  hash(memory.scope.startsWith('agent:') || memory.tags.includes('auto')
    ? `scoped:${memory.scope}\0${memory.content}` : memory.content);
function decode(row: Record<string, unknown>): BrainMemory {
  return brainMemorySchema.parse({
    id: row.id, content: row.content, title: row.title ?? undefined, subject: row.subject ?? undefined,
    tags: JSON.parse(String(row.tags)), type: row.type, mode: row.mode,
    importance: row.importance, scope: row.scope, provenance: JSON.parse(String(row.provenance)),
    createdAt: row.created_at, updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? undefined, contentHash: row.content_hash,
    remote: row.remote ? JSON.parse(String(row.remote)) : undefined
  });
}
const columns = 'id, content, title, subject, tags, type, mode, importance, scope, provenance, created_at, updated_at, deleted_at, content_hash, remote';
function serial<T>(work: () => T): Promise<T> {
  const running = writes.then(work);
  writes = running.catch(() => undefined);
  return running;
}
export async function brainSave(input: BrainSaveInput, assertAuthorized?: () => void): Promise<BrainMemory> {
  return (await brainSaveWithStatus(input, assertAuthorized)).memory;
}

/** The explicit insertion receipt avoids treating same-millisecond dedupe as a new save. */
export async function brainSaveWithStatus(input: BrainSaveInput, assertAuthorized?: () => void): Promise<{ memory: BrainMemory; created: boolean }> {
  return serial(() => {
    // The serial write may have waited behind a prior operation while auth was revoked.
    // The SQLite mutation itself is synchronous and cannot race a monitor callback.
    assertAuthorized?.();
    const parsed = brainSaveSchema.parse(input);
    const content = clean(parsed.content);
    const candidate = brainSaveSchema.parse({ ...parsed, content,
      title: parsed.title ? clean(parsed.title) : undefined,
      subject: parsed.subject ? clean(parsed.subject) : undefined,
      tags: parsed.tags.map(clean) });
    const connection = open();
    const contentHash = memoryHash(candidate);
    const found = connection.prepare(`SELECT ${columns} FROM memories WHERE content_hash = ? AND deleted_at IS NULL`).get(contentHash);
    if (found) return { memory: decode(found), created: false };
    // A user-removed automatic fact is an explicit opt-out. Future matching turns must
    // never silently bring it back or hit the unique hash constraint; only Undo may restore.
    if (candidate.tags.includes('auto')) {
      const removed = connection.prepare(`SELECT ${columns} FROM memories WHERE content_hash=? AND deleted_at IS NOT NULL`).get(contentHash);
      if (removed) return { memory: decode(removed), created: false };
    }
    if ((connection.prepare('SELECT count(*) AS total FROM memories WHERE deleted_at IS NULL').get() as { total: number }).total >= LIMIT) throw new Error('Brain memory limit reached');
    const now = Date.now();
    const memory: BrainMemory = brainMemorySchema.parse({ ...candidate, id: randomUUID(), contentHash, createdAt: now, updatedAt: now });
    connection.prepare(`INSERT INTO memories (${columns}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      memory.id, memory.content, memory.title ?? null, memory.subject ?? null, JSON.stringify(memory.tags),
      memory.type, memory.mode, memory.importance, memory.scope, JSON.stringify(memory.provenance),
      memory.createdAt, memory.updatedAt, null, memory.contentHash, null);
    return { memory, created: true };
  });
}

/** One durable claim before approval or writing; a timeout/restart cannot ask again. */
export async function claimBrainAutoCapture(key: string, sessionId: string): Promise<boolean> {
  return serial(() => {
    const connection = open();
    const now = Date.now();
    connection.exec('BEGIN IMMEDIATE');
    try {
      // Limit journal growth and proposals independently of the number of turns.
      connection.prepare('DELETE FROM auto_capture_receipts WHERE captured_at < ?').run(now - 30 * 86400000);
      const already = connection.prepare('SELECT 1 FROM auto_capture_receipts WHERE key=?').get(key);
      const recent = connection.prepare('SELECT count(*) AS total FROM auto_capture_receipts WHERE session_id=? AND captured_at >= ?').get(sessionId, now - 86400000) as { total: number };
      const globalRecent = connection.prepare('SELECT count(*) AS total FROM auto_capture_receipts WHERE captured_at >= ?').get(now - 86400000) as { total: number };
      // Both ceilings are enforced atomically, across every conversation and
      // surviving restarts. Count proposals (including denied ones), not just saves.
      const accepted = !already && recent.total < 6 && globalRecent.total < AUTO_CAPTURE_DAILY_LIMIT;
      if (accepted) connection.prepare('INSERT INTO auto_capture_receipts VALUES (?,?,?)').run(key, sessionId, now);
      connection.exec('COMMIT');
      return accepted;
    } catch (error) { connection.exec('ROLLBACK'); throw error; }
  });
}
export async function brainGet(id: string): Promise<BrainMemory | null> {
  const row = open().prepare(`SELECT ${columns} FROM memories WHERE id=? AND deleted_at IS NULL`).get(id);
  return row ? decode(row) : null;
}
export async function brainList(limit = 1000): Promise<BrainMemory[]> {
  return open().prepare(`SELECT ${columns} FROM memories WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?`).all(Math.max(1, Math.min(limit, LIMIT))).map(decode);
}
/** The review screen shows only local automatic captures; never other user memories. */
export async function brainListAuto(limit = 200): Promise<BrainMemory[]> {
  return open().prepare(`SELECT ${columns} FROM memories WHERE deleted_at IS NULL
    AND json_extract(provenance, '$.source') = 'chat'
    AND EXISTS (SELECT 1 FROM json_each(memories.tags) WHERE json_each.value = 'auto')
    ORDER BY created_at DESC LIMIT ?`)
    .all(Math.max(1, Math.min(limit, 1000))).map(decode).filter(row => row.tags.includes('auto') && row.provenance.source === 'chat');
}

/** Reversible local tombstone: no network deletion and no loss of the original provenance. */
export async function brainUndoableDeleteAuto(id: string): Promise<boolean> {
  return serial(() => {
    const connection = open();
    const row = connection.prepare(`SELECT ${columns} FROM memories WHERE id = ? AND deleted_at IS NULL`).get(id);
    if (!row) return false;
    const memory = decode(row);
    if (memory.provenance.source !== 'chat' || !memory.tags.includes('auto')) return false;
    return connection.prepare('UPDATE memories SET deleted_at=? WHERE id=? AND deleted_at IS NULL').run(Date.now(), id).changes === 1;
  });
}
export async function brainRestoreAuto(id: string): Promise<BrainMemory | null> {
  return serial(() => {
    const connection = open();
    const row = connection.prepare(`SELECT ${columns} FROM memories WHERE id=? AND deleted_at IS NOT NULL`).get(id);
    if (!row) return null;
    const memory = decode(row);
    if (memory.provenance.source !== 'chat' || !memory.tags.includes('auto')) return null;
    // Only the exact user-invoked record may be restored. Don't overwrite a newer memory.
    const other = connection.prepare('SELECT id FROM memories WHERE content_hash=? AND id<>? AND deleted_at IS NULL').get(memory.contentHash, id);
    if (other) return null;
    connection.prepare('UPDATE memories SET deleted_at=NULL WHERE id=? AND deleted_at IS NOT NULL').run(id);
    return decode(connection.prepare(`SELECT ${columns} FROM memories WHERE id=?`).get(id)!);
  });
}
/** General recall intentionally excludes employee-scoped memories. */
export async function brainSearch(query: string, limit = 6): Promise<BrainMemory[]> {
  const tokens = clean(query).normalize('NFC').match(/[\p{L}\p{N}]{2,}/gu)?.slice(0, 12) ?? [];
  if (!tokens.length) return [];
  const expression = tokens.map(token => `"${token.replace(/"/g, '')}"`).join(' OR ');
  return open().prepare(`SELECT memories.* FROM memories JOIN memories_fts ON memories_fts.rowid = memories.rowid WHERE memories_fts MATCH ? AND memories.deleted_at IS NULL AND memories.scope NOT LIKE 'agent:%' ORDER BY bm25(memories_fts) LIMIT ?`).all(expression, Math.max(1, Math.min(limit, 12))).map(decode);
}

export type AgentMemoryKind = 'profile' | 'front' | 'decision' | 'sha' | 'next-step' | 'chat';
const agentKinds: readonly AgentMemoryKind[] = ['profile', 'front', 'decision', 'sha', 'next-step', 'chat'];
/** Agent memories reuse existing type/mode/scope and the existing unique content hash. */
export async function brainSaveAgent(name: string, kind: AgentMemoryKind, content: string, options: {
  title?: string; supersedes?: string; sessionId?: string; conversationId?: string; engine?: string; automatic?: boolean
} = {}, assertAuthorized?: () => void): Promise<BrainMemory> {
  return (await brainSaveAgentWithStatus(name, kind, content, options, assertAuthorized)).memory;
}
export async function brainSaveAgentWithStatus(name: string, kind: AgentMemoryKind, content: string, options: {
  title?: string; supersedes?: string; sessionId?: string; conversationId?: string; engine?: string; automatic?: boolean
} = {}, assertAuthorized?: () => void): Promise<{ memory: BrainMemory; created: boolean }> {
  const scope = brainAgentScope(name);
  if (!agentKinds.includes(kind)) throw new Error('Invalid Brain agent memory kind');
  return serial(() => {
    assertAuthorized?.();
    const connection = open();
    const tags = ['agent', kind, ...(options.automatic ? ['auto'] : []),
      ...(options.supersedes ? [`supersedes:${options.supersedes}`] : [])];
    const candidate = brainSaveSchema.parse({ content: clean(content), title: options.title ? clean(options.title) : undefined,
      ...(options.conversationId ? { subject: `chat:${options.conversationId}` } : {}),
      scope, tags, type: kind === 'next-step' ? 'procedural' : kind === 'front' || kind === 'sha' || kind === 'chat' ? 'episodic' : 'semantic',
      mode: kind === 'front' || kind === 'next-step' || kind === 'chat' ? 'short_term' : 'long_term',
      importance: kind === 'decision' || kind === 'next-step' ? 0.9 : 0.8,
      provenance: { source: 'chat', ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.engine ? { engine: options.engine } : {}) } });
    const contentHash = memoryHash(candidate);
    connection.exec('BEGIN IMMEDIATE');
    try {
      const previous = options.supersedes
        ? connection.prepare(`SELECT ${columns} FROM memories WHERE id=? AND scope=? AND deleted_at IS NULL`).get(options.supersedes, scope)
        : null;
      if (options.supersedes && !previous) throw new Error('Agent memory to supersede not found in this scope');
      const duplicate = connection.prepare(`SELECT ${columns} FROM memories WHERE content_hash=? AND deleted_at IS NULL`).get(contentHash);
      if (duplicate && (!previous || String(duplicate.id) !== String(previous.id))) {
        if (options.supersedes) throw new Error('Agent memory already exists; previous memory retained');
        connection.exec('COMMIT');
        return { memory: decode(duplicate), created: false };
      }
      // Undoable deletion is a user's opt-out; a later automatic turn cannot resurrect it.
      if (options.automatic && !options.supersedes) {
        const tombstone = connection.prepare(`SELECT ${columns} FROM memories WHERE content_hash=? AND deleted_at IS NOT NULL`).get(contentHash);
        if (tombstone) { connection.exec('COMMIT'); return { memory: decode(tombstone), created: false }; }
      }
      const count = connection.prepare('SELECT count(*) AS total FROM memories WHERE scope=? AND deleted_at IS NULL').get(scope) as { total: number };
      if (!previous && count.total >= AGENT_MEMORY_LIMIT) throw new Error('Agent memory limit reached');
      if ((connection.prepare('SELECT count(*) AS total FROM memories WHERE deleted_at IS NULL').get() as {total: number}).total >= LIMIT && !previous)
        throw new Error('Brain memory limit reached');
      const now = Date.now();
      if (previous) connection.prepare('UPDATE memories SET deleted_at=? WHERE id=?').run(now, String(previous.id));
      // A replacement of identical words still needs a distinct unique content hash;
      // update in place only when the user supplied an identical replacement.
      if (previous && String(previous.content_hash) === contentHash) {
        connection.prepare('UPDATE memories SET deleted_at=NULL, updated_at=? WHERE id=?').run(now, String(previous.id));
        connection.exec('COMMIT');
        return { memory: decode(connection.prepare(`SELECT ${columns} FROM memories WHERE id=?`).get(String(previous.id))!), created: false };
      }
      const memory = brainMemorySchema.parse({ ...candidate, id: randomUUID(), contentHash, createdAt: now, updatedAt: now });
      connection.prepare(`INSERT INTO memories (${columns}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        memory.id, memory.content, memory.title ?? null, memory.subject ?? null, JSON.stringify(memory.tags),
        memory.type, memory.mode, memory.importance, memory.scope, JSON.stringify(memory.provenance),
        memory.createdAt, memory.updatedAt, null, memory.contentHash, null);
      connection.exec('COMMIT');
      return { memory, created: true };
    } catch (error) { connection.exec('ROLLBACK'); throw error; }
  });
}

/** Agent retrieval cannot observe another agent, project, or global memory. */
export async function brainSearchAgent(name: string, query: string, limit = 6): Promise<BrainMemory[]> {
  const scope = brainAgentScope(name);
  const tokens = clean(query).normalize('NFC').match(/[\p{L}\p{N}]{2,}/gu)?.slice(0, 12) ?? [];
  if (!tokens.length) return [];
  const expression = tokens.map(token => `"${token.replace(/"/g, '')}"`).join(' OR ');
  const rows = open().prepare(`SELECT memories.* FROM memories JOIN memories_fts ON memories_fts.rowid=memories.rowid
    WHERE memories_fts MATCH ? AND memories.scope=? AND memories.deleted_at IS NULL
    ORDER BY bm25(memories_fts), memories.importance DESC,
      CASE memories.type WHEN 'procedural' THEN 0 WHEN 'semantic' THEN 1 ELSE 2 END,
      memories.updated_at DESC, memories.id ASC LIMIT ?`)
    .all(expression, scope, Math.max(1, Math.min(limit, 6))).map(decode);
  const found: BrainMemory[] = [];
  let remaining = 4000;
  for (const memory of rows) {
    const space = remaining - (memory.title?.length ?? 0);
    if (space < 30) break;
    const content = memory.content.slice(0, space);
    found.push({ ...memory, content });
    remaining -= content.length + (memory.title?.length ?? 0);
  }
  return found;
}

export async function brainListAgent(name: string): Promise<BrainMemory[]> {
  return open().prepare(`SELECT ${columns} FROM memories WHERE scope=? AND deleted_at IS NULL
    ORDER BY updated_at DESC, id ASC LIMIT ?`).all(brainAgentScope(name), AGENT_MEMORY_LIMIT).map(decode);
}

/** Explicit undo of one supersession; checks the entire exact chain before changing either row. */
export async function brainUndoAgentSupersede(name: string, replacementId: string): Promise<boolean> {
  const scope = brainAgentScope(name);
  return serial(() => {
    const connection = open();
    connection.exec('BEGIN IMMEDIATE');
    try {
      const row = connection.prepare(`SELECT ${columns} FROM memories WHERE id=? AND scope=? AND deleted_at IS NULL`).get(replacementId, scope);
      if (!row) { connection.exec('COMMIT'); return false; }
      const replacement = decode(row);
      const tag = replacement.tags.find(value => /^supersedes:[0-9a-f-]{36}$/i.test(value));
      const previous = tag ? connection.prepare(`SELECT ${columns} FROM memories WHERE id=? AND scope=? AND deleted_at IS NOT NULL`).get(tag.slice('supersedes:'.length), scope) : null;
      if (!previous) { connection.exec('COMMIT'); return false; }
      connection.prepare('UPDATE memories SET deleted_at=? WHERE id=?').run(Date.now(), replacement.id);
      connection.prepare('UPDATE memories SET deleted_at=NULL WHERE id=?').run(String(previous.id));
      connection.exec('COMMIT');
      return true;
    } catch (error) { connection.exec('ROLLBACK'); throw error; }
  });
}
export async function brainUpdate(id: string, changes: Partial<BrainSaveInput>): Promise<BrainMemory> {
  return serial(() => {
    const connection = open();
    const prior = connection.prepare(`SELECT ${columns} FROM memories WHERE id=? AND deleted_at IS NULL`).get(id);
    if (!prior) throw new Error('Memory not found');
    const old = decode(prior);
    const automatic = old.provenance.source === 'chat' && old.tags.includes('auto');
    const candidate = brainSaveSchema.parse({ content: old.content, title: old.title, subject: old.subject,
      tags: old.tags, type: old.type, mode: old.mode, importance: old.importance,
      scope: old.scope, provenance: old.provenance, ...changes,
      ...(automatic ? { tags: Array.from(new Set([...(changes.tags ?? old.tags), 'auto'])),
        scope: old.scope, provenance: old.provenance } : {}) });
    const content = clean(candidate.content);
    const contentHash = memoryHash({ ...candidate, content });
    connection.prepare(`UPDATE memories SET content=?, title=?, subject=?, tags=?, type=?, mode=?, importance=?, scope=?, provenance=?, updated_at=?, content_hash=? WHERE id=?`).run(
      content, candidate.title ? clean(candidate.title) : null, candidate.subject ? clean(candidate.subject) : null,
      JSON.stringify(candidate.tags.map(clean)), candidate.type, candidate.mode, candidate.importance,
      candidate.scope, JSON.stringify(candidate.provenance), Date.now(), contentHash, id);
    const row = connection.prepare(`SELECT ${columns} FROM memories WHERE id=?`).get(id);
    return decode(row!);
  });
}
export async function brainDelete(id: string): Promise<boolean> {
  // A generic Delete must never bypass Undo for an automatically saved memory.
  return serial(() => {
    const connection = open();
    const row = connection.prepare(`SELECT ${columns} FROM memories WHERE id=? AND deleted_at IS NULL`).get(id);
    if (!row) return false;
    const memory = decode(row);
    if (memory.provenance.source === 'chat' && memory.tags.includes('auto')) {
      return connection.prepare('UPDATE memories SET deleted_at=? WHERE id=? AND deleted_at IS NULL').run(Date.now(), id).changes === 1;
    }
    return connection.prepare('DELETE FROM memories WHERE id=?').run(id).changes === 1;
  });
}
export async function brainStatus(): Promise<{ available: boolean; count: number; bytes: number }> {
  try {
    const connection = open();
    const count = (connection.prepare('SELECT count(*) AS total FROM memories WHERE deleted_at IS NULL').get() as { total: number }).total;
    return { available: true, count, bytes: lstatSync(filePath).size };
  } catch { return { available: false, count: 0, bytes: 0 }; }
}
export async function brainDoctor(): Promise<{ available: boolean; quickCheck: boolean; fts: boolean }> {
  try {
    const connection = open();
    const quickCheck = connection.prepare('PRAGMA quick_check').all().every(row => row.quick_check === 'ok');
    connection.prepare(`SELECT count(*) AS total FROM memories_fts WHERE memories_fts MATCH 'brain'`).get();
    return { available: true, quickCheck, fts: true };
  } catch { return { available: false, quickCheck: false, fts: false }; }
}
/** Chat Marks H1b: records where a memory was synchronized; content is unchanged. */
export async function brainSetRemote(id: string, remote: NonNullable<BrainMemory['remote']>): Promise<boolean> {
  return serial(() => open().prepare('UPDATE memories SET remote=? WHERE id=?').run(JSON.stringify(brainMemorySchema.shape.remote.parse(remote)), id).changes > 0);
}
