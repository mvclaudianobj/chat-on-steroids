import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import {
  initWorkerArchivePath,
  loadWorkerArchive,
  nextWorkerArchive,
  onWorkerChatReady,
  providerArchiveConfirmed,
  providerUnarchiveConfirmed,
  queueWorkerArchives,
  requestWorkerArchiveRestore,
  workerArchiveIntentAfter,
  readyForWake,
  resetWorkerArchiveForTests,
  settleWorkerArchive,
  WORKER_ARCHIVE_LEASE_MS,
  WORKER_ARCHIVE_MAX_ATTEMPTS,
  WORKER_UNARCHIVE_HOLD_MS,
  workerArchiveWritten,
  workerArchiveFinishDelayMs
} from '../src/main/worker-archive.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;
const A = 'aaaaaaaa-1111-4222-8333-444444444444';
const B = 'bbbbbbbb-1111-4222-8333-444444444444';

async function archiving(on: boolean): Promise<void> {
  const config = defaultConfig();
  await saveConfig({ ...config, multiAgent: { ...config.multiAgent, archiveWorkerChats: on } });
}

beforeAll(async () => {
  dir = await makeTempDir('clf-worker-archive-');
  initConfigPath(dir);
  initWorkerArchivePath(dir);
});
afterAll(async () => { await removeTempDir(dir); });
beforeEach(async () => {
  await archiving(true);
  resetWorkerArchiveForTests();
});
afterEach(() => { vi.useRealTimers(); });

/** The id of the next chat to archive, or null. */
function nextArchive(now: number): string | null {
  const job = nextWorkerArchive(now);
  if (job && !job.archive) throw new Error(`expected an archive, got an unarchive of ${job.conversationId}`);
  return job?.conversationId ?? null;
}

it('queues nothing while the setting is off', async () => {
  await archiving(false);
  queueWorkerArchives([A], 1_000);
  await archiving(true);
  expect(nextArchive(1_000)).toBeNull();
});

it('an explicit owner archive bypasses the automatic preference and survives a queue reload', async () => {
  await archiving(false);
  queueWorkerArchives([A], 1_000, 0, true);
  await workerArchiveWritten();
  resetWorkerArchiveForTests();
  await loadWorkerArchive();
  expect(nextArchive(1_000)).toBe(A);
});

it('uses the configured finish delay and rechecks it for new work without losing old queued jobs', async () => {
  const base = defaultConfig();
  expect(workerArchiveFinishDelayMs()).toBe(2 * 60_000);
  await saveConfig({ ...base, multiAgent: { ...base.multiAgent, archiveWorkerChats: true, archiveWorkerDelayMinutes: 9 } });
  expect(workerArchiveFinishDelayMs()).toBe(9 * 60_000);
  queueWorkerArchives([A], 1_000, workerArchiveFinishDelayMs());
  await saveConfig({ ...base, multiAgent: { ...base.multiAgent, archiveWorkerChats: true, archiveWorkerDelayMinutes: 1 } });
  expect(workerArchiveFinishDelayMs()).toBe(60_000);
  queueWorkerArchives([B], 1_000, workerArchiveFinishDelayMs());
  expect(nextArchive(1_000 + 60_000 - 1)).toBeNull();
  expect(nextArchive(1_000 + 60_000)).toBe(B);
  expect(nextArchive(1_000 + 9 * 60_000)).toBe(A);
});

it('hands out each ended worker chat once, leased, and forgets it once archived', () => {
  queueWorkerArchives([A, A.toUpperCase(), 'not-a-chat-id', B], 1_000);
  expect(nextArchive(1_000)).toBe(A);
  expect(nextArchive(1_000)).toBe(B);
  // Both are leased: another browser pass gets nothing until the lease runs out.
  expect(nextArchive(1_001)).toBeNull();
  settleWorkerArchive(A, 'archived');
  expect(nextArchive(1_000 + WORKER_ARCHIVE_LEASE_MS)).toBe(B);
  settleWorkerArchive(B, 'archived');
  expect(nextArchive(Number.MAX_SAFE_INTEGER - 1)).toBeNull();
});

it('stops handing out chats when the setting is turned off, and resumes when it is on again', async () => {
  queueWorkerArchives([A], 1_000);
  await archiving(false);
  expect(nextArchive(1_000)).toBeNull();
  await archiving(true);
  expect(nextArchive(1_000)).toBe(A);
});

it('retries a failed archive later and gives up after the last attempt', () => {
  queueWorkerArchives([A], 0);
  let now = 0;
  for (let attempt = 1; attempt <= WORKER_ARCHIVE_MAX_ATTEMPTS; attempt += 1) {
    expect(nextArchive(now)).toBe(A);
    settleWorkerArchive(A, 'failed', now);
    // Not again right away.
    expect(nextArchive(now + 1)).toBeNull();
    now += 24 * 60 * 60_000;
  }
  expect(nextArchive(now)).toBeNull();
});

it('does not count a pass without a ChatGPT tab as an attempt', () => {
  queueWorkerArchives([A], 0);
  for (let pass = 0; pass < WORKER_ARCHIVE_MAX_ATTEMPTS + 2; pass += 1) {
    expect(nextArchive(pass)).toBe(A);
    settleWorkerArchive(A, 'deferred', pass);
  }
  expect(nextArchive(1_000)).toBe(A);
});

it('drops a chat that waited longer than a week', () => {
  queueWorkerArchives([A], 0);
  expect(nextArchive(8 * 24 * 60 * 60_000)).toBeNull();
});

it('keeps queued chats across a restart', async () => {
  queueWorkerArchives([A], 1_000);
  await workerArchiveWritten();
  await loadWorkerArchive();
  expect(nextArchive(1_000)).toBe(A);
});

it('persists explicit provider unarchive ACKs so owner-family Undo does not enqueue forever after restart', async () => {
  queueWorkerArchives([A], 1_000, 0, true);
  expect(nextArchive(1_000)).toBe(A);
  settleWorkerArchive(A, 'archived', 1_000);
  requestWorkerArchiveRestore([A], 1_001);
  expect(nextWorkerArchive(1_001)).toEqual({ conversationId: A, archive: false });
  settleWorkerArchive(A, 'unarchived', 1_001);
  await workerArchiveWritten();
  expect(providerUnarchiveConfirmed(A)).toBe(true);

  await loadWorkerArchive();
  expect(providerUnarchiveConfirmed(A)).toBe(true);
  requestWorkerArchiveRestore([A]);
  expect(nextWorkerArchive(1_002)).toBeNull();
});

it('does not let an older family Undo cancel a newer archive intent, including after restart', async () => {
  queueWorkerArchives([A], 1_000, 0, true);
  expect(nextArchive(1_000)).toBe(A);
  settleWorkerArchive(A, 'archived', 1_000);
  requestWorkerArchiveRestore([A], 1_001);
  // A later completed assignment ends while the Undo's unarchive is still queued.
  queueWorkerArchives([A], 1_002, 0, true);
  expect(workerArchiveIntentAfter(A, 1_001)).toBe(true);
  expect(nextWorkerArchive(1_003)).toBeNull(); // ChatGPT is still archived; no PATCH is needed.
  expect(workerArchiveIntentAfter(A, 1_003)).toBe(false);
  await workerArchiveWritten();
  await loadWorkerArchive();
  expect(workerArchiveIntentAfter(A, 1_001)).toBe(true);
  expect(nextWorkerArchive(1_004)).toBeNull();
});

it('fences an older family Undo after a newer archive in the identical millisecond, including restart and reentry', async () => {
  const now = 1_800_000_000_000;
  const first = 'family-first:archive';
  const undo = 'family-first:restore';
  const second = 'family-second:archive';
  queueWorkerArchives([A], now, 0, true, first);
  const original = nextWorkerArchive(now);
  expect(original).toMatchObject({ archive: true, sourceKey: first, generation: 1 });
  expect(original?.leaseId).toEqual(expect.any(String));
  settleWorkerArchive(A, 'archived', now, original!);
  requestWorkerArchiveRestore([A], now, undo, first);
  queueWorkerArchives([A], now, 0, true, second);
  expect(workerArchiveIntentAfter(A, first)).toBe(true);
  requestWorkerArchiveRestore([A], now, undo, first);
  const secondJob = nextWorkerArchive(now);
  expect(secondJob).toMatchObject({ archive: true, sourceKey: second, generation: 3 });
  settleWorkerArchive(A, 'archived', now, secondJob!);
  await workerArchiveWritten();
  await loadWorkerArchive();
  queueWorkerArchives([A], now, 0, true, second);
  requestWorkerArchiveRestore([A], now, undo, first);
  expect(workerArchiveIntentAfter(A, first)).toBe(true);
  expect(nextWorkerArchive(now)).toBeNull();
});

it('keeps the family provider generation stable across a WAL replay and rejects a stale leased ACK', async () => {
  const now = 1_800_000_000_000;
  const first = 'family-one:archive';
  const undo = 'family-one:restore';
  queueWorkerArchives([A], now, 0, true, first);
  queueWorkerArchives([A], now, 0, true, first);
  const oldJob = nextWorkerArchive(now)!;
  expect(oldJob).toMatchObject({ generation: 1, sourceKey: first, archive: true });
  requestWorkerArchiveRestore([A], now, undo, first);
  expect(providerUnarchiveConfirmed(A, undo)).toBe(false);
  settleWorkerArchive(A, 'archived', now, oldJob);
  expect(providerUnarchiveConfirmed(A, undo)).toBe(false);
  expect(nextWorkerArchive(now)).toMatchObject({ archive: false, generation: 2, sourceKey: undo });
  const restoreJob = nextWorkerArchive(now + WORKER_ARCHIVE_LEASE_MS);
  expect(restoreJob).toMatchObject({ generation: 2, sourceKey: undo });
  settleWorkerArchive(A, 'unarchived', now, oldJob);
  expect(providerUnarchiveConfirmed(A, undo)).toBe(false);
  settleWorkerArchive(A, 'unarchived', now + WORKER_ARCHIVE_LEASE_MS, restoreJob!);
  expect(providerUnarchiveConfirmed(A, undo)).toBe(true);
  await workerArchiveWritten();
  await loadWorkerArchive();
  expect(providerUnarchiveConfirmed(A, undo)).toBe(true);
  requestWorkerArchiveRestore([A], now, undo, first);
  expect(nextWorkerArchive(now + 2 * WORKER_ARCHIVE_LEASE_MS)).toBeNull();
  queueWorkerArchives([A], now + 3 * WORKER_ARCHIVE_LEASE_MS, 0, true, first);
  expect(nextWorkerArchive(now + 3 * WORKER_ARCHIVE_LEASE_MS)).toBeNull();
  expect(providerUnarchiveConfirmed(A, undo)).toBe(true);
});

it('keeps an owner-retirement archive fenced when the ordinary worker wake path restores it across restart', async () => {
  const now = 1_800_000_000_000;
  const archiveSource = 'owner-retired:1800000000000:run-123:worker-1';
  queueWorkerArchives([A], now, 0, true, archiveSource);
  const archive = nextWorkerArchive(now)!;
  settleWorkerArchive(A, 'archived', now, archive);
  expect(providerArchiveConfirmed(A, archiveSource)).toBe(true);

  expect(readyForWake(A, now + 1)).toBe(false);
  await workerArchiveWritten();
  await loadWorkerArchive();
  const restore = nextWorkerArchive(now + 2)!;
  expect(restore).toMatchObject({ archive: false, sourceKey: `wake:${archive.generation}:${A}` });
  settleWorkerArchive(A, 'unarchived', now + 2, restore);
  await workerArchiveWritten();
  await loadWorkerArchive();

  queueWorkerArchives([A], now + 3, 0, true, archiveSource);
  expect(providerUnarchiveConfirmed(A, restore.sourceKey)).toBe(true);
  expect(nextWorkerArchive(now + 3)).toBeNull();
});

it('compensates a late predecessor ACK even after the successor ACK, and survives a crash with a leased job', async () => {
  const now = 1_800_000_000_000;
  queueWorkerArchives([A], now, 0, true, 'family-a:archive');
  const predecessor = nextWorkerArchive(now)!;
  await workerArchiveWritten(); // An app crash can occur after dispatch, before provider result.
  await loadWorkerArchive();
  requestWorkerArchiveRestore([A], now, 'family-a:restore', 'family-a:archive');
  const successor = nextWorkerArchive(now + WORKER_ARCHIVE_LEASE_MS)!;
  expect(successor).toMatchObject({ archive: false, generation: 2, sourceKey: 'family-a:restore' });
  settleWorkerArchive(A, 'unarchived', now + WORKER_ARCHIVE_LEASE_MS, successor);
  expect(providerUnarchiveConfirmed(A, 'family-a:restore')).toBe(true);
  settleWorkerArchive(A, 'archived', now + WORKER_ARCHIVE_LEASE_MS, predecessor);
  expect(providerUnarchiveConfirmed(A, 'family-a:restore')).toBe(false);
  const compensation = nextWorkerArchive(now + WORKER_ARCHIVE_LEASE_MS)!;
  expect(compensation).toMatchObject({ archive: false, generation: 2, sourceKey: 'family-a:restore' });
  expect(compensation.leaseId).not.toBe(successor.leaseId);
  settleWorkerArchive(A, 'unarchived', now + WORKER_ARCHIVE_LEASE_MS, compensation);
  expect(providerUnarchiveConfirmed(A, 'family-a:restore')).toBe(true);
});

it('adopts a version-four archive receipt without replaying Undo over a newer sourced archive', async () => {
  const now = 1_800_000_000_000;
  const file = path.join(dir, 'state', 'worker-archive.json');
  await workerArchiveWritten();
  await fs.writeFile(file, JSON.stringify({ version: 4, entries: [],
    archived: [{ conversationId: A, at: now }], restored: [], archiveAgain: [] }), 'utf8');
  await loadWorkerArchive();
  requestWorkerArchiveRestore([A], now, 'legacy:restore', 'legacy:archive');
  expect(nextWorkerArchive(now)).toMatchObject({ archive: false, generation: 2, sourceKey: 'legacy:restore' });
  queueWorkerArchives([A], now, 0, true, 'newer:archive');
  requestWorkerArchiveRestore([A], now, 'legacy:restore', 'legacy:archive');
  expect(workerArchiveIntentAfter(A, 'legacy:archive')).toBe(true);
  await workerArchiveWritten();
  await loadWorkerArchive();
  requestWorkerArchiveRestore([A], now, 'legacy:restore', 'legacy:archive');
  expect(workerArchiveIntentAfter(A, 'legacy:archive')).toBe(true);
  expect(nextWorkerArchive(now + WORKER_ARCHIVE_LEASE_MS)).toMatchObject({
    archive: true, generation: 3, sourceKey: 'newer:archive'
  });
});

it('fails closed on malformed causal ledger instead of processing an ambiguous replay', async () => {
  const file = path.join(dir, 'state', 'worker-archive.json');
  await workerArchiveWritten();
  await fs.writeFile(file, JSON.stringify({ version: 5, nextGeneration: 2,
    entries: [], archived: [], restored: [], archiveAgain: [], intents: [], sources: [] }), 'utf8');
  await loadWorkerArchive();
  expect(() => queueWorkerArchives([A], 1_000, 0, true, 'batch:archive')).toThrow(/required arrays/);
  await expect(workerArchiveWritten()).rejects.toThrow(/required arrays/);
  expect(nextWorkerArchive(1_000)).toBeNull();
  resetWorkerArchiveForTests();
});

it('refuses an ACK without its matching lease and keeps the family provider state unconfirmed', async () => {
  const now = 1_800_000_000_000;
  queueWorkerArchives([A], now, 0, true, 'family:guard:archive');
  const job = nextWorkerArchive(now)!;
  settleWorkerArchive(A, 'archived', now); // Current bridge/extension omit generation/lease.
  expect(nextWorkerArchive(now)).toBeNull();
  const { providerArchiveConfirmed } = await import('../src/main/worker-archive.js');
  expect(providerArchiveConfirmed(A)).toBe(false);
  expect(providerArchiveConfirmed(A, 'family:guard:archive')).toBe(false);
  settleWorkerArchive(A, 'archived', now, { ...job, leaseId: '00000000-0000-4000-8000-000000000000' });
  expect(providerArchiveConfirmed(A)).toBe(false);
  settleWorkerArchive(A, 'archived', now, job);
  expect(providerArchiveConfirmed(A, 'family:guard:archive')).toBe(true);
});

// Every v5 record is causal evidence. Silently dropping a malformed row may
// downgrade a family operation to the pre-fence conversationId-only protocol.
const malformedCausalLedgers: Array<[string, (data: any) => void]> = [
  ['sourced entry without generation', data => { delete data.entries[0].generation; }],
  ['sourced entry with generation zero', data => { data.entries[0].generation = 0; }],
  ['sourced entry with invalid generation', data => { data.entries[0].generation = '1'; }],
  ['sourced entry with unknown sourceKey', data => { data.entries[0].sourceKey = 'other:archive'; }],
  ['sourced entry with reversed operation', data => { data.entries[0].archive = false; }],
  ['sourced entry with missing lease', data => { delete data.entries[0].leaseId; }],
  ['sourced entry with malformed lease', data => { data.entries[0].leaseId = 'bad-lease'; }],
  ['sourced entry with non-leased receipt', data => { data.entries[0].leased = false; }],
  ['sourced intent laundered into legacy entry', data => {
    delete data.entries[0].generation; delete data.entries[0].sourceKey;
    delete data.entries[0].leaseId; data.entries[0].leased = false;
  }],
  ['invalid latest intent generation', data => { data.intents[0].generation = 0; }],
  ['invalid latest intent key', data => { data.intents[0].sourceKey = 'bad source'; }],
  ['latest intent wrong operation', data => { data.intents[0].archive = false; }],
  ['latest intent assigned to another chat', data => { data.intents[0].conversationId = B; }],
  ['source generation outside high-water mark', data => { data.sources[0].generation = 2; }],
  ['source key inconsistent with latest intent', data => { data.sources[0].sourceKey = 'wrong:archive'; }],
  ['source operation inconsistent with latest intent', data => { data.sources[0].archive = false; }],
  ['duplicate source rows', data => { data.sources.push({ ...data.sources[0] }); }],
  ['duplicate latest intent rows', data => { data.intents.push({ ...data.intents[0] }); }],
  ['duplicate jobs for one chat', data => { data.entries.push({ ...data.entries[0] }); }],
  ['ACK for unknown generation', data => { data.acknowledgements.push({ conversationId: A, generation: 99, archive: true }); }],
  ['ACK operation contradicting generation', data => { data.acknowledgements.push({ conversationId: A, generation: 1, archive: false }); }],
  ['ACK with malformed id', data => { data.acknowledgements.push({ conversationId: 'bad', generation: 1, archive: true }); }],
  ['current ACK missing archived state', data => {
    data.entries = [];
    data.acknowledgements.push({ conversationId: A, generation: 1, archive: true });
  }],
  ['current restore ACK missing restored state', data => {
    data.entries = [];
    data.intents[0].archive = false;
    data.sources[0].archive = false;
    data.acknowledgements.push({ conversationId: A, generation: 1, archive: false });
  }],
  ['stale lease without an intent', data => { data.staleLeases.push({
    conversationId: B, archive: true, generation: 1, sourceKey: 'family:archive',
    leaseId: '22222222-2222-4222-8222-222222222222'
  }); }],
  ['stale lease with malformed lease id', data => { data.staleLeases.push({
    conversationId: A, archive: true, generation: 1, sourceKey: 'family:archive', leaseId: 'invalid'
  }); }],
  ['stale lease contradicting archive direction', data => { data.staleLeases.push({
    conversationId: A, archive: false, generation: 1, sourceKey: 'family:archive',
    leaseId: '22222222-2222-4222-8222-222222222222'
  }); }],
  ['duplicate leased receipt', data => { data.staleLeases.push({
    conversationId: A, archive: true, generation: 1, sourceKey: 'family:archive',
    leaseId: data.entries[0].leaseId
  }); }],
  ['conflicting archived and restored maps', data => {
    data.archived.push({ conversationId: A, at: 1000 });
    data.restored.push({ conversationId: A, at: 1000 });
  }],
  ['malformed archive timestamp', data => { data.archived.push({ conversationId: A, at: '1000' }); }],
  ['malformed later archive intent', data => { data.archiveAgain.push({ conversationId: A, at: -1 }); }],
  ['regressed generation counter', data => { data.nextGeneration = 1; }]
];

it.each(malformedCausalLedgers)('blocks a partial v5 causal ledger: %s', async (_name, corrupt) => {
  const now = 1_800_000_000_000;
  const file = path.join(dir, 'state', 'worker-archive.json');
  queueWorkerArchives([A], now, 0, true, 'family:archive');
  const job = nextWorkerArchive(now)!;
  expect(job).toMatchObject({ sourceKey: 'family:archive', generation: 1 });
  await workerArchiveWritten();
  const baseline = JSON.parse(await fs.readFile(file, 'utf8'));
  corrupt(baseline);
  const corrupted = JSON.stringify(baseline);
  await fs.writeFile(file, corrupted, 'utf8');
  await loadWorkerArchive();
  expect(nextWorkerArchive(now + WORKER_ARCHIVE_LEASE_MS)).toBeNull();
  expect(() => queueWorkerArchives([A], now, 0, true, 'family:archive')).toThrow();
  await expect(workerArchiveWritten()).rejects.toThrow();
  settleWorkerArchive(A, 'archived', now, job);
  expect(await fs.readFile(file, 'utf8')).toBe(corrupted);
  // Explicitly repairing the durable file and reloading is required for recovery.
  const restoredFile = JSON.parse(corrupted);
  // Use an entirely fresh v5 fixture rather than trusting parts of a corrupt WAL.
  restoredFile.entries = []; restoredFile.intents = []; restoredFile.sources = [];
  restoredFile.acknowledgements = []; restoredFile.staleLeases = [];
  restoredFile.archived = []; restoredFile.restored = []; restoredFile.archiveAgain = [];
  restoredFile.nextGeneration = 1;
  await fs.writeFile(file, JSON.stringify(restoredFile), 'utf8');
  await loadWorkerArchive();
  queueWorkerArchives([A], now, 0, true, 'family:archive');
  expect(nextWorkerArchive(now)).toMatchObject({
    archive: true, sourceKey: 'family:archive', generation: 1,
    leaseId: expect.any(String)
  });
});

it('ignores a result for a chat it never queued', () => {
  settleWorkerArchive(B, 'archived');
  queueWorkerArchives([A], 1_000);
  settleWorkerArchive(B, 'failed', 1_000);
  expect(nextArchive(1_000)).toBe(A);
});

it('waits the given delay before handing out a chat queued on finish, also across a restart', async () => {
  queueWorkerArchives([A], 1_000, 120_000);
  expect(nextArchive(1_000 + 119_999)).toBeNull();
  await workerArchiveWritten();
  await loadWorkerArchive();
  expect(nextArchive(1_000 + 119_999)).toBeNull();
  expect(nextArchive(1_000 + 120_000)).toBe(A);
});

it('does not archive the same chat twice', () => {
  queueWorkerArchives([A], 1_000);
  expect(nextArchive(1_000)).toBe(A);
  settleWorkerArchive(A, 'archived', 1_000);
  // The run ends later and names the same worker chat again.
  queueWorkerArchives([A], 2_000);
  expect(nextArchive(2_000)).toBeNull();
});

it('lets a wake through at once while the chat was never archived, and drops a queued archive for it', () => {
  expect(readyForWake(B, 1_000)).toBe(true);
  queueWorkerArchives([A], 1_000, 120_000);
  // The prime gave the worker more work before its chat was archived.
  expect(readyForWake(A, 2_000)).toBe(true);
  expect(nextArchive(1_000 + 120_000)).toBeNull();
});

it('unarchives an archived chat before a wake, even with the setting off, and then reports it ready', async () => {
  const ready: string[] = [];
  onWorkerChatReady((id) => ready.push(id));
  queueWorkerArchives([A], 1_000);
  expect(nextArchive(1_000)).toBe(A);
  settleWorkerArchive(A, 'archived', 1_000);
  await archiving(false);
  expect(readyForWake(A, 2_000)).toBe(false);
  expect(nextWorkerArchive(2_000)).toEqual({ conversationId: A, archive: false });
  expect(ready).toEqual([]);
  settleWorkerArchive(A, 'unarchived', 2_000);
  expect(ready).toEqual([A]);
  // It is an ordinary chat again: the next wake goes straight through.
  expect(readyForWake(A, 3_000)).toBe(true);
});

it('hands out an unarchive before any archive', () => {
  queueWorkerArchives([A], 1_000);
  expect(nextArchive(1_000)).toBe(A);
  settleWorkerArchive(A, 'archived', 1_000);
  queueWorkerArchives([B], 1_000);
  expect(readyForWake(A, 2_000)).toBe(false);
  expect(nextWorkerArchive(2_000)).toEqual({ conversationId: A, archive: false });
});

it('unarchives a chat whose archive was already under way when the wake came', () => {
  const ready: string[] = [];
  onWorkerChatReady((id) => ready.push(id));
  queueWorkerArchives([A], 1_000);
  expect(nextArchive(1_000)).toBe(A);
  // The browser is archiving it right now.
  expect(readyForWake(A, 1_500)).toBe(false);
  settleWorkerArchive(A, 'archived', 2_000);
  expect(nextWorkerArchive(2_000)).toEqual({ conversationId: A, archive: false });
  settleWorkerArchive(A, 'unarchived', 2_500);
  expect(ready).toEqual([A]);
});

it('releases a held wake after the hold time when the chat cannot be unarchived in time', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const ready: string[] = [];
  onWorkerChatReady((id) => ready.push(id));
  queueWorkerArchives([A], 1_000);
  expect(nextArchive(1_000)).toBe(A);
  settleWorkerArchive(A, 'archived', 1_000);
  expect(readyForWake(A, 1_000)).toBe(false);
  // No ChatGPT page to unarchive it from.
  expect(nextWorkerArchive(1_000)?.archive).toBe(false);
  settleWorkerArchive(A, 'deferred', 1_000);
  vi.advanceTimersByTime(WORKER_UNARCHIVE_HOLD_MS - 1);
  expect(ready).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(ready).toEqual([A]);
  // The unarchive itself is still owed.
  expect(nextWorkerArchive(1_000 + WORKER_UNARCHIVE_HOLD_MS)).toEqual({ conversationId: A, archive: false });
  // Later wakes and messages no longer wait for it, and asking again changes nothing.
  expect(readyForWake(A, 2_000 + WORKER_UNARCHIVE_HOLD_MS)).toBe(true);
  settleWorkerArchive(A, 'unarchived', 1_000 + WORKER_UNARCHIVE_HOLD_MS);
  // Released once only.
  expect(ready).toEqual([A]);
});

it('asks once for a restore however often a waiting message asks', () => {
  queueWorkerArchives([A], 1_000);
  expect(nextArchive(1_000)).toBe(A);
  settleWorkerArchive(A, 'archived', 1_000);
  for (let poll = 0; poll < 5; poll += 1) expect(readyForWake(A, 2_000 + poll)).toBe(false);
  expect(nextWorkerArchive(3_000)).toEqual({ conversationId: A, archive: false });
  expect(nextWorkerArchive(3_000)).toBeNull();
});

it('releases a held wake when the unarchive gives up', () => {
  const ready: string[] = [];
  onWorkerChatReady((id) => ready.push(id));
  queueWorkerArchives([A], 0);
  expect(nextArchive(0)).toBe(A);
  settleWorkerArchive(A, 'archived', 0);
  expect(readyForWake(A, 0)).toBe(false);
  let now = 0;
  for (let attempt = 1; attempt <= WORKER_ARCHIVE_MAX_ATTEMPTS; attempt += 1) {
    expect(nextWorkerArchive(now)).toEqual({ conversationId: A, archive: false });
    settleWorkerArchive(A, 'failed', now);
    now += 60 * 60_000;
  }
  expect(ready).toEqual([A]);
  expect(nextWorkerArchive(now)).toBeNull();
});

it('archives a chat again when its run ends while its unarchive is still owed', () => {
  queueWorkerArchives([A], 1_000);
  expect(nextArchive(1_000)).toBe(A);
  settleWorkerArchive(A, 'archived', 1_000);
  expect(readyForWake(A, 2_000)).toBe(false);
  // The run is cleared before the browser got to it: the chat stays archived.
  queueWorkerArchives([A], 3_000);
  expect(nextWorkerArchive(3_000)).toBeNull();
});

it('archives a chat again when its run ends while it is being unarchived', () => {
  queueWorkerArchives([A], 1_000);
  expect(nextArchive(1_000)).toBe(A);
  settleWorkerArchive(A, 'archived', 1_000);
  expect(readyForWake(A, 2_000)).toBe(false);
  expect(nextWorkerArchive(2_000)?.archive).toBe(false);
  queueWorkerArchives([A], 2_500);
  settleWorkerArchive(A, 'unarchived', 3_000);
  expect(nextArchive(3_000)).toBe(A);
});

it('keeps knowing which chats it archived across a restart', async () => {
  queueWorkerArchives([A], 1_000);
  expect(nextArchive(1_000)).toBe(A);
  settleWorkerArchive(A, 'archived', 1_000);
  await workerArchiveWritten();
  await loadWorkerArchive();
  expect(readyForWake(A, 2_000)).toBe(false);
  expect(nextWorkerArchive(2_000)).toEqual({ conversationId: A, archive: false });
});
