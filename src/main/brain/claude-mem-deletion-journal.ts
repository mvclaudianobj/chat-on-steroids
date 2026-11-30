/** Minimal durable proof and pending-send journal kept outside brain.sqlite so losing
 * that database cannot make an already-exported Chat Marks session look never-used. */
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

interface Journal { version: 1; activated: boolean; sessions: Record<string, true>; pending: Record<string, string>;
  deleting: Record<string, true>; deleted: Record<string, true> }
const empty = (): Journal => ({ version: 1, activated: false, sessions: {}, pending: {}, deleting: {}, deleted: {} });
const validId = (value: string): boolean => /^[a-zA-Z0-9_-]{8,120}$/.test(value);
const validFingerprint = (value: string): boolean => /^[a-f0-9]{64}$/.test(value);
let filename = '';

/** Called by runtime even while disabled; it only records a path and creates no file. */
export function configureClaudeMemDeletionJournal(pathname: string | null): void {
  if (pathname !== null && (!path.isAbsolute(pathname) || path.normalize(pathname) !== pathname || pathname.includes('\0') || path.basename(pathname).startsWith('.')))
    throw new Error('Invalid claude-mem deletion journal path');
  filename = pathname ?? '';
}
export function claudeMemDeletionJournalConfigured(): boolean { return Boolean(filename); }
export function claudeMemDeletionJournalActivated(): boolean { return read().activated; }
/** Persist proof before the integration can send its first observation. */
export function markClaudeMemDeletionJournalActivated(): void {
  if (!filename) throw new Error('claude-mem deletion journal path is not configured');
  const journal = read();
  journal.activated = true;
  write(journal);
}

function read(): Journal {
  if (!filename || !existsSync(filename)) return empty();
  const folder = path.dirname(filename);
  const dir = lstatSync(folder);
  if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && dir.uid !== process.getuid())) throw new Error('Unsafe claude-mem deletion journal directory');
  const handle = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let data: string;
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 4 * 1024 * 1024 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw new Error('Unsafe claude-mem deletion journal file');
    data = readFileSync(handle, 'utf8');
  } finally { closeSync(handle); }
  const value = JSON.parse(data) as Journal;
  if (value.activated === undefined) value.activated = false;
  if (value.deleting === undefined) value.deleting = {};
  if (value.deleted === undefined) value.deleted = {};
  if (value.version !== 1 || typeof value.activated !== 'boolean' || !value.sessions || !value.pending ||
      !value.deleting || !value.deleted ||
      Object.entries(value.sessions).some(([id, marker]) => !validId(id) || marker !== true) ||
      Object.entries(value.deleting).some(([id, marker]) => !validId(id) || marker !== true) ||
      Object.entries(value.deleted).some(([id, marker]) => !validId(id) || marker !== true) ||
      Object.entries(value.pending).some(([fingerprint, id]) => !validFingerprint(fingerprint) || !validId(id)) ||
      Object.keys(value.sessions).length > 50_000 || Object.keys(value.deleting).length > 50_000 ||
      Object.keys(value.deleted).length > 50_000 || Object.keys(value.pending).length > 50_000)
    throw new Error('Invalid claude-mem deletion journal');
  return value;
}

function write(value: Journal): void {
  if (!filename) throw new Error('claude-mem deletion journal path is not configured');
  const folder = path.dirname(filename);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const dir = lstatSync(folder);
  if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && dir.uid !== process.getuid())) throw new Error('Unsafe claude-mem deletion journal directory');
  if (Object.keys(value.sessions).length > 50_000 || Object.keys(value.deleting).length > 50_000 ||
      Object.keys(value.deleted).length > 50_000 || Object.keys(value.pending).length > 50_000)
    throw new Error('claude-mem deletion journal limit reached');
  const temporary = path.join(folder, `.claude-mem-delete-${randomUUID()}.tmp`);
  const handle = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { writeFileSync(handle, JSON.stringify(value)); fsyncSync(handle); } finally { closeSync(handle); }
  try {
    renameSync(temporary, filename);
    const directory = openSync(folder, constants.O_RDONLY);
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } catch (error) { try { unlinkSync(temporary); } catch { /* best effort */ } throw error; }
}

export function claudeMemDeletionJournalHasSession(sessionId: string): boolean {
  if (!validId(sessionId)) throw new Error('Invalid claude-mem session identity');
  return Boolean(read().sessions[sessionId]);
}

export function claudeMemDeletionJournalPending(sessionId: string): string[] {
  if (!validId(sessionId)) throw new Error('Invalid claude-mem session identity');
  const journal = read();
  return Object.entries(journal.pending).filter(([, owner]) => owner === sessionId).map(([fingerprint]) => fingerprint);
}
export function claudeMemDeletionJournalPendingSessions(): string[] { return Object.keys(read().deleting); }
export function claudeMemDeletionJournalPendingCount(): number {
  const journal = read();
  return Object.keys(journal.pending).length + Object.keys(journal.deleting).length;
}
export function markClaudeMemSessionDeletion(sessionId: string): void {
  if (!validId(sessionId)) throw new Error('Invalid claude-mem session identity');
  const journal = read();
  journal.sessions[sessionId] = true;
  journal.deleting[sessionId] = true;
  write(journal);
}

/** Write ahead of POST; a timeout cannot erase evidence that the server may commit later. */
export function recordClaudeMemSaveAttempt(sessionId: string, fingerprint: string): void {
  if (!filename) return;
  if (!validId(sessionId) || !validFingerprint(fingerprint)) throw new Error('Invalid claude-mem save attempt identity');
  const journal = read();
  // Deletion is terminal for this immutable Chat Marks session identity. This
  // synchronous check precedes both journal publication and the caller's POST.
  if (journal.deleting[sessionId] || journal.deleted[sessionId])
    throw new Error('claude-mem session deletion is already staged');
  journal.sessions[sessionId] = true;
  journal.pending[fingerprint] = sessionId;
  write(journal);
}

/** Call only after the Brain mapping/outbox ACK is durable. */
export function ackClaudeMemSaveAttempt(sessionId: string, fingerprint: string): void {
  if (!filename) return;
  if (!validId(sessionId) || !validFingerprint(fingerprint)) throw new Error('Invalid claude-mem save attempt identity');
  const journal = read();
  if (journal.pending[fingerprint] === sessionId) delete journal.pending[fingerprint];
  journal.sessions[sessionId] = true;
  write(journal);
}

/** A discovery result has been durably queued and all pending POSTs for the session were found. */
export function completeClaudeMemSessionJournal(sessionId: string): void {
  if (!filename) return;
  if (!validId(sessionId)) throw new Error('Invalid claude-mem session identity');
  const journal = read();
  if (Object.values(journal.pending).includes(sessionId)) throw new Error('claude-mem save attempt remains ambiguous');
  if (!journal.deleting[sessionId]) throw new Error('claude-mem session deletion is not staged');
  delete journal.sessions[sessionId];
  delete journal.deleting[sessionId];
  // Keep a durable terminal tombstone so a live capture racing after cleanup
  // cannot reopen this session and export content again.
  journal.deleted[sessionId] = true;
  write(journal);
}
