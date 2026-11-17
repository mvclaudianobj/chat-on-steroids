import { createHash } from 'node:crypto';
import { readDurable, writeDurableSoon } from './durable.js';

/**
 * Fingerprints of the exact texts the app hands a browser to type (an input, a fresh chat's
 * opening, a Compact & Resume brief). ChatGPT syncs a Project-home draft through the account, so
 * a draft typed by one browser (Chrome) can reappear in another (the built-in browser), whose page
 * storage never saw it. The main process owns this record and sends it with every command, so any
 * browser can prove the draft is the app's own. Only hashes, lengths and bounded route identities
 * are kept: never the text. The page applies the same rules as for its own stored fingerprints.
 */
export interface AppDraftFingerprint {
  scope: string;
  /** SHA-256 of the exact normalized text (extension `resumeText`). */
  hash: string;
  length: number;
  /** SHA-256 of the same text with only line breaks folded (extension `lineFoldDraft`). */
  lhash: string;
  llen: number;
  at: number;
  /** Native ChatGPT Project (g-p-…) the text was typed into, when known. */
  project?: string;
  /** Exact existing ChatGPT conversation where this app reported typing, if known. */
  conversation?: string;
}

const STORE = 'app-draft-fingerprints';
const MAX_ROWS = 256;
/** Rows a command carries: the newest ones, enough for the drafts a Project can still hold. */
const MAX_SENT = 128;
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_TEXT = 120_000;
const SCOPE = /^(?:session|ticket):[A-Za-z0-9_-]{8,128}$/;
const PROJECT = /^g-p-[0-9a-f]{32}$/;
const CONVERSATION = /^[A-Za-z0-9_-]{8,128}$/;
const HASH = /^[a-f0-9]{64}$/;

let rows: AppDraftFingerprint[] = [];
let loading: Promise<void> | null = null;

/** Mirrors extension/chatgpt-dom.js `resumeText`; both sides must hash the same characters. */
export function normalizeDraftText(value: string): string {
  return String(value)
    .replace(/\\(?=\r?\n)/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/(\[\[CLF-RESUME:[A-Za-z0-9_-]{8,64}\]\])\n(?=(?:REGRA FIXA DO CEO:|Continuing a Chat Marks session|Continuing a Chat On Steroids session))/i, '$1\n\n');
}

/** Mirrors extension/chatgpt-dom.js `lineFoldDraft`. */
export function lineFoldDraftText(value: string): string {
  return String(value).replace(/\\(?=\r?\n)/g, '').replace(/[ \t]*(?:\r\n?|\n)[ \t]*/g, '');
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

function valid(row: unknown, now = Date.now()): row is AppDraftFingerprint {
  if (!row || typeof row !== 'object') return false;
  const r = row as Record<string, unknown>;
  return typeof r.scope === 'string' && SCOPE.test(r.scope) &&
    typeof r.hash === 'string' && HASH.test(r.hash) && typeof r.lhash === 'string' && HASH.test(r.lhash) &&
    Number.isInteger(r.length) && (r.length as number) > 0 && (r.length as number) <= MAX_TEXT &&
    Number.isInteger(r.llen) && (r.llen as number) > 0 && (r.llen as number) <= MAX_TEXT &&
    typeof r.at === 'number' && Number.isFinite(r.at) && r.at <= now && r.at > now - MAX_AGE_MS &&
    (r.project === undefined || (typeof r.project === 'string' && PROJECT.test(r.project))) &&
    (r.conversation === undefined || (typeof r.conversation === 'string' && CONVERSATION.test(r.conversation)));
}

function key(row: AppDraftFingerprint): string {
  return `${row.scope}|${row.hash}|${row.length}|${row.project ?? ''}|${row.conversation ?? ''}`;
}

function merge(incoming: AppDraftFingerprint[]): void {
  const now = Date.now();
  const byKey = new Map<string, AppDraftFingerprint>();
  for (const row of [...rows, ...incoming]) {
    if (!valid(row, now)) continue;
    const previous = byKey.get(key(row));
    if (!previous || previous.at < row.at) byKey.set(key(row), row);
  }
  rows = [...byKey.values()].sort((a, b) => a.at - b.at).slice(-MAX_ROWS);
}

/** Reads the durable record once; rows recorded before it finishes are kept. */
export function loadAppDraftFingerprints(): Promise<void> {
  loading ??= (async () => {
    const stored = await readDurable<unknown>(STORE).catch(() => null);
    merge(Array.isArray(stored) ? stored as AppDraftFingerprint[] : []);
  })();
  return loading;
}

function fingerprint(scope: string, text: string, project: string | null | undefined, at: number, conversation?: string | null): AppDraftFingerprint | null {
  const exact = normalizeDraftText(text);
  const folded = lineFoldDraftText(exact);
  if (!exact || exact.length > MAX_TEXT || !folded) return null;
  return { scope, hash: sha256(exact), length: exact.length, lhash: sha256(folded), llen: folded.length, at,
    ...(project && PROJECT.test(project) ? { project } : {}),
    ...(conversation && CONVERSATION.test(conversation) ? { conversation } : {}) };
}

/**
 * Records the exact text a browser reported it typed. `mention` is the connector name the page
 * proved it inserted after that text (the app inserts " <name>"); ChatGPT can restore that chip
 * as plain text, so only that exact, reported variant is recorded. Nothing is anticipated.
 */
export function recordAppDraft(scope: string, text: string, project?: string | null, mention?: string | null, conversation?: string | null): void {
  if (!SCOPE.test(scope) || typeof text !== 'string' || !text) return;
  const at = Date.now();
  const variants = [text];
  if (typeof mention === 'string' && mention.trim() && mention.length <= 80) variants.push(text + ' ' + mention);
  const made = variants.map(variant => fingerprint(scope, variant, project, at, conversation)).filter((row): row is AppDraftFingerprint => !!row);
  if (!made.length) return;
  merge(made);
  writeDurableSoon(STORE, rows);
}

/** The newest fingerprints a command carries to the browser. */
export function appDraftFingerprints(): AppDraftFingerprint[] {
  const now = Date.now();
  return rows.filter(row => valid(row, now)).slice(-MAX_SENT);
}

/**
 * Texts the app handed a browser to type, kept in memory until that browser reports where it typed
 * them (and which mention it inserted). Only a reported typing becomes a fingerprint.
 */
interface Handout { scope: string; text: string; project: string | null; conversation: string | null; at: number }
const HANDOUT_TTL_MS = 30 * 60_000;
const handouts = new Map<string, Handout>();

export function rememberHandout(id: string, scope: string, text: string, project?: string | null, conversation?: string | null): void {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id) || !SCOPE.test(scope) || typeof text !== 'string' || !text) return;
  handouts.delete(id);
  handouts.set(id, { scope, text, project: project && PROJECT.test(project) ? project : null,
    conversation: conversation && CONVERSATION.test(conversation) ? conversation : null, at: Date.now() });
  while (handouts.size > 256) handouts.delete(handouts.keys().next().value!);
}

/**
 * A browser reports it typed handout `id` on Project `project` (null off a Project page), adding
 * connector `mention` after it. The mention must be one of `appLabels` (this app's own names).
 * Returns whether a fingerprint was recorded.
 */
export function noteHandoutTyped(id: string, project: string | null, mention: string | null, appLabels: readonly string[], conversation?: string | null): boolean {
  const handout = handouts.get(id);
  if (!handout || Date.now() - handout.at > HANDOUT_TTL_MS) return false;
  if (project !== null && !PROJECT.test(project)) return false;
  // A Project known at handout must be the one the page observed.
  if (handout.project && project !== handout.project) return false;
  if (handout.conversation && conversation !== handout.conversation) return false;
  // A page cannot assign an otherwise unknown conversation to a route-less handout.
  if (conversation && !handout.conversation) return false;
  if (mention !== null && !appLabels.includes(mention)) return false;
  recordAppDraft(handout.scope, handout.text, project, mention, handout.conversation);
  return true;
}

export function resetAppDraftFingerprintsForTests(): void {
  rows = [];
  loading = null;
  handouts.clear();
}
