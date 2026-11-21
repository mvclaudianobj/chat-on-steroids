/**
 * Archiving worker chats in ChatGPT once their run has ended (#1460).
 *
 * Every worker is a ChatGPT conversation, so a few runs fill the user's chat list. With
 * `multiAgent.archiveWorkerChats` on, a worker's chat is queued here a little after it reports
 * its task done (#1701), and every worker chat of an ended run is queued too. The browser
 * extension archives it from a ChatGPT tab (`PATCH /backend-api/conversation/<id>` with
 * `is_archived: true`). Archiving is ChatGPT's own reversible action: the chat leaves the
 * list and can be restored from ChatGPT's settings. Nothing is ever deleted, and this app keeps
 * its own transcript either way.
 *
 * Temporary Chats were checked instead (2026-10-14): tools work there, but a page reload
 * loses the conversation, and recovery reloads stuck tabs.
 *
 * A finished worker can still be given more work. ChatGPT offers no message box in an archived
 * chat, so a wake for a chat archived here is held until the browser has unarchived it
 * ({@link readyForWake}), at most {@link WORKER_UNARCHIVE_HOLD_MS}. Unarchiving works with the
 * setting off too: turning it off must not strand a worker the app archived earlier.
 *
 * The queue survives a restart. Each entry is leased to one browser pass at a time; a failed
 * attempt backs off, a pass without any ChatGPT tab is not an attempt, and an entry is dropped
 * after its last attempt or a week of waiting.
 */
import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { getConfig } from './config.js';
import { logInfo, logWarn } from './logger.js';

export type WorkerArchiveOutcome = 'archived' | 'unarchived' | 'failed' | 'deferred';
/** One request for the browser: archive the chat, or (`archive: false`) restore it. */
export type WorkerArchiveJob = { conversationId: string; archive: boolean; generation?: number; sourceKey?: string; leaseId?: string };
type Intent = { generation: number; archive: boolean; sourceKey?: string };
type Entry = {
  conversationId: string;
  archive: boolean;
  queuedAt: number;
  /** Not handed out before this (a finished worker's grace period). */
  dueAt: number;
  attempts: number;
  notBefore: number;
  /** Set while handed out: the browser is doing this job right now. */
  leased: boolean;
  /** Archive again once this unarchive has finished: the run ended meanwhile. */
  rearchive: boolean;
  explicit?: boolean;
  generation?: number;
  sourceKey?: string;
  /** Per-delivery proof. Never reused after a restart or lease timeout. */
  leaseId?: string;
  /** Previous in-flight request, kept solely to compensate a late ACK. */
  staleLease?: WorkerArchiveJob;
};

/** One browser pass owns an entry for this long before another may try it. */
export const WORKER_ARCHIVE_LEASE_MS = 2 * 60_000;
export const WORKER_ARCHIVE_MAX_ATTEMPTS = 6;
/** How long after a worker reports its task done its chat is archived: its last answer may still be streaming. */
export const WORKER_ARCHIVE_AFTER_FINISH_MS = 2 * 60_000;
/** Read at completion, so changing the preference affects subsequent finishes only. */
export function workerArchiveFinishDelayMs(): number {
  return (getConfig().multiAgent.archiveWorkerDelayMinutes ?? 2) * 60_000;
}
/** The longest a wake waits for its chat to be unarchived before it goes ahead anyway. */
export const WORKER_UNARCHIVE_HOLD_MS = 90_000;
const FIRST_BACKOFF_MS = 5 * 60_000;
/** A held wake is waiting: retry an unarchive much sooner than an archive. */
const FIRST_UNARCHIVE_BACKOFF_MS = 15_000;
const MAX_WAIT_MS = 7 * 24 * 60 * 60_000;
const MAX_ENTRIES = 500;
/** Chats archived here are remembered this long, and at most this many. */
const ARCHIVED_KEEP_MS = 30 * 24 * 60 * 60_000;
const MAX_ARCHIVED = 2_000;
/** Keep explicit unarchive ACKs through the longest supported owner-family Undo window. */
const RESTORED_KEEP_MS = 3650 * 24 * 60 * 60_000;
const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let filePath = '';
const entries = new Map<string, Entry>();
/** Chats this app archived and has not restored since, with when. */
const archived = new Map<string, number>();
/** Provider-confirmed unarchives, retained so family Undo survives a restart after its ACK. */
const restored = new Map<string, number>();
/** A new archive intent after Undo supersedes any older family's delayed restore reconciliation. */
const archiveAgain = new Map<string, number>();
/** Durable logical clock: never use Date.now to order archive vs Undo vs new archive. */
let nextGeneration = 1;
const latestIntent = new Map<string, Intent>();
const sourceIntents = new Map<string, Map<string, Intent>>();
const acknowledgements = new Map<string, { generation: number; archive: boolean }>();
/** Old dispatched jobs remain identifiable even after a successor's successful ACK. */
const staleLeases = new Map<string, WorkerArchiveJob[]>();
const MAX_SOURCE_INTENTS = 20_000;
const MAX_STALE_LEASES = 20_000;
/** Wakes waiting for their chat to be unarchived, with the timer that lets them go anyway. */
const held = new Map<string, ReturnType<typeof setTimeout>>();
/** Chats whose hold ran out while their unarchive is still owed: they no longer wait. */
const gaveWay = new Set<string>();
const readyListeners = new Set<(conversationId: string) => void>();
let writing: Promise<void> = Promise.resolve();
let lastWriteError: Error | null = null;
let ledgerReadError: Error | null = null;

function enabled(): boolean {
  return getConfig().multiAgent.archiveWorkerChats === true;
}

function cleanId(value: unknown): string | null {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return CONVERSATION_ID.test(id) ? id : null;
}

function count(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
}

function validGeneration(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function validSourceKey(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,160}$/.test(value);
}

const LEASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Version 5 is a causal WAL, not a best-effort cache. Validate the complete
 * snapshot before importing any row: dropping a broken source/generation would
 * silently turn a fenced provider PATCH into a tokenless legacy job.
 */
function validateCausalLedger(raw: {
  nextGeneration?: unknown; entries?: unknown; archived?: unknown; restored?: unknown;
  archiveAgain?: unknown; intents?: unknown; sources?: unknown;
  acknowledgements?: unknown; staleLeases?: unknown
}): void {
  const invalid = (reason: string): never => { throw new Error(`worker archive causal ledger invalid: ${reason}`); };
  const arrays = [raw.entries, raw.archived, raw.restored, raw.archiveAgain,
    raw.intents, raw.sources, raw.acknowledgements, raw.staleLeases];
  if (!arrays.every(Array.isArray)) invalid('required arrays');
  if (!validGeneration(raw.nextGeneration)) invalid('nextGeneration');
  const next = raw.nextGeneration as number;
  const entriesRaw = raw.entries as unknown[];
  const archivedRaw = raw.archived as unknown[];
  const restoredRaw = raw.restored as unknown[];
  const archiveAgainRaw = raw.archiveAgain as unknown[];
  const intentsRaw = raw.intents as unknown[];
  const sourcesRaw = raw.sources as unknown[];
  const acksRaw = raw.acknowledgements as unknown[];
  const staleRaw = raw.staleLeases as unknown[];
  if (entriesRaw.length > MAX_ENTRIES || archivedRaw.length > MAX_ARCHIVED ||
      restoredRaw.length > MAX_ARCHIVED || sourcesRaw.length > MAX_SOURCE_INTENTS ||
      staleRaw.length > MAX_STALE_LEASES || intentsRaw.length > MAX_SOURCE_INTENTS ||
      acksRaw.length > MAX_SOURCE_INTENTS || archiveAgainRaw.length > MAX_SOURCE_INTENTS)
    invalid('record bounds');
  const row = (value: unknown, where: string): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${where} object`);
    return value as Record<string, unknown>;
  };
  const id = (value: unknown, where: string): string => {
    if (typeof value !== 'string' || cleanId(value) !== value) invalid(`${where} conversationId`);
    return value as string;
  };
  const gen = (value: unknown, where: string): number => {
    if (!validGeneration(value) || value >= next) invalid(`${where} generation`);
    return value as number;
  };
  const operation = (value: unknown, where: string): boolean => {
    if (typeof value !== 'boolean') invalid(`${where} operation`);
    return value as boolean;
  };
  const source = (value: unknown, where: string): string => {
    if (!validSourceKey(value)) invalid(`${where} sourceKey`);
    return value as string;
  };
  const lease = (value: unknown, where: string): string => {
    if (typeof value !== 'string' || !LEASE_ID.test(value)) invalid(`${where} leaseId`);
    return value as string;
  };
  const timestamp = (value: unknown, where: string): number => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) invalid(`${where} timestamp`);
    return value as number;
  };
  const unique = (set: Set<string>, key: string, where: string): void => {
    if (set.has(key)) invalid(`${where} duplicate`);
    set.add(key);
  };
  const intentMap = new Map<string, { generation: number; archive: boolean; sourceKey?: string }>();
  const sourceMap = new Map<string, Map<string, { generation: number; archive: boolean }>>();
  const byGeneration = new Map<string, Map<number, { archive: boolean; sourceKey: string }>>();
  const seenIntents = new Set<string>();
  const seenSources = new Set<string>();
  const generations = new Set<number>();
  for (const rawIntent of intentsRaw) {
    const value = row(rawIntent, 'intent');
    const chat = id(value.conversationId, 'intent');
    unique(seenIntents, chat, 'intent');
    const generation = gen(value.generation, 'intent');
    if (generations.has(generation)) invalid('intent generation reused');
    generations.add(generation);
    const archive = operation(value.archive, 'intent');
    const sourceKey = value.sourceKey === undefined ? undefined : source(value.sourceKey, 'intent');
    intentMap.set(chat, { generation, archive, ...(sourceKey ? { sourceKey } : {}) });
  }
  for (const rawSource of sourcesRaw) {
    const value = row(rawSource, 'source');
    const chat = id(value.conversationId, 'source');
    const sourceKey = source(value.sourceKey, 'source');
    unique(seenSources, `${chat}:${sourceKey}`, 'source');
    const generation = gen(value.generation, 'source');
    const archive = operation(value.archive, 'source');
    const sources = sourceMap.get(chat) ?? new Map();
    sources.set(sourceKey, { generation, archive });
    sourceMap.set(chat, sources);
    const knownGenerations = byGeneration.get(chat) ?? new Map();
    if (knownGenerations.has(generation)) invalid('source generation reused');
    knownGenerations.set(generation, { archive, sourceKey });
    byGeneration.set(chat, knownGenerations);
    const current = intentMap.get(chat);
    if (!current) invalid('source without latest intent');
    const latest = current!;
    if (generation > latest.generation) invalid('source after latest intent');
    if (generation === latest.generation &&
        (latest.sourceKey !== sourceKey || latest.archive !== archive))
      invalid('source contradicts latest intent');
  }
  for (const [chat, intent] of intentMap) {
    if (intent.sourceKey && sourceMap.get(chat)?.get(intent.sourceKey)?.generation !== intent.generation)
      invalid('latest intent missing source');
    if (!intent.sourceKey && byGeneration.get(chat)?.has(intent.generation))
      invalid('legacy intent collides with sourced generation');
  }
  const receiptIds = new Set<string>();
  const seenEntries = new Set<string>();
  for (const rawEntry of entriesRaw) {
    const value = row(rawEntry, 'entry');
    const chat = id(value.conversationId, 'entry');
    unique(seenEntries, chat, 'entry');
    const archive = operation(value.archive, 'entry');
    timestamp(value.queuedAt, 'entry.queuedAt');
    timestamp(value.dueAt, 'entry.dueAt');
    if (!Number.isSafeInteger(value.attempts) || (value.attempts as number) < 0 ||
        typeof value.leased !== 'boolean' || typeof value.rearchive !== 'boolean' ||
        (value.explicit !== undefined && typeof value.explicit !== 'boolean'))
      invalid('entry fields');
    const current = intentMap.get(chat);
    if (value.sourceKey !== undefined || value.generation !== undefined || value.leaseId !== undefined) {
      const sourceKey = source(value.sourceKey, 'entry');
      const generation = gen(value.generation, 'entry');
      if (!current || current.generation !== generation || current.sourceKey !== sourceKey ||
          current.archive !== archive || sourceMap.get(chat)?.get(sourceKey)?.generation !== generation)
        invalid('entry source/current intent mismatch');
      if (value.explicit !== true || value.rearchive !== false) invalid('fenced entry flags');
      if (value.leased === true) unique(receiptIds, lease(value.leaseId, 'entry'), 'lease');
      else if (value.leaseId !== undefined) invalid('unleased entry has leaseId');
    } else {
      if (current?.sourceKey) invalid('fenced entry downgraded to legacy');
      if (value.leased === true && current?.sourceKey) invalid('legacy job with fenced intent');
    }
  }
  const validateStateIndex = (values: unknown[], name: string): Set<string> => {
    const ids = new Set<string>();
    for (const rawIndex of values) {
      const value = row(rawIndex, name);
      const chat = id(value.conversationId, name);
      unique(ids, chat, name);
      timestamp(value.at, name);
    }
    return ids;
  };
  const archivedIds = validateStateIndex(archivedRaw, 'archived');
  const restoredIds = validateStateIndex(restoredRaw, 'restored');
  validateStateIndex(archiveAgainRaw, 'archiveAgain');
  for (const chat of archivedIds) if (restoredIds.has(chat)) invalid('archived and restored conflict');
  const seenAcks = new Set<string>();
  for (const rawAck of acksRaw) {
    const value = row(rawAck, 'ack');
    const chat = id(value.conversationId, 'ack');
    unique(seenAcks, chat, 'ack');
    const generation = gen(value.generation, 'ack');
    const archive = operation(value.archive, 'ack');
    const issued = byGeneration.get(chat)?.get(generation);
    if (!issued || issued.archive !== archive || !intentMap.has(chat) ||
        generation > intentMap.get(chat)!.generation) invalid('ack without source generation');
    if (intentMap.get(chat)?.generation === generation) {
      if (archive && !archivedIds.has(chat)) invalid('current archive ACK missing provider state');
      if (!archive && !restoredIds.has(chat)) invalid('current restore ACK missing provider state');
      if (archive && restoredIds.has(chat)) invalid('ack/restored mismatch');
      if (!archive && archivedIds.has(chat)) invalid('ack/archived mismatch');
    }
  }
  for (const rawStale of staleRaw) {
    const value = row(rawStale, 'stale lease');
    const chat = id(value.conversationId, 'stale lease');
    const generation = gen(value.generation, 'stale lease');
    const sourceKey = source(value.sourceKey, 'stale lease');
    const archive = operation(value.archive, 'stale lease');
    unique(receiptIds, lease(value.leaseId, 'stale lease'), 'lease');
    const issued = sourceMap.get(chat)?.get(sourceKey);
    if (!issued || issued.generation !== generation || issued.archive !== archive ||
        !intentMap.has(chat) || generation > intentMap.get(chat)!.generation)
      invalid('stale lease without source generation');
  }
}

/** A source key is consumed once, even if its caller crashes before recording the result. */
function recordIntent(id: string, archive: boolean, sourceKey?: string): Intent | null {
  if (sourceKey !== undefined && !validSourceKey(sourceKey)) throw new Error('Invalid provider intent source key');
  const old = sourceKey === undefined ? undefined : sourceIntents.get(id)?.get(sourceKey);
  if (old) {
    if (old.archive !== archive) throw new Error('Conflicting provider intent source key');
    return latestIntent.get(id)?.generation === old.generation ? old : null;
  }
  if (!Number.isSafeInteger(nextGeneration + 1)) throw new Error('Provider intent generation exhausted');
  if (sourceKey !== undefined) {
    const size = [...sourceIntents.values()].reduce((total, values) => total + values.size, 0);
    if (size >= MAX_SOURCE_INTENTS) throw new Error('Provider intent source ledger is full; refusing ambiguous replay');
  }
  const intent: Intent = { generation: nextGeneration++, archive, ...(sourceKey ? { sourceKey } : {}) };
  latestIntent.set(id, intent);
  if (sourceKey) {
    const sources = sourceIntents.get(id) ?? new Map<string, Intent>();
    sources.set(sourceKey, intent);
    sourceIntents.set(id, sources);
  }
  return intent;
}

function rememberStaleLease(id: string, job: WorkerArchiveJob): void {
  if (!job.leaseId || !validGeneration(job.generation) || !job.sourceKey) return;
  const list = staleLeases.get(id) ?? [];
  if (list.some(value => value.leaseId === job.leaseId)) return;
  if ([...staleLeases.values()].reduce((total, value) => total + value.length, 0) >= MAX_STALE_LEASES)
    throw new Error('Provider job lease history is full; refusing an untracked concurrent PATCH');
  list.push(job);
  staleLeases.set(id, list);
}

function currentLeasedJob(entry: Entry): WorkerArchiveJob {
  return { conversationId: entry.conversationId, archive: entry.archive,
    generation: entry.generation, sourceKey: entry.sourceKey, leaseId: entry.leaseId };
}

function replaceWithFencedJob(id: string, intent: Intent, now: number): void {
  const previous = entries.get(id);
  if (previous?.leased) rememberStaleLease(id, currentLeasedJob(previous));
  const staleLease = previous?.leased && previous.leaseId
    ? { conversationId: id, archive: previous.archive, generation: previous.generation,
      sourceKey: previous.sourceKey, leaseId: previous.leaseId }
    : previous?.staleLease;
  entries.set(id, {
    conversationId: id, archive: intent.archive, queuedAt: now, dueAt: now,
    attempts: 0, notBefore: staleLease ? now + WORKER_ARCHIVE_LEASE_MS : 0,
    leased: false, rearchive: false, explicit: true,
    generation: intent.generation, sourceKey: intent.sourceKey,
    ...(staleLease ? { staleLease } : {})
  });
}

export function initWorkerArchivePath(userDataDir: string): void {
  filePath = path.join(userDataDir, 'state', 'worker-archive.json');
}

export async function loadWorkerArchive(): Promise<void> {
  ledgerReadError = null;
  entries.clear();
  archived.clear();
  restored.clear();
  archiveAgain.clear();
  latestIntent.clear();
  sourceIntents.clear();
  acknowledgements.clear();
  staleLeases.clear();
  nextGeneration = 1;
  if (!filePath) return;
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf8')) as {
      version?: unknown; nextGeneration?: unknown; entries?: unknown; archived?: unknown;
      restored?: unknown; archiveAgain?: unknown; intents?: unknown; sources?: unknown;
      acknowledgements?: unknown; staleLeases?: unknown
    };
    if (![1, 2, 3, 4, 5].includes(parsed.version as number))
      throw new Error('worker archive ledger version is unsupported');
    if (parsed.version === 5) {
      validateCausalLedger(parsed);
      if (![parsed.entries, parsed.archived, parsed.restored, parsed.archiveAgain,
        parsed.intents, parsed.sources, parsed.acknowledgements, parsed.staleLeases]
        .every(Array.isArray)) throw new Error('worker archive causal ledger is missing required arrays');
      if (!Number.isSafeInteger(parsed.nextGeneration) || (parsed.nextGeneration as number) < 1)
        throw new Error('worker archive generation ledger is invalid');
      nextGeneration = parsed.nextGeneration as number;
      for (const raw of Array.isArray(parsed.intents) ? parsed.intents : []) {
        const value = raw as { conversationId?: unknown; generation?: unknown; archive?: unknown; sourceKey?: unknown };
        const id = cleanId(value.conversationId);
        if (id && validGeneration(value.generation) && typeof value.archive === 'boolean')
          latestIntent.set(id, { generation: value.generation, archive: value.archive,
            ...(typeof value.sourceKey === 'string' ? { sourceKey: value.sourceKey } : {}) });
      }
      for (const raw of Array.isArray(parsed.sources) ? parsed.sources : []) {
        const value = raw as { conversationId?: unknown; generation?: unknown; archive?: unknown; sourceKey?: unknown };
        const id = cleanId(value.conversationId);
        if (id && validGeneration(value.generation) && typeof value.archive === 'boolean' && validSourceKey(value.sourceKey)) {
          const sources = sourceIntents.get(id) ?? new Map<string, Intent>();
          sources.set(value.sourceKey, { generation: value.generation, archive: value.archive, sourceKey: value.sourceKey });
          sourceIntents.set(id, sources);
        }
      }
      for (const raw of Array.isArray(parsed.acknowledgements) ? parsed.acknowledgements : []) {
        const value = raw as { conversationId?: unknown; generation?: unknown; archive?: unknown };
        const id = cleanId(value.conversationId);
        if (id && validGeneration(value.generation) && typeof value.archive === 'boolean')
          acknowledgements.set(id, { generation: value.generation, archive: value.archive });
      }
      for (const raw of Array.isArray(parsed.staleLeases) ? parsed.staleLeases : []) {
        const value = raw as Partial<WorkerArchiveJob>;
        const id = cleanId(value.conversationId);
        if (id && validGeneration(value.generation) && validSourceKey(value.sourceKey) &&
            typeof value.leaseId === 'string' && /^[0-9a-f-]{36}$/.test(value.leaseId) &&
            typeof value.archive === 'boolean')
          rememberStaleLease(id, { conversationId: id, archive: value.archive,
            generation: value.generation, sourceKey: value.sourceKey, leaseId: value.leaseId });
      }
    }
    for (const raw of Array.isArray(parsed.entries) ? parsed.entries : []) {
      const value = raw as Partial<Entry>;
      const id = cleanId(value.conversationId);
      if (!id) continue;
      // A lease never outlives the process that took it. Version 1 files only held archives.
      entries.set(id, {
        conversationId: id, archive: value.archive !== false, queuedAt: count(value.queuedAt), dueAt: count(value.dueAt),
        attempts: count(value.attempts), notBefore: 0, leased: false, rearchive: value.rearchive === true,
        explicit: value.explicit === true, ...(validGeneration(value.generation) ? { generation: value.generation } : {}),
        ...(typeof value.sourceKey === 'string' ? { sourceKey: value.sourceKey } : {})
      });
      if (parsed.version === 5 && value.leased && value.leaseId) {
        const tracked = entries.get(id)!;
        rememberStaleLease(id, { conversationId: id, archive: tracked.archive,
          generation: tracked.generation, sourceKey: tracked.sourceKey, leaseId: value.leaseId });
      }
    }
    for (const raw of Array.isArray(parsed.archived) ? parsed.archived : []) {
      const value = raw as { conversationId?: unknown; at?: unknown };
      const id = cleanId(value.conversationId);
      if (id) archived.set(id, count(value.at));
    }
    for (const raw of Array.isArray(parsed.restored) ? parsed.restored : []) {
      const value = raw as { conversationId?: unknown; at?: unknown };
      const id = cleanId(value.conversationId);
      if (id) restored.set(id, count(value.at));
    }
    for (const raw of Array.isArray(parsed.archiveAgain) ? parsed.archiveAgain : []) {
      const value = raw as { conversationId?: unknown; at?: unknown };
      const id = cleanId(value.conversationId);
      if (id) archiveAgain.set(id, count(value.at));
    }
    if (parsed.version === 5) {
      const generations = [...latestIntent.values(), ...[...sourceIntents.values()].flatMap(value => [...value.values()])]
        .map(value => value.generation);
      if (generations.some(value => value >= nextGeneration) ||
          [...entries.values()].some(value => (value.generation ?? 0) >= nextGeneration))
        throw new Error('worker archive generation regressed');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // A validation failure must not expose a partly parsed snapshot as
      // provider authority, even to readers that do not directly dispatch.
      entries.clear();
      archived.clear();
      restored.clear();
      archiveAgain.clear();
      latestIntent.clear();
      sourceIntents.clear();
      acknowledgements.clear();
      staleLeases.clear();
      nextGeneration = 1;
      ledgerReadError = error instanceof Error ? error : new Error(String(error));
      logWarn(`Worker archive queue unreadable; provider operations fail closed: ${ledgerReadError.message}`);
    }
  }
}

function persist(): void {
  if (ledgerReadError) throw ledgerReadError;
  if (!filePath) return;
  // Snapshot every transition and serialize publication. Coalescing with a boolean
  // used to drop a later ACK/revoke while an earlier rename was still in flight.
  const saved = [...entries.values()].map(({ notBefore: _notBefore, staleLease: _staleLease, ...entry }) => entry);
  const known = [...archived].map(([conversationId, at]) => ({ conversationId, at }));
  const knownRestored = [...restored].map(([conversationId, at]) => ({ conversationId, at }));
  const knownArchiveAgain = [...archiveAgain].map(([conversationId, at]) => ({ conversationId, at }));
  const knownIntents = [...latestIntent].map(([conversationId, intent]) => ({ conversationId, ...intent }));
  const knownSources = [...sourceIntents].flatMap(([conversationId, values]) =>
    [...values.values()].map(value => ({ conversationId, ...value })));
  const knownAcks = [...acknowledgements].map(([conversationId, ack]) => ({ conversationId, ...ack }));
  const knownStaleLeases = [...staleLeases.values()].flat();
  const generation = nextGeneration;
  writing = writing.then(async () => {
    const temporary = `${filePath}.tmp`;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(temporary, JSON.stringify({ version: 5, nextGeneration: generation,
      entries: saved, archived: known, restored: knownRestored, archiveAgain: knownArchiveAgain,
      intents: knownIntents, sources: knownSources, acknowledgements: knownAcks,
      staleLeases: knownStaleLeases }), 'utf8');
    const temporaryHandle = await fs.open(temporary, 'r');
    try { await temporaryHandle.sync(); }
    finally { await temporaryHandle.close(); }
    await fs.rename(temporary, filePath);
    if (process.platform !== 'win32') {
      const folder = await fs.open(path.dirname(filePath), 'r');
      try { await folder.sync(); }
      finally { await folder.close(); }
    }
  }).then(() => { lastWriteError = null; }, error => {
    lastWriteError = error instanceof Error ? error : new Error(String(error));
    logWarn(`Worker archive queue not saved: ${lastWriteError.message}`);
  });
}

/** Resolves once every change so far has reached the disk (tests, shutdown). */
export async function workerArchiveWritten(): Promise<void> {
  if (ledgerReadError) throw ledgerReadError;
  await writing;
  if (lastWriteError) {
    // A failed rename leaves the in-memory result intact. Retry publishing that
    // exact latest state before a caller treats the provider ACK as durable.
    lastWriteError = null;
    persist();
    await writing;
    if (lastWriteError) throw lastWriteError;
  }
}

function rememberArchived(id: string, now: number): void {
  restored.delete(id);
  archived.delete(id);
  archived.set(id, now);
  for (const [old, at] of archived) {
    if (archived.size <= MAX_ARCHIVED && now - at <= ARCHIVED_KEEP_MS) break;
    archived.delete(old);
  }
}

function rememberRestored(id: string, now: number): void {
  archived.delete(id);
  restored.delete(id);
  restored.set(id, now);
  for (const [old, at] of restored) {
    if (restored.size <= MAX_ARCHIVED && now - at <= RESTORED_KEEP_MS) break;
    restored.delete(old);
  }
}

/**
 * Queues worker chats to archive, when the setting is on: those of a run that just ended, or
 * (with `delayMs`) one whose worker just reported its task done. The delay lets that worker's
 * last answer finish, and lets a wake that follows at once simply drop the entry.
 */
export function queueWorkerArchives(conversationIds: readonly string[], now = Date.now(), delayMs = 0,
  explicit = false, sourceKey?: string): void {
  if (ledgerReadError) throw ledgerReadError;
  if (!explicit && !enabled()) return;
  if (sourceKey !== undefined && !explicit) throw new Error('Fenced provider archives must be explicit');
  if (sourceKey !== undefined) {
    const wanted = [...new Set(conversationIds.map(cleanId).filter((id): id is string => !!id))];
    const additions = wanted.filter(id => !entries.has(id) && !archived.has(id));
    if (entries.size + additions.length > MAX_ENTRIES)
      throw new Error('The fenced provider archive queue is full');
    for (const id of wanted) {
      const intent = recordIntent(id, true, sourceKey);
      if (!intent) continue; // A newer intent superseded this WAL replay.
      if (entries.get(id)?.generation === intent.generation || acknowledgements.get(id)?.generation === intent.generation)
        continue; // Same sourceKey / generation: no duplicate PATCH.
      archiveAgain.delete(id);
      restored.delete(id);
      replaceWithFencedJob(id, intent, now);
    }
    if (wanted.length) persist();
    return;
  }
  if (explicit) {
    const wanted = [...new Set(conversationIds.map(cleanId).filter((id): id is string => !!id))];
    const additions = wanted.filter(id => !entries.has(id) && !archived.has(id));
    if (entries.size + additions.length > MAX_ENTRIES)
      throw new Error('The provider archive queue is full; the explicit archive request remains pending');
  }
  let added = 0;
  let changed = false;
  for (const value of conversationIds) {
    const id = cleanId(value);
    if (!id) continue;
    if (restored.delete(id)) {
      archiveAgain.set(id, Math.max(archiveAgain.get(id) ?? 0, now));
      recordIntent(id, true);
    }
    const entry = entries.get(id);
    if (entry?.archive && explicit && !entry.explicit) {
      entry.explicit = true;
      entry.dueAt = Math.min(entry.dueAt, now);
      entry.notBefore = 0;
      changed = true;
    }
    if (entry && !entry.archive) {
      // A wake is restoring this chat, and now its run is over after all.
      archiveAgain.set(id, Math.max(archiveAgain.get(id) ?? 0, now));
      recordIntent(id, true);
      if (entry.leased) entry.rearchive = true;
      else {
        entries.delete(id);
        gaveWay.delete(id);
        release(id);
      }
      changed = true;
      continue;
    }
    if (entry || entries.size >= MAX_ENTRIES) continue;
    if (archived.has(id)) { archiveAgain.set(id, Math.max(archiveAgain.get(id) ?? 0, now)); recordIntent(id, true); changed = true; continue; }
    recordIntent(id, true);
    entries.set(id, {
      conversationId: id, archive: true, queuedAt: now, dueAt: now + delayMs, attempts: 0, notBefore: 0, leased: false, rearchive: false, explicit
    });
    added += 1;
  }
  if (added) logInfo(`worker archive: queued ${added} worker chat(s)`);
  if (added || changed) persist();
}

/** Queue a provider-side restore for an explicitly restored local archive family. */
export function requestWorkerArchiveRestore(conversationIds: readonly string[], now = Date.now(),
  sourceKey?: string, archiveSourceKey?: string): void {
  if (ledgerReadError) throw ledgerReadError;
  if (sourceKey !== undefined) {
    if (!validSourceKey(sourceKey) || !validSourceKey(archiveSourceKey))
      throw new Error('Fenced family Undo requires exact archive and restore source keys');
    const wanted = [...new Set(conversationIds.map(cleanId).filter((id): id is string => !!id))];
    const additions = wanted.filter(id => !entries.has(id));
    if (entries.size + additions.length > MAX_ENTRIES) throw new Error('The fenced provider restore queue is full');
    for (const id of wanted) {
      let archiveIntent = sourceIntents.get(id)?.get(archiveSourceKey!);
      if (!archiveIntent) {
        // Family WAL v1 predates source keys. Adopt only when no intervening
        // provider intent is known; never fabricate precedence over a newer one.
        if (latestIntent.has(id)) continue;
        archiveIntent = recordIntent(id, true, archiveSourceKey) ?? undefined;
      }
      if (!archiveIntent) continue;
      const current = latestIntent.get(id);
      if (!current || (current.generation > archiveIntent.generation && current.sourceKey !== sourceKey))
        continue;
      const intent = recordIntent(id, false, sourceKey);
      if (!intent) continue;
      if (entries.get(id)?.generation === intent.generation ||
          acknowledgements.get(id)?.generation === intent.generation) continue;
      archiveAgain.delete(id);
      replaceWithFencedJob(id, intent, now);
    }
    if (wanted.length) persist();
    return;
  }
  const wanted = [...new Set(conversationIds.map(cleanId).filter((id): id is string => !!id))];
  const additions = wanted.filter(id => !entries.has(id) && !restored.has(id));
  if (entries.size + additions.length > MAX_ENTRIES)
    throw new Error('The provider restore queue is full; the owner-family Undo remains pending');
  let changed = false;
  for (const id of wanted) {
    if (archiveAgain.delete(id)) changed = true;
    const entry = entries.get(id);
    if (entry) {
      if (restored.delete(id)) changed = true;
      if (entry.archive || entry.rearchive) {
        // If an archive PATCH is already leased, its ACK will be followed by this restore.
        // The leased request is not revoked by pretending it never reached ChatGPT.
        entry.archive = false;
        entry.rearchive = false;
        entry.dueAt = now;
        entry.notBefore = 0;
        entry.attempts = 0;
        restored.delete(id);
        changed = true;
      }
      continue;
    }
    if (restored.has(id)) continue;
    archiveAgain.delete(id);
    // The family receipt is the authority for an explicit Undo. Its provider archive ACK
    // may have aged out of this bounded convenience index or the provider may never have
    // completed the archive request; PATCH is idempotent, so queue an unarchive either way.
    if (entries.size >= MAX_ENTRIES) continue;
    entries.set(id, { conversationId: id, archive: false, queuedAt: now, dueAt: now,
      attempts: 0, notBefore: 0, leased: false, rearchive: false, explicit: true });
    changed = true;
  }
  if (changed) persist();
}

/**
 * Whether a chat can be typed into now: a wake of its worker, or a message you send it. A queued
 * archive that has not started is simply dropped. A chat archived here (or being archived) is
 * unarchived first: the answer is false until then, and {@link onWorkerChatReady} names the chat
 * once it may go ahead. After {@link WORKER_UNARCHIVE_HOLD_MS} it goes ahead anyway.
 */
export function readyForWake(conversationId: string, now = Date.now()): boolean {
  if (ledgerReadError) return false;
  const id = cleanId(conversationId);
  if (!id) return true;
  const currentIntent = latestIntent.get(id);
  if (currentIntent?.archive && currentIntent.sourceKey) {
    // A durable owner/family archive has a causal source. A wake must publish a newer,
    // fenced restore intent instead of downgrading that ledger entry to a legacy job.
    requestWorkerArchiveRestore([id], now, `wake:${currentIntent.generation}:${id}`, currentIntent.sourceKey);
  }
  const supersededArchive = archiveAgain.delete(id);
  const entry = entries.get(id);
  if (entry?.archive && !entry.leased) {
    entries.delete(id);
    persist();
    return true;
  }
  if (!entry && !archived.has(id)) {
    if (supersededArchive) persist();
    return true;
  }
  if (gaveWay.has(id)) {
    if (supersededArchive) persist();
    return true;
  }
  if (!entry || entry.archive || entry.rearchive) {
    if (!entry) {
      entries.set(id, {
        conversationId: id, archive: false, queuedAt: now, dueAt: 0, attempts: 0, notBefore: 0, leased: false, rearchive: false
      });
    } else {
      // Being archived right now: restore it as soon as that settles.
      if (entry.archive) entry.attempts = 0;
      entry.archive = false;
      entry.rearchive = false;
    }
    logInfo(`worker archive: unarchiving ${id} before it is typed into`);
    persist();
  }
  if (!held.has(id)) {
    const timer = setTimeout(() => {
      if (!held.has(id)) return;
      logWarn(`worker archive: ${id} is not unarchived yet; going ahead anyway`);
      gaveWay.add(id);
      release(id);
    }, WORKER_UNARCHIVE_HOLD_MS);
    timer.unref?.();
    held.set(id, timer);
  }
  return false;
}

/** Called with a chat whose held wake may now go ahead. */
export function onWorkerChatReady(listener: (conversationId: string) => void): () => void {
  readyListeners.add(listener);
  return () => readyListeners.delete(listener);
}

function release(id: string): void {
  const timer = held.get(id);
  if (timer === undefined) return;
  clearTimeout(timer);
  held.delete(id);
  for (const listener of readyListeners) listener(id);
}

/** The next job, leased to the caller; null when nothing is due. Restores go first. */
export function nextWorkerArchive(now = Date.now()): WorkerArchiveJob | null {
  if (ledgerReadError) return null;
  let dropped = false;
  let next: Entry | null = null;
  for (const entry of entries.values()) {
    if (entry.archive && now - entry.queuedAt > MAX_WAIT_MS) {
      entries.delete(entry.conversationId);
      logWarn(`worker archive: gave up on ${entry.conversationId} after a week`);
      dropped = true;
      continue;
    }
    if (entry.notBefore > now || entry.dueAt > now || (entry.archive && !enabled() && !entry.explicit)) continue;
    if (!entry.archive) { next = entry; break; }
    next ??= entry;
  }
  if (dropped) persist();
  if (!next) return null;
  if (next.sourceKey && next.leased && next.leaseId) rememberStaleLease(next.conversationId, currentLeasedJob(next));
  next.notBefore = now + WORKER_ARCHIVE_LEASE_MS;
  next.leased = true;
  if (next.sourceKey && validGeneration(next.generation)) {
    next.leaseId = randomUUID();
    persist(); // Crash after dispatch must not erase which lease was issued.
    return { conversationId: next.conversationId, archive: next.archive,
      generation: next.generation, sourceKey: next.sourceKey, leaseId: next.leaseId };
  }
  return { conversationId: next.conversationId, archive: next.archive };
}

/** What the browser reported for one leased job. */
export function settleWorkerArchive(conversationId: string, outcome: WorkerArchiveOutcome, now = Date.now(),
  receipt?: WorkerArchiveJob): void {
  if (ledgerReadError) return;
  const id = cleanId(conversationId);
  const entry = id ? entries.get(id) : undefined;
  if (id && receipt?.leaseId) {
    const old = staleLeases.get(id);
    const oldIndex = old?.findIndex(value => value.leaseId === receipt.leaseId &&
      value.generation === receipt.generation && value.archive === receipt.archive &&
      value.sourceKey === receipt.sourceKey) ?? -1;
    if (old && oldIndex >= 0) {
      old.splice(oldIndex, 1);
      if (!old.length) staleLeases.delete(id);
      // An old PATCH may have overwritten a newer provider state. The only safe
      // response is a fresh PATCH of the current durable intent, not an ACK of it.
      if (outcome === 'archived' || outcome === 'unarchived') {
        const current = latestIntent.get(id);
        if (current) {
          acknowledgements.delete(id);
          archived.delete(id);
          restored.delete(id);
          if (entry?.staleLease?.leaseId === receipt.leaseId) entry.staleLease = undefined;
          replaceWithFencedJob(id, current, now);
        }
      }
      persist();
      return;
    }
  }
  if (!entry) { persist(); return; }
  if (entry.sourceKey) {
    if (!receipt?.leaseId || !receipt.generation || receipt.leaseId !== entry.leaseId ||
        receipt.generation !== entry.generation || receipt.archive !== entry.archive ||
        receipt.sourceKey !== entry.sourceKey) {
      // An older in-flight PATCH may still complete. Never record its ACK for the
      // successor; retry the desired state to compensate its unknown provider effect.
      if (receipt?.leaseId && receipt.leaseId === entry.staleLease?.leaseId &&
          receipt.generation === entry.staleLease.generation &&
          receipt.archive === entry.staleLease.archive) {
        entry.staleLease = undefined;
        entry.notBefore = 0;
        persist();
      }
      return; // Tokenless bridge ACKs cannot authorize strict family receipts.
    }
  }
  entry.leased = false;
  entry.leaseId = undefined;
  if (outcome === 'deferred') {
    // No ChatGPT tab to do it from: try again on a later pass, without spending an attempt.
    entry.notBefore = 0;
    return;
  }
  if (outcome === 'archived') {
    rememberArchived(entry.conversationId, now);
    if (validGeneration(entry.generation)) acknowledgements.set(entry.conversationId,
      { generation: entry.generation, archive: true });
    if (entry.archive) {
      entries.delete(entry.conversationId);
      logInfo(`worker archive: archived ${entry.conversationId}`);
    } else {
      // A wake came while it was being archived: restore it straight away.
      entry.notBefore = 0;
    }
  } else if (outcome === 'unarchived') {
    archived.delete(entry.conversationId);
    rememberRestored(entry.conversationId, now);
    if (validGeneration(entry.generation)) acknowledgements.set(entry.conversationId,
      { generation: entry.generation, archive: false });
    gaveWay.delete(entry.conversationId);
    logInfo(`worker archive: unarchived ${entry.conversationId}`);
    if (entry.rearchive) {
      Object.assign(entry, { archive: true, queuedAt: now, dueAt: now, attempts: 0, notBefore: 0, rearchive: false });
      restored.delete(entry.conversationId);
    } else entries.delete(entry.conversationId);
    release(entry.conversationId);
  } else {
    entry.attempts += 1;
    if (entry.attempts >= WORKER_ARCHIVE_MAX_ATTEMPTS) {
      entries.delete(entry.conversationId);
      logWarn(`worker archive: gave up ${entry.archive ? 'archiving' : 'unarchiving'} ${entry.conversationId} after ${entry.attempts} attempts`);
      gaveWay.delete(entry.conversationId);
      release(entry.conversationId);
    } else {
      entry.notBefore = now + (entry.archive ? FIRST_BACKOFF_MS : FIRST_UNARCHIVE_BACKOFF_MS) * 2 ** (entry.attempts - 1);
    }
  }
  persist();
}

export function resetWorkerArchiveForTests(): void {
  entries.clear();
  archived.clear();
  restored.clear();
  archiveAgain.clear();
  nextGeneration = 1;
  latestIntent.clear();
  sourceIntents.clear();
  acknowledgements.clear();
  staleLeases.clear();
  for (const timer of held.values()) clearTimeout(timer);
  held.clear();
  gaveWay.clear();
  lastWriteError = null;
  ledgerReadError = null;
}

/** Provider ACK, not a queued attempt or a local archive flag. */
export function providerArchiveConfirmed(conversationId: string, sourceKey?: string): boolean {
  if (ledgerReadError) return false;
  const id = cleanId(conversationId);
  if (!id || !archived.has(id)) return false;
  if (sourceKey === undefined) {
    const current = latestIntent.get(id);
    return !current?.sourceKey ||
      (current.archive && acknowledgements.get(id)?.generation === current.generation &&
        acknowledgements.get(id)?.archive === true);
  }
  const generation = sourceIntents.get(id)?.get(sourceKey)?.generation;
  return generation !== undefined && acknowledgements.get(id)?.generation === generation &&
    acknowledgements.get(id)?.archive === true;
}

/** Provider ACK that the explicit restore PATCH completed, including after a restart. */
export function providerUnarchiveConfirmed(conversationId: string, sourceKey?: string): boolean {
  if (ledgerReadError) return false;
  const id = cleanId(conversationId);
  if (!id || !restored.has(id) || entries.has(id)) return false;
  if (sourceKey === undefined) {
    const current = latestIntent.get(id);
    return !current?.sourceKey ||
      (!current.archive && acknowledgements.get(id)?.generation === current.generation &&
        acknowledgements.get(id)?.archive === false);
  }
  const generation = sourceIntents.get(id)?.get(sourceKey)?.generation;
  return generation !== undefined && acknowledgements.get(id)?.generation === generation &&
    acknowledgements.get(id)?.archive === false;
}

/** A later archive request supersedes this older batch's pending Undo PATCH. */
export function workerArchiveIntentAfter(conversationId: string, at: number | string): boolean {
  if (ledgerReadError) return false;
  const id = cleanId(conversationId);
  if (!id) return false;
  if (typeof at === 'number') return (archiveAgain.get(id) ?? 0) > at;
  const old = sourceIntents.get(id)?.get(at);
  const current = latestIntent.get(id);
  // An absent generation is not proof of a newer intent: leave Undo pending.
  return !!old && !!current && current.generation > old.generation &&
    current.sourceKey !== at.replace(/:archive$/, ':restore') && current.archive;
}
