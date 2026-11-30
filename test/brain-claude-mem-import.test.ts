import { describe, expect, it, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, chmodSync, writeFileSync, symlinkSync, linkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SessionSummary, SessionEvent } from '../src/shared/session.js';

vi.mock('../src/main/session/store.js', () => ({ indexedSessions: vi.fn(), readEvents: vi.fn(), onCommittedTurnEnd: vi.fn(() => () => undefined) }));
import { onCommittedTurnEnd } from '../src/main/session/store.js';
import { configureClaudeMemImport, sanitizedClaudeMemText, runClaudeMemImportBatch, claudeMemImportStatus,
  waitForClaudeMemImportIdle, startClaudeMemAutoImport, stopClaudeMemAutoImport, deleteClaudeMemSessionRecords,
  configureClaudeMemImportDeletionEvidence, type ClaudeMemRecord } from '../src/main/brain/claude-mem-import.js';
import { brainSave, configureBrainForTests } from '../src/main/brain/store.js';
import { markClaudeMemDeletionJournalActivated, recordClaudeMemSaveAttempt } from '../src/main/brain/claude-mem-deletion-journal.js';

const session = (id: string, slot: 1 | 2 | 3, archived = false): SessionSummary => ({ id, slot,
  slotAuthorityEpoch: 'epoch-1', conversationId: `conversation-${id}`, ...(archived ? { archivedAt: 123 } : {}) } as SessionSummary);
const msg = (seq: number, text: string, kind: 'user_message' | 'assistant_message' = 'user_message', agent?: string): SessionEvent => ({
  kind, seq, time: 123, ...(agent ? { agent } : {}), messageId: `message-${seq}`, message: { text, truncated: false, chars: text.length }
} as SessionEvent);
const folders: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  configureClaudeMemImport(null);
  configureClaudeMemImportDeletionEvidence(null, null);
  configureBrainForTests(path.join(tmpdir(), 'marks-brain-unused.sqlite'));
  vi.mocked(onCommittedTurnEnd).mockReset().mockImplementation(() => () => undefined);
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('native claude-mem backfill isolation and retry', () => {
  it('refuses to ingest without a configured local worker sink', async () => {
    await expect(claudeMemImportStatus()).resolves.toMatchObject({ state: 'unavailable' });
    await expect(runClaudeMemImportBatch()).rejects.toThrow(/not configured/);
  });
  it('excludes private blocks, unclosed private tags and secret-bearing messages', () => {
    expect(sanitizedClaudeMemText('hello <private>do not index this</private> public world')).toBe('hello  public world');
    expect(sanitizedClaudeMemText('public <private>outer <private>inner</private> still private</private> visible')).toBe('public  visible');
    expect(sanitizedClaudeMemText('<private>never disclose')).toBeNull();
    expect(sanitizedClaudeMemText('password: super-secret-value')).toBeNull();
  });
  it('restarts from durable cursors with stable IDs and separate slot namespaces', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-fixture-')); folders.push(folder);
    const checkpointFile = path.join(folder, 'checkpoint.json');
    const rows = [session('session-0001', 1), session('session-0002', 2, true)];
    const events = new Map([
      ['session-0001', [msg(1, 'The local project uses a simple design.'), msg(2, '<private>hidden message</private>')]],
      ['session-0002', [msg(1, 'The archived project has a public decision.')]]
    ]);
    const captured = new Map<string, ClaudeMemRecord>();
    const sink = async (record: ClaudeMemRecord): Promise<void> => { captured.set(record.id, record); };
    const source = { list: async () => rows,
      read: async (id: string, from: number, limit: number) => (events.get(id) ?? []).filter(row => row.seq >= from).slice(0, limit) };
    configureClaudeMemImport({ checkpointFile, sink, source });
    await runClaudeMemImportBatch(1);
    expect(captured.size).toBe(1);
    const firstId = [...captured.keys()][0];
    // Restart from the same durable checkpoint and resume in bounded batches.
    configureClaudeMemImport(null);
    configureClaudeMemImport({ checkpointFile, sink, source });
    await runClaudeMemImportBatch(3);
    await runClaudeMemImportBatch(3); // prove end-of-session with an empty read
    const status = await claudeMemImportStatus();
    expect(status).toMatchObject({ done: 2, total: 2, imported: 2, skipped: 1 });
    expect(captured.size).toBe(2);
    expect(captured.has(firstId!)).toBe(true);
    expect(new Set([...captured.values()].map(record => record.namespace))).toEqual(new Set(['slot:1', 'slot:2']));
    expect([...captured.values()].find(record => record.namespace === 'slot:2')?.source).toBe('archived');
    expect(JSON.parse(readFileSync(checkpointFile, 'utf8')).version).toBe(1);
  });
  it('reports archived progress from checkpoints and resolves excluded archived identities once', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-archived-progress-')); folders.push(folder);
    const completed = session('session-archived-01', 1, true);
    const unprocessed = session('session-archived-02', 2, true);
    const excluded = { ...session('session-archived-03', 1, true), slot: 9 } as unknown as SessionSummary;
    const native = session('session-native-01', 1);
    const rows = [completed, unprocessed, excluded, native];
    const source = { list: async () => rows, read: async (id: string) => id === completed.id ? [] : id === unprocessed.id ? [msg(1, 'Archived but still pending.')] : [] };
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink: async () => undefined, source });
    await runClaudeMemImportBatch(1);
    const status = await claudeMemImportStatus();
    expect(status).toMatchObject({ total: 4, done: 2, archivedTotal: 3, archivedDone: 2 });
    expect(status.archivedDone).toBeLessThanOrEqual(status.archivedTotal);
  });
  it('reopens a completed import when a new eligible session appears', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-new-session-')); folders.push(folder);
    const rows = [session('session-0001', 1)];
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink: async () => undefined,
      source: { list: async () => rows, read: async () => [] } });
    await runClaudeMemImportBatch();
    expect(await claudeMemImportStatus()).toMatchObject({ state: 'done', done: 1, total: 1 });
    rows.push(session('session-0002', 2));
    expect(await claudeMemImportStatus()).toMatchObject({ state: 'idle', done: 1, total: 2 });
  });
  it('stages explicit deletion durably and discovers/deletes legacy observations after a failed remote delete', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-delete-')); folders.push(folder);
    configureClaudeMemImportDeletionEvidence(path.join(folder, 'checkpoint.json'), path.join(folder, 'deletion-journal.json'));
    markClaudeMemDeletionJournalActivated();
    configureBrainForTests(path.join(folder, 'brain.sqlite'));
    await brainSave({ content: 'Initialize only the isolated test database.' });
    const deleted: string[] = [];
    let fail = true;
    const options = { checkpointFile: path.join(folder, 'checkpoint.json'), sink: async () => undefined,
      discoverSink: async (id: string) => id === 'session-0001' ? [{ id: '81' }, { id: '82' }] : [],
      deleteSink: async (id: string) => { deleted.push(id); if (fail) throw new Error('offline'); },
      source: { list: async () => [], read: async () => [] } };
    configureClaudeMemImport(options);
    await expect(deleteClaudeMemSessionRecords('session-0001')).resolves.toBe(3);
    expect(deleted).toEqual(['81']);
    expect(await claudeMemImportStatus()).toMatchObject({ pendingDeletes: 3 });
    fail = false;
    await deleteClaudeMemSessionRecords('session-0001');
    expect(deleted).toEqual(['81', '81', '82']);
    expect(await claudeMemImportStatus()).toMatchObject({ pendingDeletes: 0 });
  });
  it('does not create a Brain database when the integration was never initialized', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-no-db-')); folders.push(folder);
    const database = path.join(folder, 'brain.sqlite');
    configureBrainForTests(database);
    configureClaudeMemImportDeletionEvidence(path.join(folder, 'checkpoint.json'), path.join(folder, 'deletion-journal.json'));
    await expect(deleteClaudeMemSessionRecords('session-0001')).resolves.toBe(0);
    expect(existsSync(database)).toBe(false);
  });
  it('keeps cleanup visible if Brain DB was lost after integration activation, then rehydrates it', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-lost-db-')); folders.push(folder);
    const database = path.join(folder, 'brain.sqlite');
    configureBrainForTests(database);
    configureClaudeMemImportDeletionEvidence(path.join(folder, 'checkpoint.json'), path.join(folder, 'deletion-journal.json'));
    markClaudeMemDeletionJournalActivated();
    await expect(deleteClaudeMemSessionRecords('session-0001')).resolves.toBe(1);
    expect(existsSync(database)).toBe(false);
    expect(await claudeMemImportStatus()).toMatchObject({ pendingDeletes: 1 });
    configureBrainForTests(database);
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink: async () => undefined,
      discoverSink: async () => [], deleteSink: async () => undefined,
      source: { list: async () => [], read: async () => [] } });
    await runClaudeMemImportBatch();
    expect(existsSync(database)).toBe(true);
    expect(await claudeMemImportStatus()).toMatchObject({ pendingDeletes: 0 });
  });
  it('keeps an ambiguous timed-out save pending until a later scan finds and deletes its delayed commit', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-late-save-')); folders.push(folder);
    const sessionId = 'session-late-001'; const fingerprint = 'd'.repeat(64);
    configureBrainForTests(path.join(folder, 'brain.sqlite'));
    await brainSave({ content: 'Initialize isolated fixture database.' });
    configureClaudeMemImportDeletionEvidence(path.join(folder, 'checkpoint.json'), path.join(folder, 'deletion-journal.json'));
    markClaudeMemDeletionJournalActivated();
    recordClaudeMemSaveAttempt(sessionId, fingerprint);
    let scan = 0; const deleted: string[] = [];
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink: async () => '901',
      discoverSink: async () => ++scan === 1 ? [] : [{ id: '901', sourceFingerprint: fingerprint }],
      deleteSink: async id => { deleted.push(id); }, source: { list: async () => [], read: async () => [] } });
    await deleteClaudeMemSessionRecords(sessionId);
    expect(scan).toBe(1); expect(deleted).toEqual([]);
    expect(await claudeMemImportStatus()).toMatchObject({ pendingDeletes: 3 });
    await runClaudeMemImportBatch();
    expect(scan).toBe(2); expect(deleted).toEqual(['901']);
    expect(await claudeMemImportStatus()).toMatchObject({ pendingDeletes: 0 });
  });
  it('blocks a live turn captured after deletion cleanup has completed', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-delete-capture-race-')); folders.push(folder);
    const id = 'session-delete-race-01';
    const current = { ...session(id, 1), timelineTurns: { 'race-turn': { origin: 1, time: 123, questionId: 'message-1' } } } as SessionSummary;
    configureBrainForTests(path.join(folder, 'brain.sqlite'));
    await brainSave({ content: 'Initialize isolated fixture database.' });
    configureClaudeMemImportDeletionEvidence(path.join(folder, 'checkpoint.json'), path.join(folder, 'deletion-journal.json'));
    markClaudeMemDeletionJournalActivated();
    const sink = vi.fn(async () => '902');
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink,
      discoverSink: async () => [], deleteSink: async () => undefined,
      source: { list: async () => [current], lookup: async () => current, read: async () => [msg(1, 'Must remain deleted.')] } });
    const listener = vi.mocked(onCommittedTurnEnd).mock.lastCall?.[0];
    await expect(deleteClaudeMemSessionRecords(id)).resolves.toBe(0);
    listener!(id, current.conversationId!, { kind: 'turn_end', seq: 1, time: 123, turnId: 'race-turn', outcome: 'completed' } as Extract<SessionEvent, { kind: 'turn_end' }>);
    await vi.waitFor(() => expect(claudeMemImportStatus()).resolves.toMatchObject({ state: 'error' }));
    expect(sink).not.toHaveBeenCalled();
  });
  it('keeps event IDs stable across a resumed conversation and slot-authority epoch', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-resume-id-')); folders.push(folder);
    const id = 'session-resume-001';
    let current = session(id, 1);
    const writes: ClaudeMemRecord[] = [];
    const event = msg(1, 'A decision that remains the same after compact and resume.');
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink: async record => { writes.push(record); },
      source: { list: async () => [current], lookup: async () => current, read: async (_id, from) => from > 1 ? [] : [event] } });
    await runClaudeMemImportBatch();
    await runClaudeMemImportBatch();
    current = { ...session(id, 1), conversationId: 'replacement-conversation', slotAuthorityEpoch: 'epoch-2' };
    await runClaudeMemImportBatch();
    expect(writes).toHaveLength(2);
    expect(writes[0]!.id).toBe(writes[1]!.id);
    expect(writes[0]!.namespace).toBe(writes[1]!.namespace);
  });
  it('rejects foreign viewer URLs and slot changes before crossing the sink', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-fixture-')); folders.push(folder);
    const id = 'session-0004'; let current = session(id, 1); let delivered = 0;
    const config = { checkpointFile: path.join(folder, 'checkpoint.json'),
      sink: async (_record: ClaudeMemRecord) => { delivered++; },
      source: { list: async () => [current], lookup: async () => current,
        read: async () => [msg(1, 'A safe public event from the original slot.')] } };
    expect(() => configureClaudeMemImport({ ...config, viewerUrl: 'http://example.com:8833/' })).toThrow(/viewer/);
    expect(() => configureClaudeMemImport({ ...config, viewerUrl: 'http://127.0.0.1:8701/' })).toThrow(/viewer/);
    configureClaudeMemImport({ ...config, viewerUrl: 'http://127.0.0.1:38333/viewer' });
    expect((await claudeMemImportStatus()).viewerUrl).toBe('http://127.0.0.1:38333/viewer');
    const oldRead = config.source.read;
    config.source.read = async () => { current = session(id, 2); return oldRead(); };
    await expect(runClaudeMemImportBatch()).rejects.toThrow(/local import failed/);
    expect(delivered).toBe(0);
  });
  it('rejects an A-to-B-to-A historical rebind when the persisted epoch changed', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-epoch-fence-')); folders.push(folder);
    const id = 'session-epoch-fence'; let current = session(id, 1);
    const delivered: ClaudeMemRecord[] = [];
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink: async record => { delivered.push(record); },
      source: { list: async () => [current], lookup: async () => current,
        read: async () => {
          current = { ...session(id, 2), slotAuthorityEpoch: 'epoch-2' };
          current = { ...session(id, 1), slotAuthorityEpoch: 'epoch-3' };
          return [msg(1, 'Must not cross a changed epoch.')];
        } } });
    await expect(runClaudeMemImportBatch()).rejects.toThrow(/local import failed/);
    expect(delivered).toHaveLength(0);
  });
  it('separates valid legacy history from malformed identities in progress', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-fixture-')); folders.push(folder);
    const noSlot = { ...session('session-0005', 1, true), slot: undefined, slotAuthorityEpoch: undefined } as SessionSummary;
    const slotWithoutEpoch = { ...session('session-0006', 2), slotAuthorityEpoch: undefined } as SessionSummary;
    const slotWithEpoch = session('session-0007', 2);
    const invalidSlot = { ...session('session-0008', 1), slot: 4 } as unknown as SessionSummary;
    const invalidId = { ...session('bad id', 1), slot: undefined, slotAuthorityEpoch: undefined } as unknown as SessionSummary;
    const received: ClaudeMemRecord[] = [];
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'),
      sink: async record => { received.push(record); },
      source: { list: async () => [noSlot, slotWithoutEpoch, slotWithEpoch, invalidSlot, invalidId],
        lookup: async id => [noSlot, slotWithoutEpoch, slotWithEpoch, invalidSlot, invalidId].find(row => row.id === id) ?? null,
        read: async (id, from) => from > 1 ? [] : [msg(1, `Public historical message for ${id}.`)] } });
    expect(await claudeMemImportStatus()).toMatchObject({ total: 5, done: 2, historySessions: 2, excludedSessions: 2 });
    await runClaudeMemImportBatch(8);
    await runClaudeMemImportBatch(8);
    const status = await claudeMemImportStatus();
    expect(status).toMatchObject({ total: 5, done: 5, historySessions: 2, excludedSessions: 2, imported: 3 });
    expect(received.map(row => row.namespace).sort()).toEqual(['history', 'history', 'slot:2']);
    expect(received.find(row => row.namespace === 'history')?.source).toBe('archived');
    expect(received.find(row => row.namespace === 'slot:2')?.sessionId).toBe('session-0007');
  });
  it('keeps the progress denominator on the full source session count', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-progress-')); folders.push(folder);
    const rows = Array.from({ length: 740 }, (_, index) => {
      const id = `progress-session-${String(index).padStart(4, '0')}`;
      return index < 3 ? ({ ...session(id, 1), slot: 9 } as unknown as SessionSummary) : session(id, ((index % 3) + 1) as 1 | 2 | 3);
    });
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink: async () => undefined,
      source: { list: async () => rows, read: async () => [] } });
    expect(await claudeMemImportStatus()).toMatchObject({ total: 740, done: 3, excludedSessions: 3 });
  });
  it('imports agent-owned worker messages only under their proven slot namespace', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-worker-')); folders.push(folder);
    const worker = session('worker-session-001', 3, true);
    const received: ClaudeMemRecord[] = [];
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'),
      sink: async record => { received.push(record); },
      source: { list: async () => [worker], lookup: async () => worker,
        read: async () => [msg(1, 'Worker decision', 'user_message', 'agent:worker-4'),
          msg(2, 'Worker implementation result', 'assistant_message', 'agent:worker-4')] } });
    await runClaudeMemImportBatch();
    expect(received).toHaveLength(2);
    expect(received.map(record => record.role)).toEqual(['user', 'assistant']);
    expect(received.every(record => record.namespace === 'slot:3' && record.source === 'archived')).toBe(true);
  });
  it('rejects symbolic links, hard links and permissive checkpoint files', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-fixture-')); folders.push(folder);
    const filename = path.join(folder, 'checkpoint.json');
    const sink = async (_record: ClaudeMemRecord) => undefined;
    const source = { list: async () => [], read: async () => [] };
    const outside = path.join(folder, 'outside.json');
    writeFileSync(outside, '{}', { mode: 0o600 });
    symlinkSync(outside, filename);
    expect(() => configureClaudeMemImport({ checkpointFile: filename, sink, source })).toThrow(/Unsafe/);
    rmSync(filename);
    linkSync(outside, filename);
    expect(() => configureClaudeMemImport({ checkpointFile: filename, sink, source })).toThrow(/Unsafe/);
    rmSync(filename);
    writeFileSync(filename, '{}', { mode: 0o600 });
    chmodSync(filename, 0o644);
    expect(() => configureClaudeMemImport({ checkpointFile: filename, sink, source })).toThrow(/Unsafe/);
    rmSync(filename);
    const unsafeDir = path.join(folder, 'unsafe');
    symlinkSync(folder, unsafeDir);
    expect(() => configureClaudeMemImport({ checkpointFile: path.join(unsafeDir, 'checkpoint.json'), sink, source })).toThrow(/Unsafe/);
  });
  it('retries unacknowledged sends without advancing a cursor', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-fixture-')); folders.push(folder);
    let attempts = 0;
    const received: string[] = [];
    const options = { checkpointFile: path.join(folder, 'checkpoint.json'),
      source: { list: async () => [session('session-0003', 3)], read: async (_id: string, from: number) => from > 1 ? [] : [msg(1, 'Safe remembered text for a third slot.')] },
      sink: async (record: ClaudeMemRecord) => { attempts++; if (attempts === 1) throw new Error('worker unavailable'); received.push(record.id); } };
    configureClaudeMemImport(options);
    await expect(runClaudeMemImportBatch()).rejects.toThrow(/local import failed/);
    expect((await claudeMemImportStatus()).imported).toBe(0);
    await runClaudeMemImportBatch();
    await runClaudeMemImportBatch();
    expect(received).toHaveLength(1);
  });
  it('detaches live capture immediately and drains an active batch before worker shutdown', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-fixture-')); folders.push(folder);
    const current = session('session-0008', 1);
    let releaseSink!: () => void;
    let sinkStarted!: () => void;
    const sinkEntered = new Promise<void>(resolve => { sinkStarted = resolve; });
    const sinkGate = new Promise<void>(resolve => { releaseSink = resolve; });
    const sourceCalls = { list: 0 };
    let sinkCalls = 0;
    const unsubscribe = vi.fn();
    vi.mocked(onCommittedTurnEnd).mockImplementation(() => unsubscribe);
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'),
      sink: async () => { sinkCalls++; sinkStarted(); await sinkGate; },
      source: { list: async () => { sourceCalls.list++; return [current]; },
        lookup: async () => current, read: async () => [msg(1, 'first'), msg(2, 'must not be delivered')] } });
    const listener = vi.mocked(onCommittedTurnEnd).mock.lastCall?.[0];
    const batch = runClaudeMemImportBatch(2);
    await sinkEntered;

    // Revoke future captures synchronously while the already-started sink is in flight.
    expect(() => configureClaudeMemImport(null)).not.toThrow();
    expect(unsubscribe).toHaveBeenCalledOnce();
    const callsAtDetach = sourceCalls.list;
    listener?.('session-0008', current.conversationId!, { kind: 'turn_end', seq: 2, time: 123,
      turnId: 'turn-8', outcome: 'completed' } as Extract<SessionEvent, { kind: 'turn_end' }>);
    await new Promise(resolve => setImmediate(resolve));
    expect(sourceCalls.list).toBe(callsAtDetach);

    let drained = false;
    const drain = waitForClaudeMemImportIdle().then(() => { drained = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(drained).toBe(false);
    releaseSink();
    await batch;
    await drain;
    expect(sinkCalls).toBe(1);
    await expect(claudeMemImportStatus()).resolves.toMatchObject({ state: 'unavailable' });
  });
  it('does not let a detached batch resume on an obsolete sink after reenable', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-fixture-')); folders.push(folder);
    const current = session('session-0009', 2);
    let releaseSink!: () => void;
    let sinkStarted!: () => void;
    const sinkEntered = new Promise<void>(resolve => { sinkStarted = resolve; });
    const sinkGate = new Promise<void>(resolve => { releaseSink = resolve; });
    const oldSink = vi.fn(async () => { sinkStarted(); await sinkGate; });
    const newSink = vi.fn(async () => undefined);
    const source = { list: async () => [current], lookup: async () => current,
      read: async () => [msg(1, 'same stable record')] };
    const unsubscribe = vi.fn();
    vi.mocked(onCommittedTurnEnd).mockImplementation(() => unsubscribe);
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'old-checkpoint.json'), sink: oldSink, source });
    const oldBatch = runClaudeMemImportBatch();
    await sinkEntered;

    configureClaudeMemImport(null);
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'new-checkpoint.json'), sink: newSink, source });
    releaseSink();
    await oldBatch;
    expect(oldSink).toHaveBeenCalledOnce();
    expect(newSink).not.toHaveBeenCalled();

    await runClaudeMemImportBatch();
    expect(newSink).toHaveBeenCalledOnce();
  });
  it('captures the whole completed turn across bounded pages, including its original question', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-fixture-')); folders.push(folder);
    const id = 'session-0007';
    const conversationId = 'conversation-' + id;
    const question = { ...msg(1, 'Original user question', 'user_message'), messageId: 'question-7' };
    const replies = Array.from({ length: 150 }, (_, index) => ({
      ...msg(index + 2, 'Assistant part ' + (index + 1), 'assistant_message'),
      messageId: 'answer-' + (index + 1), turnId: 'turn-7'
    } as SessionEvent));
    const rows = [({ ...session(id, 2), timelineTurns: { 'turn-7': { origin: 2, time: 456, questionId: 'question-7' } },
      nativeQuestion: { messageId: 'question-7', origin: 1 } } as SessionSummary)];
    const events = [question as SessionEvent, ...replies];
    const captured: ClaudeMemRecord[] = [];
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink: async record => { captured.push(record); },
      source: { list: async () => rows, lookup: async () => rows[0]!,
        read: async (_sessionId, from, limit) => events.filter(event => event.seq >= from).slice(0, limit) } });
    const listener = vi.mocked(onCommittedTurnEnd).mock.lastCall?.[0];
    expect(listener).toBeTypeOf('function');
    listener!(id, conversationId, { kind: 'turn_end', seq: 203, time: 456, turnId: 'turn-7', outcome: 'completed' } as Extract<SessionEvent, { kind: 'turn_end' }>);
    await vi.waitFor(() => expect(captured).toHaveLength(151));
    expect(captured[0]).toMatchObject({ role: 'user', content: 'Original user question', namespace: 'slot:2' });
    expect(captured.filter(row => row.role === 'assistant')).toHaveLength(150);
  });
  it('captures completed worker turns when both transcript events and turn end have agent attribution', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-live-worker-')); folders.push(folder);
    const id = 'worker-session-live-01';
    const conversationId = `conversation-${id}`;
    const question = { ...msg(1, 'Worker task prompt', 'user_message', 'agent:worker-7'), messageId: 'worker-question' };
    const answer = { ...msg(2, 'Worker task completed', 'assistant_message', 'agent:worker-7'), messageId: 'worker-answer', turnId: 'worker-turn' };
    const worker = { ...session(id, 2), timelineTurns: { 'worker-turn': { origin: 1, time: 456, questionId: 'worker-question' } } } as SessionSummary;
    const captured: ClaudeMemRecord[] = [];
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink: async record => { captured.push(record); },
      source: { list: async () => [worker], lookup: async () => worker,
        read: async (_sessionId, from, limit) => [question as SessionEvent, answer as SessionEvent].filter(event => event.seq >= from).slice(0, limit) } });
    const listener = vi.mocked(onCommittedTurnEnd).mock.lastCall?.[0];
    listener!(id, conversationId, { kind: 'turn_end', seq: 2, time: 456, turnId: 'worker-turn',
      outcome: 'completed', agent: 'agent:worker-7' } as Extract<SessionEvent, { kind: 'turn_end' }>);
    await vi.waitFor(() => expect(captured).toHaveLength(2));
    expect(captured.map(record => record.role)).toEqual(['user', 'assistant']);
    expect(captured.every(record => record.namespace === 'slot:2')).toBe(true);
  });
  it('keeps the live capture fence strict when slot metadata lacks an authority epoch', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-live-fence-')); folders.push(folder);
    const id = 'session-live-noepoch';
    const current = { ...session(id, 2), slotAuthorityEpoch: undefined } as SessionSummary;
    const received: ClaudeMemRecord[] = [];
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink: async record => { received.push(record); },
      source: { list: async () => [current], lookup: async () => current,
        read: async () => [msg(1, 'This live turn must not cross without an epoch.')] } });
    const listener = vi.mocked(onCommittedTurnEnd).mock.lastCall?.[0];
    listener!(id, current.conversationId!, { kind: 'turn_end', seq: 1, time: 123, turnId: 'live-turn', outcome: 'completed' } as Extract<SessionEvent, { kind: 'turn_end' }>);
    await new Promise(resolve => setImmediate(resolve));
    expect(received).toHaveLength(0);
  });
  it('imports over 100 native and archived sessions in bounded batches, resumes from disk, and deduplicates an ambiguous ACK', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-scale-')); folders.push(folder);
    const checkpointFile = path.join(folder, 'checkpoint.json');
    const rows = Array.from({ length: 120 }, (_, index) => {
      const id = `scale-session-${String(index + 1).padStart(4, '0')}`;
      return session(id, ((index % 3) + 1) as 1 | 2 | 3, index % 2 === 0);
    });
    const events = new Map(rows.map(row => [row.id, [
      msg(1, `User decision for ${row.id}.`),
      msg(2, `Assistant answer for ${row.id}.`, 'assistant_message')
    ]]));
    const persisted = new Map<string, ClaudeMemRecord>();
    const sinkAttempts = new Map<string, number>();
    let simulateLostAck = true;
    const sink = async (record: ClaudeMemRecord): Promise<void> => {
      sinkAttempts.set(record.id, (sinkAttempts.get(record.id) ?? 0) + 1);
      // Model a worker that durably accepted the first record but lost its ACK.
      // The stable record ID must make the replay idempotent after process restart.
      persisted.set(record.id, record);
      if (simulateLostAck) { simulateLostAck = false; throw new Error('ACK lost after durable write'); }
    };
    const source = { list: async () => rows, lookup: async (id: string) => rows.find(row => row.id === id) ?? null,
      read: async (id: string, from: number, limit: number) => (events.get(id) ?? []).filter(event => event.seq >= from).slice(0, limit) };
    configureClaudeMemImport({ checkpointFile, sink, source });
    await expect(runClaudeMemImportBatch(19)).rejects.toThrow(/local import failed/);
    expect(persisted.size).toBe(1);

    // Simulate app restart: only the checkpoint and worker's idempotency key store survive.
    configureClaudeMemImport(null);
    configureClaudeMemImport({ checkpointFile, sink, source });
    let status = await runClaudeMemImportBatch(19);
    while (status.state !== 'done') status = await runClaudeMemImportBatch(19);

    expect(status).toMatchObject({ state: 'done', done: 120, total: 120, imported: 240, skipped: 0 });
    expect(persisted.size).toBe(240);
    expect(new Set([...persisted.values()].map(record => record.id)).size).toBe(240);
    expect(new Set([...persisted.values()].map(record => record.source))).toEqual(new Set(['native', 'archived']));
    expect(new Set([...persisted.values()].map(record => record.namespace))).toEqual(new Set(['slot:1', 'slot:2', 'slot:3']));
    expect([...sinkAttempts.values()].filter(attempts => attempts > 1)).toHaveLength(1);
    expect(Math.max(...sinkAttempts.values())).toBe(2);
  });
  it('automatically drains bounded batches and resumes from the durable cursor after worker reactivation', async () => {
    vi.useFakeTimers();
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-auto-')); folders.push(folder);
    const row = session('auto-session-001', 2);
    const events = Array.from({ length: 40 }, (_, index) => msg(index + 1, `safe auto-import message ${index + 1}`));
    const captured: ClaudeMemRecord[] = [];
    const options = { checkpointFile: path.join(folder, 'checkpoint.json'), sink: async (record: ClaudeMemRecord) => { captured.push(record); },
      source: { list: async () => [row], lookup: async () => row,
        read: async (_id: string, from: number, limit: number) => events.filter(event => event.seq >= from).slice(0, limit) } };
    configureClaudeMemImport(options);
    startClaudeMemAutoImport();
    startClaudeMemAutoImport(); // repeated activation cannot create a second runner
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(captured).toHaveLength(16));
    stopClaudeMemAutoImport();
    await waitForClaudeMemImportIdle();
    expect((await claudeMemImportStatus()).state).toBe('idle');

    // Worker restart reattaches the same durable checkpoint and resumes automatically.
    configureClaudeMemImport(null);
    configureClaudeMemImport(options);
    startClaudeMemAutoImport();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(async () => expect(await claudeMemImportStatus()).toMatchObject({ state: 'done', done: 1, total: 1, imported: 40 }));
    expect(captured).toHaveLength(40);
  });
  it('cancels a scheduled automatic batch when the worker integration is disabled', async () => {
    vi.useFakeTimers();
    const folder = mkdtempSync(path.join(tmpdir(), 'brain-claude-mem-auto-stop-')); folders.push(folder);
    const sink = vi.fn(async (_record: ClaudeMemRecord) => undefined);
    const row = session('auto-session-002', 1);
    configureClaudeMemImport({ checkpointFile: path.join(folder, 'checkpoint.json'), sink,
      source: { list: async () => [row], read: async () => [msg(1, 'must not run after disable')] } });
    startClaudeMemAutoImport();
    configureClaudeMemImport(null);
    await vi.advanceTimersByTimeAsync(5_000);
    await waitForClaudeMemImportIdle();
    expect(sink).not.toHaveBeenCalled();
    expect(await claudeMemImportStatus()).toMatchObject({ state: 'unavailable' });
  });
});
