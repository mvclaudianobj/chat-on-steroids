/** Bounded read-only discovery of Claude Code and Codex CLI JSONL transcripts. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { redactPersonalText, redactSecretText } from '../redaction.js';
import { redactVaultText } from '../marks-vault-redaction.js';
import { SESSION_IMPORT_PAGE_SIZE, type SessionImportDatabase, type SessionImportPage, type SessionImportRow } from '../../shared/session-import.js';
import { authorizedImportRoot, selectedImportFolders } from './selected-sources.js';

export type TranscriptKind = 'claude' | 'codex';
export interface TranscriptMessage { role: 'user' | 'assistant'; text: string; time: number; model?: string }
export interface Transcript { kind: TranscriptKind; sourceId: string; sessionId: string; title: string; directory: string;
  sourceDirectory: string; updated: number; messages: TranscriptMessage[]; fileDigest: string; truncated: boolean }
const MAX_FILES = 512, MAX_DIRS = 3000, MAX_DEPTH = 12, MAX_BYTES = 12 * 1024 * 1024;
let beforeTranscriptOpenForTests: (() => void) | null = null;
export function setBeforeTranscriptOpenForTests(hook: (() => void) | null): void { beforeTranscriptOpenForTests = hook; }
const MAX_MESSAGES = 400, MAX_LINE = 64 * 1024, MAX_TEXT = 4000;
const redactImportText = (value: string): string => redactPersonalText(redactVaultText(redactSecretText(value)));
let rootsOverride: Partial<Record<TranscriptKind, string>> | null = null;
export function configureTranscriptRootsForTests(roots: Partial<Record<TranscriptKind, string>> | null): void {
  rootsOverride = roots;
}
const opaque = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
function rootOf(kind: TranscriptKind): string {
  return rootsOverride?.[kind] ?? '';
}
function rootsOf(kind: TranscriptKind): string[] {
  // Test or default paths alone do not grant consent to read their contents.
  return selectedImportFolders(kind);
}
/** Every component is descended relative to an already opened directory FD.
 * A swapped intermediate symlink never becomes a path the kernel may follow. */
function withPinnedTranscript<T>(root: string, kind: TranscriptKind, file: string | null,
  action: (fd: number) => T): T {
  if (process.platform !== 'linux' || constants.O_DIRECTORY === undefined || constants.O_NOFOLLOW === undefined ||
      !authorizedImportRoot(root, kind)) throw new Error('Transcript source is no longer available');
  const relative = file === null ? '' : path.relative(root, file);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error('Transcript escaped its approved folder');
  const components = relative ? relative.split(path.sep) : [];
  if (components.length > MAX_DEPTH + 2 || components.some(part => !part || part === '.' || part === '..'))
    throw new Error('Transcript depth is not allowed');
  const opened: number[] = [];
  try {
    const base = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    opened.push(base);
    if (realpathSync(`/proc/self/fd/${base}`) !== path.resolve(root) || !authorizedImportRoot(root, kind))
      throw new Error('Transcript source root changed');
    let current = base;
    for (let i = 0; i < components.length; i++) {
      const last = i === components.length - 1;
      const next = openSync(`/proc/self/fd/${current}/${components[i]}`,
        constants.O_RDONLY | constants.O_NOFOLLOW | (!last || file === null || !file.endsWith('.jsonl') ? constants.O_DIRECTORY : 0));
      opened.push(next);
      const stat = fstatSync(next);
      if (last && file?.endsWith('.jsonl')) {
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_BYTES) throw new Error('Transcript is no longer an eligible regular source');
      } else if (!stat.isDirectory()) throw new Error('Transcript directory was replaced');
      current = next;
    }
    if (!authorizedImportRoot(root, kind)) throw new Error('Transcript source root changed');
    return action(current);
  } finally { for (const fd of opened.reverse()) closeSync(fd); }
}
function collect(root: string, kind: TranscriptKind): string[] {
  if (!authorizedImportRoot(root, kind)) return [];
  const files: string[] = [], queue: Array<{folder:string; depth:number}> = [{folder:root,depth:0}];
  let dirs = 0;
  while (queue.length && files.length < MAX_FILES && dirs++ < MAX_DIRS) {
    const { folder, depth } = queue.shift()!;
    let entries;
    try { entries = withPinnedTranscript(root, kind, folder, fd => readdirSync(`/proc/self/fd/${fd}`, {withFileTypes:true})); }
    catch { continue; }
    for (const entry of entries.slice(0, 1500)) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory() && depth < MAX_DEPTH && queue.length < MAX_DIRS) queue.push({folder:full,depth:depth+1});
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try { withPinnedTranscript(root, kind, full, () => undefined); files.push(full); } catch { /* reject symlink or swapped folder */ }
      }
      if (files.length >= MAX_FILES) break;
    }
  }
  return files;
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
function decode(file: string, kind: TranscriptKind, listing = false, root = rootOf(kind)): Transcript {
  beforeTranscriptOpenForTests?.();
  let bytes: Buffer;
  let stat = lstatSync(root);
  bytes = withPinnedTranscript(root, kind, file, fd => {
    stat = fstatSync(fd);
    if (listing) {
      const buffer = Buffer.allocUnsafe(Math.min(stat.size, 256 * 1024));
      return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
    }
    return readFileSync(fd);
  });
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
  return {kind,sourceId:opaque(`transcript:${kind}:${root}`),sessionId:opaque(file),title,
    sourceDirectory:directory || path.dirname(file),
    directory:redactImportText(directory || path.dirname(file)),updated:stat.mtimeMs,
    messages,fileDigest,truncated};
}
function selectedFile(kind: TranscriptKind, sourceId: string, sessionId: string): { file: string; root: string } {
  const item = rootsOf(kind).map(root => ({ id: opaque(`transcript:${kind}:${root}`), root, files: collect(root, kind) }))
    .find(candidate => candidate.id === sourceId);
  if (!item) throw new Error('Transcript source is no longer available');
  const file = item.files.find(candidate => opaque(candidate) === sessionId);
  if (!file) throw new Error('Selected transcript no longer exists');
  return { file, root: item.root };
}
export function readImportedTranscript(kind: TranscriptKind, sourceId: string, sessionId: string): Transcript {
  const selected = selectedFile(kind, sourceId, sessionId);
  return decode(selected.file, kind, false, selected.root);
}
export function transcriptDigest(item: Transcript): string {
  return createHash('sha256').update(JSON.stringify([item.sourceId,item.sessionId,
    item.fileDigest,item.updated,item.sourceDirectory])).digest('hex');
}
export function transcriptSourceKind(sourceId: string): TranscriptKind | null {
  for (const kind of ['claude','codex'] as const)
    if (rootsOf(kind).some(root => opaque(`transcript:${kind}:${root}`) === sourceId)) return kind;
  return null;
}
export function listTranscriptSources(): SessionImportDatabase[] {
  return (['claude','codex'] as const).flatMap(kind => rootsOf(kind).flatMap(root => {
    const files = collect(root, kind);
    return files.length ? [{ id: opaque(`transcript:${kind}:${root}`), name:kind === 'claude' ? 'Claude Code' : 'Codex CLI',
      folder:kind === 'claude' ? 'projects' : 'sessions', count:files.length }] : [];
  }));
}
export function listTranscriptSessions(kind: TranscriptKind, sourceId: string, query = '', page = 0): SessionImportPage {
  if (!Number.isSafeInteger(page) || page < 0 || page > 10000 || query.length > 200)
    throw new Error('Invalid transcript page');
  const root = rootsOf(kind).find(candidate => opaque(`transcript:${kind}:${candidate}`) === sourceId);
  if (!root) throw new Error('Transcript source is no longer available');
  const item = { root, files: collect(root, kind) };
  const filter = query.normalize('NFC').toLocaleLowerCase().trim();
  const rows: SessionImportRow[] = [];
  for (const file of item.files) {
    try {
      const transcript = decode(file, kind, true, root);
      const row: SessionImportRow = {id:transcript.sessionId,title:transcript.title,directory:transcript.directory,
        updated:transcript.updated,kind,parentId:null};
      if (!filter || `${row.title} ${row.directory} ${row.id} ${file}`.toLocaleLowerCase().includes(filter)) rows.push(row);
    } catch { /* Unknown, unreadable and oversized transcripts are skipped. */ }
  }
  rows.sort((a,b)=>b.updated-a.updated || a.id.localeCompare(b.id));
  return {total:rows.length,page,pageSize:SESSION_IMPORT_PAGE_SIZE,
    sessions:rows.slice(page*SESSION_IMPORT_PAGE_SIZE,(page+1)*SESSION_IMPORT_PAGE_SIZE)};
}
