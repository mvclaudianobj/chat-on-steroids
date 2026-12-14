/** The app's protected main-window authority for cross-chat session import. */
import { createHash } from 'node:crypto';
import { dialog, type BrowserWindow } from 'electron';
import { z } from 'zod';
import { requireMarkspanelAccess, registerMarkspanelProtectedIpc } from '../markspanel-ipc-guard.js';
import { isApiConversationId } from '../../shared/api-chat.js';
import { importActionSchema, type SessionImportAction, type SessionImportOutcome, type SessionImportTarget } from '../../shared/session-import.js';
import { readDurable, writeDurableNow } from '../durable.js';
import { getSession, indexedSessions } from '../session/store.js';
import { sendDesktopInput } from '../session/start-input.js';
import { chatEngine } from '../agent-engine/ledger.js';
import { engineForChat } from '../agent-engine/registry.js';
import { automationDriver } from '../api-chat/automation.js';
import { listSessionImportDatabases, listSessionImports, redactImportText } from './catalog.js';
import { readSessionImportPreview } from './brief.js';
import { exportSessionToOpenCode, exportTranscriptToOpenCode } from './export.js';
import { readImportedTranscript, transcriptDigest, transcriptSourceKind } from './transcripts.js';
import { dialogLabel, mainText } from '../main-texts.js';
import { logInfo } from '../logger.js';
import { approveSelectedImportFolder, clearSelectedImportFolders } from './selected-sources.js';
import { authorizeImportCandidateFromPicker, listImportCandidates } from './candidates.js';

const RECEIPTS = 'session-import-receipts';
const MAX_RECEIPTS = 2048;
interface Receipt { signature: string; state: 'reserved' | 'done'; at: number; result?: SessionImportOutcome }
type ReceiptList = Record<string, Receipt>;
let pending: Promise<void> = Promise.resolve();
let mainWindow: (() => BrowserWindow | null) | null = null;
/** Serialize claim, source recheck and dispatch so double-clicks get one admission. */
function exclusive<T>(task: () => Promise<T>): Promise<T> {
  const result = pending.then(task, task);
  pending = result.then(() => undefined, () => undefined);
  return result;
}
async function receipts(): Promise<ReceiptList> {
  const saved = await readDurable<ReceiptList>(RECEIPTS, { strict: true });
  if (!saved) return {};
  if (!z.record(z.string().uuid(), z.object({ signature: z.string().regex(/^[a-f0-9]{64}$/),
    state: z.enum(['reserved', 'done']), at: z.number().nonnegative(), result: z.unknown().optional() }).strict()).safeParse(saved).success)
    throw new Error('Session import receipt history is unreadable');
  return saved;
}
const signatureOf = (action: SessionImportAction): string => createHash('sha256').update(JSON.stringify(action)).digest('hex');
async function claimed(id: string, signature: string): Promise<SessionImportOutcome | null> {
  const ledger = await receipts();
  const previous = ledger[id];
  if (previous) {
    if (previous.signature !== signature) throw new Error('Import request ID belongs to another action');
    return previous.state === 'done' && previous.result ? previous.result : { status: 'uncertain' };
  }
  // Completed receipts older than a month are disposable. Unresolved reservations are not:
  // a crash after dispatch must never automatically replay a native CLI turn.
  const cutoff = Date.now() - 30 * 24 * 60 * 60_000;
  for (const [key, row] of Object.entries(ledger)) if (row.state === 'done' && row.at < cutoff) delete ledger[key];
  if (Object.keys(ledger).length >= MAX_RECEIPTS) throw new Error('Import receipt history needs maintenance');
  ledger[id] = { signature, state: 'reserved', at: Date.now() };
  await writeDurableNow(RECEIPTS, ledger);
  return null;
}
async function finished(id: string, signature: string, outcome: SessionImportOutcome): Promise<void> {
  const ledger = await receipts();
  if (ledger[id]?.signature !== signature) throw new Error('Session import receipt ownership changed');
  ledger[id] = { signature, state: 'done', at: Date.now(), result: outcome };
  await writeDurableNow(RECEIPTS, ledger);
}
async function targets(): Promise<SessionImportTarget[]> {
  const sessions = await indexedSessions();
  const result: SessionImportTarget[] = [];
  for (const row of sessions) {
    if (!row.conversationId || row.endedAt || row.archivedAt || row.origin?.kind === 'worker' || row.origin?.kind === 'helper') continue;
    const engine = isApiConversationId(row.conversationId) ? await chatEngine(row.id) : null;
    if (isApiConversationId(row.conversationId) && (!engine || engine === 'markscode')) continue;
    result.push({ id: row.id, conversationId: row.conversationId, title: redactImportText(row.title).slice(0, 160),
      engine: engine ?? 'chatgpt', projectId: row.projectId ?? null });
  }
  return result.sort((a, b) => a.title.localeCompare(b.title));
}

async function selectedTarget(id: string, expectedConversation: string): Promise<{
  id: string; conversationId: string; projectId: string | null; activeTurnId: string | null
}> {
  const session = await getSession(id);
  if (!session || session.endedAt || session.archivedAt || !session.conversationId || session.conversationId !== expectedConversation ||
      session.origin?.kind === 'worker' || session.origin?.kind === 'helper')
    throw new Error('Destination chat changed or is unavailable; select it again');
  return { id: session.id, conversationId: session.conversationId, projectId: session.projectId ?? null,
    activeTurnId: session.activeTurnId ?? null };
}

/** A briefing must send now to an idle chat and wait only when its exact destination turn is active. */
export function sessionImportDeliveryMode(activeTurnId: string | null | undefined): 'auto' | 'after-turn' {
  return activeTurnId ? 'after-turn' : 'auto';
}

async function send(input: Extract<SessionImportAction, {action:'send'}>, assertActionAllowed?: () => void): Promise<SessionImportOutcome> {
  const preview = readSessionImportPreview(input.sourceId, input.sessionId);
  if (preview.digest !== input.digest) throw new Error('Source session changed; review the new preview before importing');
  const target = await selectedTarget(input.targetSessionId, input.targetConversationId);
  const api = isApiConversationId(target.conversationId);
  let queuedByAutomation = false;
  if (api) {
    const engine = await engineForChat(target.id);
    const state = await engine.view(target.id);
    queuedByAutomation = await automationDriver().shouldQueue(target.id);
    if (!queuedByAutomation && (state.running || state.pending))
      throw new Error('The destination CLI chat is busy; import when it becomes idle');
  }
  const signature = signatureOf(input);
  assertActionAllowed?.();
  const previous = await claimed(input.requestId, signature);
  if (previous) return previous;
  requireMarkspanelAccess();
  const current = await selectedTarget(input.targetSessionId, input.targetConversationId);
  if (current.projectId !== target.projectId) throw new Error('Destination project changed before import');
  assertActionAllowed?.();
  let outcome: SessionImportOutcome;
  if (!api) {
    assertActionAllowed?.();
    const entry = await sendDesktopInput({ id: input.requestId, sessionId: current.id, projectId: current.projectId,
      text: preview.briefing, mode: sessionImportDeliveryMode(current.activeTurnId), dueAt: Date.now(), model: null, reasoningEffort: null });
    outcome = { status: 'queued', inputId: entry.id };
  } else if (queuedByAutomation) {
    assertActionAllowed?.();
    await automationDriver().queueUserMessage(current.id, preview.briefing, input.requestId);
    outcome = { status: 'queued', inputId: input.requestId };
  } else {
    const engine = await engineForChat(current.id);
    assertActionAllowed?.();
    const { turnId } = await engine.send(current.id, preview.briefing);
    outcome = { status: 'started', turnId };
  }
  await finished(input.requestId, signature, outcome);
  return outcome;
}

async function exportOpenCode(input: Extract<SessionImportAction, {action:'exportOpenCode'}>, assertActionAllowed?: () => void): Promise<SessionImportOutcome> {
  const preview = readSessionImportPreview(input.sourceId, input.sessionId);
  if (preview.digest !== input.digest) throw new Error('Source session changed; review the new preview before exporting');
  const transcriptKind = transcriptSourceKind(input.sourceId);
  // A truncated read must never silently create a complete-looking native session.
  if (transcriptKind && readImportedTranscript(transcriptKind, input.sourceId, input.sessionId).truncated)
    throw new Error('Transcript is truncated; native export is blocked until complete import is supported');
  assertActionAllowed?.();
  const signature = signatureOf(input);
  const previous = await claimed(input.requestId, signature);
  if (previous) return previous;
  requireMarkspanelAccess();
  const result = transcriptKind
    ? (() => {
      const transcript = readImportedTranscript(transcriptKind, input.sourceId, input.sessionId);
      if (transcript.truncated)
        throw new Error('Transcript is truncated; native export is blocked until complete import is supported');
      // Source can change after preview; the digest is rechecked immediately before export.
      if (transcriptDigest(transcript) !== input.digest)
        throw new Error('Transcript changed before export; review again');
      assertActionAllowed?.();
      return exportTranscriptToOpenCode({sourceId:transcript.sessionId,kind:transcriptKind,
        directory:transcript.sourceDirectory,title:transcript.title,updated:transcript.updated,messages:transcript.messages,
        truncated:transcript.truncated});
    })()
    : (assertActionAllowed?.(), exportSessionToOpenCode(input.sourceId, input.sessionId));
  const outcome: SessionImportOutcome = { status: result.status === 'exported' ? 'started' : 'already-imported', imported: result.inserted };
  await finished(input.requestId, signature, outcome);
  return outcome;
}

export async function runSessionImportAction(raw: unknown, assertActionAllowed?: () => void): Promise<unknown> {
  const input = importActionSchema.parse(raw);
  switch (input.action) {
    case 'selectFolder':
    case 'authorizeCandidate':
    case 'clearFolders': throw Error('Source selection requires the native Chat Marks window');
    case 'candidates': return listImportCandidates();
    case 'databases': return listSessionImportDatabases();
    case 'targets': return targets();
    case 'sessions': return listSessionImports(input.sourceId, input.query, input.page);
    case 'preview': return readSessionImportPreview(input.sourceId, input.sessionId);
    case 'send': return exclusive(() => send(input, assertActionAllowed));
    case 'exportOpenCode': return exclusive(() => exportOpenCode(input, assertActionAllowed));
  }
}

/** The loopback API can request an import but cannot counterfeit human confirmation. */
export async function runHumanApprovedSessionImport(raw: unknown, assertActionAllowed: () => void): Promise<SessionImportOutcome> {
  const input = importActionSchema.parse(raw);
  if (input.action !== 'send' && input.action !== 'exportOpenCode')
    throw new Error('This action requires an explicit human confirmation');
  requireMarkspanelAccess();
  const window = mainWindow?.();
  if (!window || window.isDestroyed()) throw new Error('The main window is unavailable for import confirmation');
  const preview = readSessionImportPreview(input.sourceId, input.sessionId);
  if (preview.digest !== input.digest) throw new Error('Source changed before confirmation; review it again');
  const destination = input.action === 'send'
    ? mainText('Destination: {0}').replace('{0}', input.targetSessionId)
    : mainText('Destination: OpenCode SQLite');
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning', title: mainText('Confirm session import'),
    message: input.action === 'send'
      ? mainText('Import this historic session into a Chat Marks chat?')
      : mainText('Export this historic session into OpenCode?'),
    detail: `${preview.title.slice(0, 120)}\n${destination}`,
    buttons: [mainText('Cancel'), mainText('Confirm')], defaultId: 0, cancelId: 0, noLink: true
  });
  requireMarkspanelAccess();
  if (response !== 1) throw new Error('The person did not confirm the import');
  assertActionAllowed();
  if (readSessionImportPreview(input.sourceId,input.sessionId).digest !== input.digest)
    throw new Error('Source changed during confirmation; review it again');
  assertActionAllowed();
  return await runSessionImportAction(input, assertActionAllowed) as SessionImportOutcome;
}

export function registerSessionImportIpc(getWindow: () => BrowserWindow | null): void {
  mainWindow = getWindow;
  registerMarkspanelProtectedIpc('marksSessionImport:request', async (event, raw: unknown) => {
    const window = getWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      return { ok: false, error: 'Unauthorized window' };
    try {
      const input = importActionSchema.parse(raw);
      if (input.action === 'clearFolders') {
        clearSelectedImportFolders();
        logInfo('session import: explicitly selected source folder grants revoked');
        return { ok: true, data: listSessionImportDatabases() };
      }
      if (input.action === 'authorizeCandidate') {
        const candidate = listImportCandidates().find(row => row.id === input.candidateId);
        if (!candidate) throw Error('Candidate source changed or is missing');
        const picked = await dialog.showOpenDialog(window, {
          ...dialogLabel('Select source folder'), defaultPath: candidate.path, properties: ['openDirectory']
        });
        if (picked.canceled || picked.filePaths.length !== 1) return { ok: true, data: null };
        if (getWindow() !== window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
          throw Error('The import window changed while authorizing a source');
        requireMarkspanelAccess();
        // The renderer provided only an opaque id. The chooser must confirm the same
        // candidate and its kind; no previously observed path is treated as permission.
        authorizeImportCandidateFromPicker(input.candidateId, picked.filePaths[0]!);
        logInfo(`session import: explicitly authorized ${candidate.kind} candidate using native chooser`);
        return { ok: true, data: listSessionImportDatabases() };
      }
      if (input.action === 'selectFolder') {
        const picked = await dialog.showOpenDialog(window, {
          ...dialogLabel('Select source folder'), properties: ['openDirectory']
        });
        if (picked.canceled || picked.filePaths.length !== 1) return { ok: true, data: null };
        if (window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
          throw Error('The import window changed while choosing a source');
        requireMarkspanelAccess();
        approveSelectedImportFolder(picked.filePaths[0]!, input.kind);
        logInfo(`session import: human selected ${input.kind} source directory for this app session`);
        return { ok: true, data: listSessionImportDatabases() };
      }
      return { ok: true, data: await runSessionImportAction(input) };
    }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message.slice(0, 220) : 'Session import unavailable' }; }
  });
}
