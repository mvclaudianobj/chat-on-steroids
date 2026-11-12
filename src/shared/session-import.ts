/** Explicit, bounded import of an OpenCode/MarksCode session into an existing Chat Marks chat. */
import { z } from 'zod';

export const importedSourceId = z.string().regex(/^[a-f0-9]{24}$/);
export const importedSessionId = z.string().min(1).max(200).regex(/^[A-Za-z0-9_:.@-]+$/);
export const importRequestId = z.string().uuid();
export const SESSION_IMPORT_PAGE_SIZE = 30;
export const SESSION_IMPORT_BRIEF_LIMIT = 14_000;
export { SESSION_IMPORT_ACTIONS } from "./session-import-actions.js";

export interface SessionImportDatabase { id: string; name: string; folder: string; count: number; size?: number; path?: string; error?: string }
/** Metadata only. A candidate never grants the ability to enumerate or read sessions. */
export interface SessionImportCandidate { id: string; path: string; kind: 'database' | 'codex' | 'claude'; size: number; authorized: boolean;
  databasePath?: string; databaseSize?: number }
export interface SessionImportRow {
  id: string; title: string; directory: string; updated: number; kind: 'v1' | 'v2' | 'claude' | 'codex'; parentId: string | null;
}
export interface SessionImportPage { total: number; page: number; pageSize: number; sessions: SessionImportRow[] }
export interface SessionImportPreview {
  sourceId: string; sessionId: string; title: string; digest: string; briefing: string; chars: number; truncated: boolean;
}
export interface SessionImportTarget { id: string; conversationId: string; title: string; engine: string; projectId: string | null }
export interface SessionImportOutcome {
  status: 'queued' | 'started' | 'already-imported' | 'uncertain';
  inputId?: string; turnId?: string; imported?: Readonly<Record<string, number>>;
}

export const importActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('selectFolder'), kind: z.enum(['database', 'codex', 'claude']) }).strict(),
  z.object({ action: z.literal('authorizeCandidate'), candidateId: importedSourceId }).strict(),
  z.object({ action: z.literal('candidates') }).strict(),
  z.object({ action: z.literal('clearFolders') }).strict(),
  z.object({ action: z.literal('databases') }).strict(),
  z.object({ action: z.literal('targets') }).strict(),
  z.object({ action: z.literal('sessions'), sourceId: importedSourceId, page: z.number().int().min(0).max(10000).default(0),
    query: z.string().max(200).default('') }).strict(),
  z.object({ action: z.literal('preview'), sourceId: importedSourceId, sessionId: importedSessionId }).strict(),
  z.object({ action: z.literal('send'), sourceId: importedSourceId, sessionId: importedSessionId,
    digest: z.string().regex(/^[a-f0-9]{64}$/), targetSessionId: z.string().uuid(),
    targetConversationId: z.string().min(8).max(250), requestId: importRequestId, confirmed: z.literal(true) }).strict(),
  z.object({ action: z.literal('exportOpenCode'), sourceId: importedSourceId,
    sessionId: importedSessionId, digest: z.string().regex(/^[a-f0-9]{64}$/),
    requestId: importRequestId, confirmed: z.literal(true) }).strict()
]);
export type SessionImportAction = z.infer<typeof importActionSchema>;
