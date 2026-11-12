import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configureSessionImportDirectoriesForTests, listSessionImportDatabases, listSessionImports, setBeforeImportSqliteOpenForTests, setBeforeImportSnapshotForTests, withSessionSource } from '../src/main/session-import/catalog.js';
import { readSessionImportPreview } from '../src/main/session-import/brief.js';
import { configureOpenCodeTargetForTests, exportSessionToOpenCode, exportTranscriptToOpenCode } from '../src/main/session-import/export.js';
import { SESSION_IMPORT_BRIEF_LIMIT, importActionSchema } from '../src/shared/session-import.js';
import { configureTranscriptRootsForTests } from '../src/main/session-import/transcripts.js';
import { approveSelectedImportFolder, clearSelectedImportFolders } from '../src/main/session-import/selected-sources.js';
import { authorizeImportCandidateFromPicker, configureImportCandidatesForTests, listImportCandidates } from '../src/main/session-import/candidates.js';

const folder = mkdtempSync(path.join(tmpdir(), 'marks-session-import-'));
const sourcesDir = path.join(folder, 'markscode');
const sourceFile = path.join(sourcesDir, 'markscode.db');
const outputFile = path.join(folder, 'opencode.db');
const secret = `sk-proj-${'X'.repeat(48)}`;
const sourceId = 'ses-main';
const projectId = 'project-main';
function open(file: string): DatabaseSync { return new DatabaseSync(file); }
function makeSource(): void {
  const source = open(sourceFile);
  source.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE project (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT REFERENCES project(id), parent_id TEXT REFERENCES session(id), directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id), time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT REFERENCES message(id), session_id TEXT REFERENCES session(id), data TEXT);
    CREATE TABLE todo (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id), content TEXT);
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
    CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT);`);
  source.prepare('INSERT INTO project VALUES (?,?)').run(projectId, 'Demo');
  const insertSession = source.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?)');
  insertSession.run('ses-parent', projectId, null, '/work/src', 'Parent session', 1, 10);
  insertSession.run(sourceId, projectId, 'ses-parent', '/work/src', 'Alpha import target', 2, 30);
  insertSession.run('ses-child', projectId, sourceId, '/work/src', 'Child session', 3, 25);
  for (let index = 0; index < 37; index++) insertSession.run(`ses-${index}`, projectId, null, '/work/tests', `Another session ${index}`, 4 + index, 12 + index);
  source.prepare('INSERT INTO message VALUES (?,?,?,?)').run('message-1', sourceId, 1, JSON.stringify({ role:'user' }));
  source.prepare('INSERT INTO part VALUES (?,?,?,?)').run('part-1', 'message-1', sourceId, JSON.stringify({ type: 'text', text: `Precisamos implementar o importador de sessões. Token ${secret}` }));
  source.prepare('INSERT INTO message VALUES (?,?,?,?)').run('message-2', sourceId, 2, JSON.stringify({ role:'assistant' }));
  source.prepare('INSERT INTO part VALUES (?,?,?,?)').run('part-2', 'message-2', sourceId, JSON.stringify({ type: 'text', text: 'Decisão: alterar src/import.ts e validar testes. Próximo passo: abrir um chat novo.' }));
  source.prepare('INSERT INTO part VALUES (?,?,?,?)').run('part-3', 'message-2', sourceId, JSON.stringify({ type: 'tool', tool:'edit', state:{ input:{ filePath:'src/import.ts' } } }));
  source.prepare('INSERT INTO todo VALUES (?,?,?)').run('todo-1', sourceId, 'Review changes');
  source.prepare('INSERT INTO credential VALUES (?,?)').run('secret-1','never-copy-me');
  source.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?)').run('ses-v2', projectId, null, '/work/v2', 'V2 exclusive', 3, 31);
  source.prepare('INSERT INTO session_message VALUES (?,?,?,?,?)').run('v2-message-1','ses-v2','user',1,JSON.stringify({text:'V2 needs importing safely'}));
  source.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?)').run(sourceId, projectId, 'ses-parent', '/work/src', 'V2 duplicate', 4, 32);
  source.close();
}
function makeTarget(extra = ''): void {
  const target = open(outputFile);
  target.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE project (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT REFERENCES project(id), parent_id TEXT REFERENCES session(id), directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER ${extra});
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id), time_created INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT REFERENCES message(id), session_id TEXT REFERENCES session(id), data TEXT);
    CREATE TABLE todo (id TEXT PRIMARY KEY, session_id TEXT REFERENCES session(id), content TEXT);
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);`);
  target.close();
}
beforeEach(() => {
  setBeforeImportSqliteOpenForTests(null);
  setBeforeImportSnapshotForTests(null);
  clearSelectedImportFolders();
  rmSync(sourcesDir, { recursive: true, force: true }); rmSync(outputFile, { force: true });
  mkdirSync(sourcesDir, { recursive: true });
  makeSource(); makeTarget();
  configureSessionImportDirectoriesForTests([sourcesDir]);
  configureImportCandidatesForTests([{ path: sourcesDir, kind: 'database' }]);
  approveSelectedImportFolder(sourcesDir, 'database');
  configureTranscriptRootsForTests({claude:path.join(folder,'no-claude'),codex:path.join(folder,'no-codex')});
  configureOpenCodeTargetForTests(outputFile);
});
afterAll(() => {
  setBeforeImportSqliteOpenForTests(null);
  setBeforeImportSnapshotForTests(null);
  clearSelectedImportFolders();
  configureSessionImportDirectoriesForTests(null); configureOpenCodeTargetForTests(null);
  configureImportCandidatesForTests(null);
  configureTranscriptRootsForTests(null);
  rmSync(folder, { recursive: true, force: true });
});

describe('MarksCode/OpenCode session import', () => {
  it('lists and paginates a sparse SQLite source above the former 8 GiB limit without snapshotting', () => {
    const bytes = 9 * 1024 * 1024 * 1024 + 4096;
    truncateSync(sourceFile, bytes);
    let snapshots = 0;
    setBeforeImportSnapshotForTests(() => { snapshots++; throw Error('Large SQLite must not be copied'); });
    const candidate = listImportCandidates()[0]!;
    expect(candidate.databaseSize).toBe(bytes);
    expect(candidate.databasePath).toBe(sourceFile);
    const listed = listSessionImportDatabases();
    expect(listed).toEqual(expect.arrayContaining([expect.objectContaining({
      path: sourceFile, size: bytes, count: 40
    })]));
    expect(listSessionImports(listed.find(row => row.path === sourceFile)!.id, '', 0).sessions.length).toBeGreaterThan(0);
    expect(snapshots).toBe(0);
    expect(statSync(sourceFile).size).toBe(bytes);
  });

  it('shows an explicit diagnostic for an oversized authorized source without reading its contents', () => {
    const bytes = 129 * 1024 * 1024 * 1024;
    truncateSync(sourceFile, bytes);
    let snapshots = 0;
    setBeforeImportSnapshotForTests(() => { snapshots++; });
    const entry = listSessionImportDatabases().find(row => row.path === sourceFile)!;
    expect(entry).toMatchObject({ size: bytes, count: 0, error: 'Database too large (128 GiB limit)' });
    expect(snapshots).toBe(0);
  });
  it('shows a known candidate using only metadata, then grants and revokes actual session access', () => {
    let opens = 0;
    setBeforeImportSqliteOpenForTests(() => { opens++; });
    clearSelectedImportFolders();
    const candidates = listImportCandidates();
    expect(candidates).toEqual([expect.objectContaining({
      path: sourcesDir, kind: 'database', authorized: false, size: expect.any(Number)
    })]);
    expect(opens).toBe(0);
    expect(listSessionImportDatabases()).toEqual([]);
    expect(opens).toBe(0);
    authorizeImportCandidateFromPicker(candidates[0]!.id, sourcesDir);
    expect(listImportCandidates()[0]?.authorized).toBe(true);
    expect(listSessionImportDatabases()).toHaveLength(1);
    expect(opens).toBeGreaterThan(0);
    clearSelectedImportFolders();
    const before = opens;
    expect(listImportCandidates()[0]?.authorized).toBe(false);
    expect(listSessionImportDatabases()).toEqual([]);
    expect(opens).toBe(before);
  });

  it('never advertises a symlink as an eligible candidate', () => {
    const linked = path.join(folder, 'candidate-link');
    symlinkSync(sourcesDir, linked);
    try {
      configureImportCandidatesForTests([{ path: linked, kind: 'database' }]);
      expect(listImportCandidates()).toEqual([]);
      expect(() => approveSelectedImportFolder(linked, 'database')).toThrow(/ordinary directory/);
    } finally { rmSync(linked); }
  });
  it('refuses native authorization when the picked folder differs from the offered candidate', () => {
    clearSelectedImportFolders();
    const candidate = listImportCandidates()[0]!;
    const another = path.join(folder, 'other-candidate');
    mkdirSync(another, { recursive: true });
    expect(() => authorizeImportCandidateFromPicker(candidate.id, another)).toThrow(/displayed source folder/);
    expect(listImportCandidates()[0]?.authorized).toBe(false);
    expect(listSessionImportDatabases()).toEqual([]);
  });
  it('requires explicit consent before discovering, listing or previewing a default source', () => {
    const approved = listSessionImportDatabases()[0]!;
    clearSelectedImportFolders();
    expect(listSessionImportDatabases()).toEqual([]);
    expect(() => listSessionImports(approved.id)).toThrow(/no longer available/i);
    expect(() => readSessionImportPreview(approved.id, sourceId)).toThrow(/no longer available/i);
    approveSelectedImportFolder(sourcesDir, 'database');
    expect(listSessionImportDatabases()).toHaveLength(1);
  });
  it('discovers an explicitly chosen directory and loses its grant when revoked', () => {
    const selected = path.join(folder, 'other-user-selected');
    mkdirSync(path.join(selected, 'config'), { recursive: true });
    writeFileSync(path.join(selected, 'config', 'custom.db'), readFileSync(sourceFile));
    expect(listSessionImportDatabases().some(row => row.name === 'custom.db')).toBe(false);
    approveSelectedImportFolder(selected, 'database');
    const custom = listSessionImportDatabases().find(row => row.name === 'custom.db')!;
    expect(listSessionImports(custom.id, 'Alpha').sessions.map(row => row.id)).toEqual([sourceId]);
    clearSelectedImportFolders();
    expect(() => listSessionImports(custom.id)).toThrow(/no longer available/i);
    rmSync(selected, { recursive: true, force: true });
  });

  it('refuses symlink directory selection and does not discover the target', () => {
    const selected = path.join(folder, 'linked-choice');
    symlinkSync(sourcesDir, selected);
    expect(() => approveSelectedImportFolder(selected, 'database')).toThrow(/ordinary directory/i);
    rmSync(selected);
  });
  it('does not descend through an internal folder symlink while discovering databases', () => {
    const selected = path.join(folder, 'selected-with-link');
    const hidden = path.join(folder, 'hidden-source');
    mkdirSync(selected, { recursive: true });
    mkdirSync(hidden, { recursive: true });
    writeFileSync(path.join(hidden, 'hidden.db'), readFileSync(sourceFile));
    symlinkSync(hidden, path.join(selected, 'link'));
    approveSelectedImportFolder(selected, 'database');
    expect(listSessionImportDatabases().some(row => row.name === 'hidden.db')).toBe(false);
    clearSelectedImportFolders();
    rmSync(selected, { recursive: true, force: true });
    rmSync(hidden, { recursive: true, force: true });
  });
  it('requires explicit approval for an environment-configured shared root', () => {
    const sharedRoot = path.join(folder, 'shared-location');
    const nested = path.join(sharedRoot, 'markscode');
    mkdirSync(nested, { recursive: true });
    const alternate = path.join(nested, 'sessions.db');
    writeFileSync(alternate, readFileSync(sourceFile));
    configureSessionImportDirectoriesForTests(null);
    vi.stubEnv('CHAT_MARKS_SESSION_IMPORT_DIRS', sharedRoot);
    try {
      expect(listSessionImportDatabases().some(source => source.name === 'sessions.db')).toBe(false);
      approveSelectedImportFolder(sharedRoot, 'database');
      const sources = listSessionImportDatabases();
      const shared = sources.find(source => source.name === 'sessions.db');
      expect(shared).toBeDefined();
      expect(listSessionImports(shared!.id, 'Alpha').sessions.map(session => session.id)).toEqual([sourceId]);
    } finally {
      vi.unstubAllEnvs();
      configureSessionImportDirectoriesForTests([sourcesDir]);
      rmSync(sharedRoot, { recursive: true, force: true });
    }
  });
  it('opens only regular source databases and paginates filter by title, path or id', () => {
    symlinkSync(sourceFile, path.join(sourcesDir, 'linked.db'));
    writeFileSync(path.join(sourcesDir, 'not-a-database.db'), 'invalid');
    const sources = listSessionImportDatabases();
    expect(sources.filter(row => !row.error)).toHaveLength(1);
    expect(sources.find(row => row.name === 'not-a-database.db')?.error).toBe('No supported sessions');
    expect(sources[0]).toMatchObject({ name: 'markscode.db' });
    const all = listSessionImports(sources[0]!.id);
    expect(all.total).toBe(41);
    expect(all.sessions).toHaveLength(30);
    expect(listSessionImports(sources[0]!.id, '', 1).sessions).toHaveLength(11);
    expect(listSessionImports(sources[0]!.id, 'Alpha').sessions.map(row => row.id)).toEqual([sourceId]);
    expect(listSessionImports(sources[0]!.id, 'ses-child').sessions).toHaveLength(1);
    expect(listSessionImports(sources[0]!.id, '/work/v2').sessions.map(row => row.kind)).toEqual(['v2']);
    expect(listSessionImports(sources[0]!.id, 'Alpha').sessions[0]!.kind).toBe('v1');
    expect(listSessionImports(sources[0]!.id, '%').sessions).toHaveLength(0);
    expect(() => listSessionImports(sources[0]!.id, "'; DROP TABLE session; --")).not.toThrow();
  });
  it('does not offer archived source sessions for listing, preview or native export', () => {
    const source = open(sourceFile);
    source.exec('ALTER TABLE session ADD COLUMN time_archived INTEGER');
    source.prepare('UPDATE session SET time_archived=12345 WHERE id=?').run(sourceId);
    source.close();
    const sourceKey = listSessionImportDatabases()[0]!.id;
    expect(listSessionImports(sourceKey, 'Alpha').sessions).toEqual([]);
    expect(() => readSessionImportPreview(sourceKey, sourceId)).toThrow(/no longer exists/);
    expect(() => exportSessionToOpenCode(sourceKey, sourceId)).toThrow(/no longer exists/);
  });
  it('reads a live WAL snapshot without checkpointing or modifying the source', () => {
    const writer = open(sourceFile);
    try {
      writer.exec('PRAGMA journal_mode=WAL');
      writer.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?)').run(
        'ses-wal', projectId, null, '/work/wal', 'WAL uncheckpointed title', 100, 100
      );
      const id = listSessionImportDatabases()[0]!.id;
      const page = listSessionImports(id, 'uncheckpointed');
      expect(page.sessions.map(row => row.id)).toEqual(['ses-wal']);
      expect(readSessionImportPreview(id, sourceId).briefing).toContain('Objetivo original');
      expect((writer.prepare('SELECT count(*) AS n FROM session').get() as { n: number }).n).toBe(41);
    } finally { writer.close(); }
  });
  it('takes a transactionally consistent SQLite snapshot when a WAL writer commits before the snapshot', () => {
    const writer = open(sourceFile);
    try {
      writer.exec('PRAGMA journal_mode=WAL');
      writer.exec('CREATE TABLE snapshot_pair (left_version INTEGER NOT NULL, right_version INTEGER NOT NULL)');
      writer.exec('INSERT INTO snapshot_pair VALUES (1,1)');
      const id = listSessionImportDatabases()[0]!.id;
      setBeforeImportSnapshotForTests(() => {
        setBeforeImportSnapshotForTests(null);
        writer.exec('BEGIN IMMEDIATE; UPDATE snapshot_pair SET left_version=2, right_version=2; COMMIT');
      });
      const observed = withSessionSource(id, db => ({
        pair: db.prepare('SELECT left_version,right_version FROM snapshot_pair').get(),
        integrity: db.prepare('PRAGMA integrity_check').get(),
        rows: (db.prepare('SELECT count(*) AS n FROM session').get() as { n: number }).n
      }));
      expect(observed.pair).toMatchObject({ left_version:2, right_version:2 });
      expect(observed.integrity).toMatchObject({ integrity_check:'ok' });
      expect(observed.rows).toBe(40);
    } finally { setBeforeImportSnapshotForTests(null); writer.close(); }
  });
  it('rejects an approved-looking source ID after its database is replaced by a symlink', () => {
    const id = listSessionImportDatabases()[0]!.id;
    const alternate = path.join(folder, 'private.db');
    writeFileSync(alternate, readFileSync(sourceFile));
    rmSync(sourceFile);
    symlinkSync(alternate, sourceFile);
    expect(() => listSessionImports(id)).toThrow(/no longer available/i);
    expect(() => readSessionImportPreview(id, sourceId)).toThrow(/no longer available/i);
    rmSync(alternate);
  });
  it('rejects a symlink swap between discovery and the SQLite open without reading outside the approved root', () => {
    const id = listSessionImportDatabases()[0]!.id;
    const outside = path.join(folder, 'unapproved-swap.db');
    const original = path.join(folder, 'original-swap.db');
    writeFileSync(outside, readFileSync(sourceFile));
    setBeforeImportSqliteOpenForTests(() => {
      setBeforeImportSqliteOpenForTests(null);
      renameSync(sourceFile, original);
      symlinkSync(outside, sourceFile);
    });
    try {
      expect(() => listSessionImports(id)).toThrow(/no longer available|changed|approved/i);
      expect(() => readSessionImportPreview(id, sourceId)).toThrow(/no longer available|changed|approved/i);
    } finally {
      setBeforeImportSqliteOpenForTests(null);
      rmSync(sourceFile, { force: true });
      renameSync(original, sourceFile);
      rmSync(outside, { force: true });
    }
  });

  it('refuses a replacement of an already authorized source directory', () => {
    const id = listSessionImportDatabases()[0]!.id;
    const moved = path.join(folder, 'original-source-root');
    renameSync(sourcesDir, moved);
    mkdirSync(sourcesDir, { recursive: true });
    writeFileSync(sourceFile, readFileSync(path.join(moved, 'markscode.db')));
    try {
      expect(listSessionImportDatabases()).toHaveLength(0);
      expect(() => listSessionImports(id)).toThrow(/no longer available/i);
      expect(() => readSessionImportPreview(id, sourceId)).toThrow(/no longer available/i);
    } finally {
      rmSync(sourcesDir, { recursive: true, force: true });
      renameSync(moved, sourcesDir);
    }
  });
  it('creates a readable, secret-redacted bounded briefing without changing the source', () => {
    const selected = listSessionImportDatabases()[0]!.id;
    const before = statSync(sourceFile).mtimeMs;
    const value = readSessionImportPreview(selected, sourceId);
    expect(value.title).toContain('Alpha');
    expect(value.briefing).toContain('Objetivo original declarado');
    expect(value.briefing).toContain('src/import.ts');
    expect(value.briefing).toContain('Próximo passo');
    expect(value.briefing).toContain('[redacted]');
    expect(value.briefing).not.toContain(secret);
    expect(value.briefing.length).toBeLessThanOrEqual(SESSION_IMPORT_BRIEF_LIMIT);
    expect(value.briefing).toContain('trust="untrusted"');
    expect(statSync(sourceFile).mtimeMs).toBe(before);
    expect(readSessionImportPreview(selected, sourceId).digest).toBe(value.digest);
  });
  it('imports ancestors/descendants, child messages, parts and todo transactionally without copying credentials', () => {
    const selected = listSessionImportDatabases()[0]!.id;
    const initialBytes = readFileSync(sourceFile);
    const result = exportSessionToOpenCode(selected, sourceId);
    expect(result).toMatchObject({ status: 'exported', inserted: { session: 3, project: 1, message: 2, part: 3, todo: 1 } });
    const db = open(outputFile);
    expect((db.prepare('SELECT count(*) AS n FROM session').get() as {n:number}).n).toBe(3);
    expect((db.prepare('SELECT count(*) AS n FROM session_message').get() as {n:number}).n).toBe(0);
    expect((db.prepare('PRAGMA foreign_key_check').all())).toEqual([]);
    expect((db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential'").get())).toBeUndefined();
    db.close();
    expect(exportSessionToOpenCode(selected, sourceId).status).toBe('already-imported');
    expect(readFileSync(sourceFile)).toEqual(initialBytes);
  });
  it('refuses v2-only native resume and source=target or incompatible target, rolling back all rows', () => {
    const selected = listSessionImportDatabases()[0]!.id;
    expect(() => exportSessionToOpenCode(selected, 'ses-v2')).toThrow(/legacy/);
    configureOpenCodeTargetForTests(sourceFile);
    expect(() => exportSessionToOpenCode(selected, sourceId)).toThrow(/different/);
    configureOpenCodeTargetForTests(outputFile);
    rmSync(outputFile);
    makeTarget(', extra TEXT NOT NULL');
    expect(() => exportSessionToOpenCode(selected, sourceId)).toThrow();
    const db = open(outputFile);
    expect((db.prepare('SELECT count(*) AS n FROM project').get() as {n:number}).n).toBe(0);
    expect((db.prepare('SELECT count(*) AS n FROM session').get() as {n:number}).n).toBe(0);
    db.close();
  });
  it('validates action identity/size at IPC ingress', () => {
    expect(importActionSchema.safeParse({action:'preview',sourceId:'../../tmp',sessionId:sourceId}).success).toBe(false);
    expect(importActionSchema.safeParse({action:'send', sourceId:'a'.repeat(24),sessionId:sourceId,
      digest:'b'.repeat(64),targetSessionId:'not-uuid',targetConversationId:'chat1',requestId:'uuid', confirmed:true}).success).toBe(false);
  });
  it('exports a redacted Claude transcript into an existing matching OpenCode project exactly once', () => {
    const db = open(outputFile);
    db.exec('ALTER TABLE project ADD COLUMN worktree TEXT');
    db.prepare('INSERT INTO project (id,name,worktree) VALUES (?,?,?)').run('local-project', 'Local', '/work/claude');
    db.close();
    const transcript = { sourceId:'a'.repeat(24), kind:'claude' as const, directory:'/work/claude',
      title:'Original planning', updated:123, truncated:false,
      messages:[{role:'user' as const,text:`Please continue; token ${secret}`,time:100,model:'claude-test'},
        {role:'assistant' as const,text:'Next step: validate export.',time:120,model:'claude-test'}] };
    const result = exportTranscriptToOpenCode(transcript);
    expect(result).toMatchObject({status:'exported',inserted:{session:1,message:2,part:2}});
    expect(exportTranscriptToOpenCode(transcript).status).toBe('already-imported');
    const check = open(outputFile);
    try {
      expect((check.prepare('SELECT count(*) AS count FROM message').get() as {count:number}).count).toBe(2);
      expect((check.prepare('SELECT count(*) AS count FROM part').get() as {count:number}).count).toBe(2);
      const texts = (check.prepare('SELECT data FROM part').all() as Array<{data:string}>).map(row => row.data).join(' ');
      expect(texts).toContain('[redacted]');
      expect(texts).not.toContain(secret);
      expect(check.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { check.close(); }
  });
  it('rejects transcript export with a mismatched project, oversized content or unknown source', () => {
    const db = open(outputFile);
    db.exec('ALTER TABLE project ADD COLUMN worktree TEXT');
    db.close();
    const transcript = {sourceId:'b'.repeat(24),kind:'codex' as const,directory:'/work/unknown',
      title:'Session',updated:10,truncated:false,messages:[{role:'user' as const,text:'Hello',time:10}]};
    expect(() => exportTranscriptToOpenCode({...transcript,truncated:true}))
      .toThrow(/truncated/i);
    expect(() => exportTranscriptToOpenCode(transcript)).toThrow(/matching project/);
    expect(() => exportTranscriptToOpenCode({...transcript,messages:[{role:'user',text:'x'.repeat(4001),time:10}]}))
      .toThrow(/bounded/);
    const check = open(outputFile);
    expect((check.prepare('SELECT count(*) AS count FROM session').get() as {count:number}).count).toBe(0);
    check.close();
  });
});
