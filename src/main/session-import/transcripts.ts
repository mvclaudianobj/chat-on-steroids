/** Bounded read-only discovery of Claude Code and Codex CLI JSONL transcripts. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { redactPersonalText, redactSecretText } from '../redaction.js';
import { redactVaultText } from '../marks-vault-redaction.js';
import { SESSION_IMPORT_PAGE_SIZE, type SessionImportDatabase, type SessionImportPage, type SessionImportRow } from '../../shared/session-import.js';

export type TranscriptKind = 'claude' | 'codex';
export interface TranscriptMessage { role: 'user' | 'assistant'; text: string; time: number; model?: string }
export interface Transcript { kind: TranscriptKind; sourceId: string; sessionId: string; title: string; directory: string;
  sourceDirectory: string; updated: number; messages: TranscriptMessage[]; fileDigest: string; truncated: boolean }
const MAX_FILES = 512, MAX_DIRS = 3000, MAX_DEPTH = 12, MAX_BYTES = 12 * 1024 * 1024;
const MAX_MESSAGES = 400, MAX_LINE = 64 * 1024, MAX_TEXT = 4000;
const redactImportText = (value: string): string => redactPersonalText(redactVaultText(redactSecretText(value)));
let rootsOverride: Partial<Record<TranscriptKind, string>> | null = null;
export function configureTranscriptRootsForTests(roots: Partial<Record<TranscriptKind, string>> | null): void {
  rootsOverride = roots;
}
const opaque = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
function rootOf(kind: TranscriptKind): string {
  return rootsOverride?.[kind] ?? path.join(homedir(), kind === 'claude' ? '.claude/projects' : '.codex/sessions');
}
function isDirectory(file: string): boolean {
  try { const stat = lstatSync(file); return stat.isDirectory() && !stat.isSymbolicLink(); } catch { return false; }
}
function isFile(file: string): boolean {
  try { const stat = lstatSync(file); return stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= MAX_BYTES; }
  catch { return false; }
}
function collect(root: string): string[] {
  if (!isDirectory(root)) return [];
  const files: string[] = [], queue: Array<{folder:string; depth:number}> = [{folder:root,depth:0}];
  let dirs = 0;
  while (queue.length && files.length < MAX_FILES && dirs++ < MAX_DIRS) {
    const { folder, depth } = queue.shift()!;
    let entries;
    try { entries = readdirSync(folder, {withFileTypes:true}); } catch { continue; }
    for (const entry of entries.slice(0, 1500)) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory() && depth < MAX_DEPTH && queue.length < MAX_DIRS) queue.push({folder:full,depth:depth+1});
      else if (entry.isFile() && entry.name.endsWith('.jsonl') && isFile(full)) files.push(full);
      if (files.length >= MAX_FILES) break;
    }
  }
  return files;
}
function source(kind: TranscriptKind): {id:string;root:string;files:string[]} {
  const root = rootOf(kind);
  return {id:opaque(`transcript:${kind}:${root}`),root,files:collect(root)};
}
function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function stamp(raw: unknown, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e11 ? raw : raw * 1000;
  if (typeof raw === 'string') { const millis = Date.parse(raw); if (Number.isFinite(millis)) return millis; }
  return fallback;
}
function parts(value: unknown, allowed: ReadonlySet<string>): string {
  if (typeof value === 'string') return value.slice(0, MAX_TEXT);
  if (!Array.isArray(value)) return '';
  return value.slice(0, 32).filter(row => allowed.has(String(obj(row).type)))
    .map(row => obj(row).text).filter((text): text is string => typeof text === 'string').join('\n').slice(0, MAX_TEXT);
}
function decode(file: string, kind: TranscriptKind, listing = false): Transcript {
  if (!isFile(file)) throw new Error('Transcript is no longer an eligible regular source');
  const stat = lstatSync(file);
  let bytes: Buffer;
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_BYTES || opened.dev !== stat.dev || opened.ino !== stat.ino)
      throw new Error('Transcript changed type or identity while opening');
    if (listing) {
      bytes = Buffer.allocUnsafe(Math.min(stat.size, 256 * 1024));
      bytes = bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0));
    } else bytes = readFileSync(fd);
  } finally { closeSync(fd); }
  if (bytes.byteLength > MAX_BYTES) throw new Error('Transcript changed during bounded read');
  const fileDigest = createHash('sha256').update(bytes).digest('hex');
  const content = bytes.toString('utf8');
  const messages: TranscriptMessage[] = [];
  let directory = '', model = '', truncated = listing && bytes.byteLength < stat.size;
  for (const line of content.split('\n')) {
    if (messages.length >= MAX_MESSAGES) { truncated = true; break; }
    if (!line.trim() || line.length > MAX_LINE) { if (line.length > MAX_LINE) truncated = true; continue; }
    let entry: Record<string, unknown>;
    try { entry = obj(JSON.parse(line)); } catch { continue; }
    const typ = entry.type;
    const payload = obj(entry.payload);
    if (kind === 'codex') {
      if (typ === 'session_meta') { directory ||= String(payload.cwd ?? '').slice(0, 500); continue; }
      if (typ === 'turn_context') { model ||= String(payload.model ?? '').slice(0, 100); continue; }
      if (typ !== 'response_item' || payload.type !== 'message' || !['user','assistant'].includes(String(payload.role))) continue;
      const content = parts(payload.content, new Set(['input_text','output_text','text']));
      if (content.trim()) messages.push({role:payload.role as TranscriptMessage['role'],text:content,time:stamp(entry.timestamp,stat.mtimeMs),model});
    } else {
      if (typeof entry.cwd === 'string' && !directory) directory = entry.cwd.slice(0, 500);
      if (!['user','assistant'].includes(String(typ))) continue;
      const message = obj(entry.message);
      const role = message.role ?? typ;
      if (role !== 'user' && role !== 'assistant') continue;
      const text = parts(message.content, new Set(['text']));
      if (typeof message.model === 'string') model = message.model.slice(0, 100);
      if (text.trim()) messages.push({role,text,time:stamp(entry.timestamp,stat.mtimeMs),model});
    }
  }
  const first = messages.find(row => row.role === 'user')?.text ?? path.basename(file, '.jsonl');
  const title = redactImportText(first.replace(/\s+/g, ' ').slice(0, 180));
  return {kind,sourceId:opaque(`transcript:${kind}:${rootOf(kind)}`),sessionId:opaque(file),title,
    sourceDirectory:directory || path.dirname(file),
    directory:redactImportText(directory || path.dirname(file)),updated:stat.mtimeMs,
    messages,fileDigest,truncated};
}
function selectedFile(kind: TranscriptKind, sourceId: string, sessionId: string): string {
  const item = source(kind);
  if (item.id !== sourceId) throw new Error('Transcript source is no longer available');
  const file = item.files.find(candidate => opaque(candidate) === sessionId);
  if (!file) throw new Error('Selected transcript no longer exists');
  return file;
}
export function readImportedTranscript(kind: TranscriptKind, sourceId: string, sessionId: string): Transcript {
  return decode(selectedFile(kind, sourceId, sessionId), kind);
}
export function transcriptDigest(item: Transcript): string {
  return createHash('sha256').update(JSON.stringify([item.sourceId,item.sessionId,
    item.fileDigest,item.updated,item.sourceDirectory])).digest('hex');
}
export function transcriptSourceKind(sourceId: string): TranscriptKind | null {
  for (const kind of ['claude','codex'] as const) if (source(kind).id === sourceId) return kind;
  return null;
}
export function listTranscriptSources(): SessionImportDatabase[] {
  return (['claude','codex'] as const).flatMap(kind => {
    const item = source(kind);
    return item.files.length ? [{id:item.id,name:kind === 'claude' ? 'Claude Code' : 'Codex CLI',
      folder:kind === 'claude' ? 'projects' : 'sessions',count:item.files.length}] : [];
  });
}
export function listTranscriptSessions(kind: TranscriptKind, sourceId: string, query = '', page = 0): SessionImportPage {
  if (!Number.isSafeInteger(page) || page < 0 || page > 10000 || query.length > 200)
    throw new Error('Invalid transcript page');
  const item = source(kind);
  if (item.id !== sourceId) throw new Error('Transcript source is no longer available');
  const filter = query.normalize('NFC').toLocaleLowerCase().trim();
  const rows: SessionImportRow[] = [];
  for (const file of item.files) {
    try {
      const transcript = decode(file, kind, true);
      const row: SessionImportRow = {id:transcript.sessionId,title:transcript.title,directory:transcript.directory,
        updated:transcript.updated,kind,parentId:null};
      if (!filter || `${row.title} ${row.directory} ${row.id} ${file}`.toLocaleLowerCase().includes(filter)) rows.push(row);
    } catch { /* Unknown, unreadable and oversized transcripts are skipped. */ }
  }
  rows.sort((a,b)=>b.updated-a.updated || a.id.localeCompare(b.id));
  return {total:rows.length,page,pageSize:SESSION_IMPORT_PAGE_SIZE,
    sessions:rows.slice(page*SESSION_IMPORT_PAGE_SIZE,(page+1)*SESSION_IMPORT_PAGE_SIZE)};
}
