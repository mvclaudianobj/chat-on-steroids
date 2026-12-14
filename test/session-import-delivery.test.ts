import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  activeTurnId: null as string | null,
  receipts: null as Record<string, unknown> | null,
  send: vi.fn(async (input: Record<string, unknown>) => ({ id: input.id }))
}));

vi.mock('electron', () => ({ dialog: {} }));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({
  requireMarkspanelAccess: vi.fn(), registerMarkspanelProtectedIpc: vi.fn()
}));
vi.mock('../src/main/durable.js', () => ({
  readDurable: vi.fn(async () => state.receipts),
  writeDurableNow: vi.fn(async (_key: string, value: Record<string, unknown>) => { state.receipts = value; })
}));
vi.mock('../src/main/session/store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/session/store.js')>(),
  getSession: vi.fn(async (id: string) => ({ id, conversationId: '12345678-1234-4234-8234-123456789abc',
    projectId: null, activeTurnId: state.activeTurnId, endedAt: null, archivedAt: null })),
  indexedSessions: vi.fn(async () => [])
}));
vi.mock('../src/main/session/start-input.js', () => ({ sendDesktopInput: state.send }));
vi.mock('../src/main/session-import/catalog.js', () => ({
  listSessionImportDatabases: vi.fn(), listSessionImports: vi.fn(), redactImportText: (text: string) => text
}));
vi.mock('../src/main/session-import/brief.js', () => ({
  readSessionImportPreview: vi.fn(() => ({ digest: 'a'.repeat(64), briefing: 'Imported historic briefing' }))
}));
vi.mock('../src/main/session-import/export.js', () => ({ exportSessionToOpenCode: vi.fn(), exportTranscriptToOpenCode: vi.fn() }));
vi.mock('../src/main/session-import/transcripts.js', () => ({
  readImportedTranscript: vi.fn(), transcriptDigest: vi.fn(), transcriptSourceKind: vi.fn(() => null)
}));
vi.mock('../src/main/main-texts.js', () => ({ dialogLabel: vi.fn(), mainText: (text: string) => text }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn() }));
vi.mock('../src/main/session-import/selected-sources.js', () => ({ approveSelectedImportFolder: vi.fn(), clearSelectedImportFolders: vi.fn() }));
vi.mock('../src/main/session-import/candidates.js', () => ({ authorizeImportCandidateFromPicker: vi.fn(), listImportCandidates: vi.fn() }));

import { runSessionImportAction } from '../src/main/session-import/ipc.js';

const request = () => ({ action: 'send' as const, sourceId: 'a'.repeat(24), sessionId: 'historic-session',
  digest: 'a'.repeat(64), targetSessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  targetConversationId: '12345678-1234-4234-8234-123456789abc', requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', confirmed: true as const });

describe('session import delivery', () => {
  beforeEach(() => { state.activeTurnId = null; state.receipts = null; state.send.mockClear(); });

  it('sends the briefing to an idle ChatGPT destination immediately', async () => {
    await runSessionImportAction(request());
    expect(state.send).toHaveBeenCalledWith(expect.objectContaining({
      text: 'Imported historic briefing', mode: 'auto', sessionId: request().targetSessionId
    }));
  });

  it('waits for the exact active destination turn before sending', async () => {
    state.activeTurnId = 'active-turn-1';
    await runSessionImportAction(request());
    expect(state.send).toHaveBeenCalledWith(expect.objectContaining({
      text: 'Imported historic briefing', mode: 'after-turn', sessionId: request().targetSessionId
    }));
  });
});
