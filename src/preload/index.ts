import type { MarksModuleAction, MarksModuleState } from '../shared/modules.js';
import type { ChatGroup, ChatGroupsState } from '../shared/chat-groups.js';
import type { DesktopAskPending } from '../shared/desktop-ask.js';
import type { WorkspaceTerminalEvent, WorkspaceTerminalInfo } from '../shared/workspace-terminal.js';
import type { ApprovalCardView } from '../shared/approval-wait.js';
import type { ApprovalBlanketGrant, ApprovalBlanketScope } from '../main/approval-blanket.js';
import type { DictationEvent } from '../shared/dictation.js';
import type { ChatModelCatalog } from '../shared/chat-models.js';
import type { GoalModel } from '../shared/goal-reasoning.js';
import type { TaskProgress } from '../shared/task-progress.js';
import type { BrowserPreferences } from '../shared/browser-preferences.js';
import type { SessionControlsView } from '../main/bridge.js';
import type { UnfinishedResumeRow } from '../shared/unfinished-resume.js';
import type { InputAttachment } from '../shared/input.js';
import type { UsageOverview } from '../shared/usage.js';
import type { ProviderUsage } from '../shared/provider-usage.js';
import type { InputArgs, InputEntry } from '../main/session/input.js';
import type { ChatgptProjectChoice, LocalProject, ProjectColor, RelatedFolderView } from '../shared/projects.js';
import type { ProjectDirectoryListing, ProjectFileMutationResult, ProjectFilePreview, ProjectFileSaveResult, ProjectFilesChanged } from '../shared/project-files.js';
import type { CheckpointRestoreResult, ProjectGitChanged, ProjectGitDiff, ProjectGitSnapshot } from '../shared/project-git.js';
import type { PetLibraryState, PetOverlayControlState, PetRuntimeAsset } from '../shared/pets.js';
import type { SkillSummary, ManagedSkill, GitHubSkillUpdateCheck, SkillLibrary, SkillsDraftScope } from '../shared/skills.js';
import type { MarksAgencyCatalog } from '../shared/marks-agency-agents.js';
import type { RunningToolActivity, SessionChange, SessionSearchReply, SessionSearchLocation, SessionBookmark, ToolEditReview } from '../shared/session.js';
import type { TurnTrace } from '../shared/turn-trace.js';
import type { AgentOutputEvent, RunningExecProcess } from '../shared/background-exec.js';
import type { PluginSnapshot, PluginInstallRequest, PluginConfigPatch } from '../shared/plugins.js';
/**
 * The entire renderer-facing API.
 *
 * Each function maps to exactly one named IPC channel. No channel name is ever taken
 * from the caller, so the renderer cannot reach a handler that is not listed here, and
 * ipcRenderer itself is never exposed.
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { TurnFileChange } from '../main/session/turn-changes.js';
import type { AppState, Capabilities, CommitFlow, CompanionDiagnostics, Config, Diagnosis, LogEntry, SettingsBackupChoice } from '../shared/types.js';
import type { SoundCue } from '../shared/sound-cues.js';
import type { CommitState } from '../shared/project-git.js';
import type { ScheduledRun } from '../main/scheduled-runs.js';
import type { ScheduledRunListItem, ScheduleRepeat } from '../shared/schedule.js';
import { BRAIN_IMPORT_ACTIONS } from '../shared/brain-import-actions.js';
import { SESSION_IMPORT_ACTIONS } from '../shared/session-import-actions.js';
import type { BrainImportProgress } from '../shared/brain-import.js';
import type {
  Handoff,
  ImageStorageClearMode,
  ImageStorageClearResult,
  ImageStorageInfo,
  SessionEvent,
  SessionSummary,
  ClearAgentResult,
  WorkerWorktreeCleanupOffer,
  WorkerWorktreeCleanupResult,
  SwarmState,
  TokenPressure
} from '../shared/session.js';

type Reply<T> = { ok: true; data: T } | { ok: false; error: string };

const call = <T>(channel: string, payload?: unknown): Promise<Reply<T>> =>
  ipcRenderer.invoke(channel, payload) as Promise<Reply<T>>;

// Private preload path: only a real user click on the exact, visible app button
// can request native confirmation. No AppApi method exposes this operation.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#apiChatSuspiciousConfirm') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled ||
      button.closest('[hidden]') || !button.matches('button')) return;
  const sessionId = button.dataset.sessionId, approvalId = button.dataset.approvalId;
  if (!sessionId || !approvalId) return;
  button.disabled = true;
  void ipcRenderer.invoke('marksApiChat:confirmSuspiciousClick', { sessionId, approvalId })
    .catch(() => undefined)
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// Only the isolated preload's real-click witness can invoke this protected
// main channel. It is intentionally absent from AppApi and company mutation
// schemas: synthetic events, agents, plugins and MCP cannot transfer a seat.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#companyRescueSeatTransfers button[data-rescue-seat-action]') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled ||
      button.closest('[hidden]') || !button.matches('button')) return;
  const token = button.dataset.rescueToken;
  const inputId = button.dataset.rescueInput;
  const action = button.dataset.rescueSeatAction;
  if (!token || !inputId || !['transfer', 'undo', 'restore'].includes(action ?? '')) return;
  button.disabled = true;
  void ipcRenderer.invoke('marksCompany:rescueSeatTrustedClick', { token, inputId, action })
    .catch(() => undefined)
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

// Human click is captured in the isolated preload, not a renderer-provided boolean.
// The main process presents the native consent dialog and revalidates the exact card.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button=event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('.approval-card button[data-ceo-held-confirm]'):null;
  if(!button||!button.isConnected||button.disabled||button.hidden||button.closest('[hidden]'))return;
  const sessionId=button.dataset.sessionId,conversationId=button.dataset.conversationId,cardId=button.dataset.cardId;
  // An unseated provider chat has no local session yet. Its explicit
  // conversation/card pair still gets the same native CEO confirmation.
  if(!cardId||!((sessionId&&!conversationId)||(!sessionId&&conversationId)))return;
  button.disabled=true;
  void ipcRenderer.invoke('sessions:confirmHeldCard',sessionId?{id:sessionId,cardId}:{conversationId,cardId})
    .then((reply:{ok?:boolean;data?:{filed?:boolean}})=>{
      button.dispatchEvent(new CustomEvent('ceo-held-result',{detail:{cardId,ok:reply?.ok===true&&reply?.data?.filed===true}}));
    })
    .catch(()=>button.dispatchEvent(new CustomEvent('ceo-held-result',{detail:{cardId,ok:false}})))
    .finally(()=>{if(button.isConnected)button.disabled=false;});
},true);

// Fourth independent trusted-click witness. Never reuse an approval or seat
// transfer listener; AppApi deliberately cannot invoke this irreversible action.
if (typeof document !== 'undefined') document.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('#resolveUncertainResume') : null;
  if (!button || !button.isConnected || button.hidden || button.disabled ||
      button.closest('[hidden]') || !button.matches('button')) return;
  const sessionId = button.dataset.sessionId, token = button.dataset.token;
  if (!sessionId || !token) return;
  button.disabled = true;
  void ipcRenderer.invoke('sessions:resolveUncertainTrustedClick', { id: sessionId, token })
    .then((reply: { ok?: boolean; data?: { resolved?: boolean } }) => {
      button.dispatchEvent(new CustomEvent('uncertain-resume-resolution', {
        detail: { ok: reply?.ok === true && reply.data?.resolved === true }
      }));
    })
    .catch(() => button.dispatchEvent(new CustomEvent('uncertain-resume-resolution', {
      detail: { ok: false }
    })))
    .finally(() => { if (button.isConnected) button.disabled = false; });
}, true);

export interface SettingsPatch {
  capabilities: Capabilities;
  readOnly: boolean;
  commandAllowlist: Config['commandAllowlist'];
  tunnel: Config['tunnel'];
  ui: Config['ui'];
  sessions: Config['sessions'];
  compaction: Config['compaction'];
  multiAgent: Config['multiAgent'];
  goal: Config['goal'];
  mcp: Config['mcp'];
  /** Optional so callers that save other sections never have to carry it. */
  controlApi?: Config['controlApi'];
  /** Optional for the same reason. */
  projects?: Config['projects'];
  /** This computer's connector name suffix; omitted by callers that do not edit it. */
  connectorSuffix?: string;
}

/** One page of the model catalogue, as the model picker asks for it. */
export interface GoalModelPage {
  models: GoalModel[];
  total: number;
  selectedModel?: GoalModel;
}

export interface SessionList {
  sessions: SessionSummary[];
  activeId: string | null;
  /** ChatGPT conversation ids the user has blocked from using local tools. */
  blocked: string[];
  /** ChatGPT conversation ids whose page shows ChatGPT's tool approval card, waiting for the user. */
  approval: string[];
  /** Exact CEO/held cards to display in one compact notice; all approvals still get a sidebar badge. */
  approvalNotice?: import('../shared/approval-wait.js').ApprovalNoticeChat[];
  /**
   * ChatGPT conversation ids whose recovery stopped after its last pickup reload while the input,
   * Continue or Goal/Loop step it was collecting is still owed: the user has to act. The same chats
   * whose `SessionControlsView.recovery` holds a `pickup-stopped` countdown.
   */
  recoveryStopped: string[];
  /** ChatGPT conversation ids explicitly trusted for strict allowlisting. */
  trusted?: string[];
  pressure: Array<TokenPressure & { id: string }>;
  /** Total retained sessions, not merely the current IPC page. */
  total: number;
  nextCursor: SessionListCursor | null;
  /** Number of Goal/Loop/Schedule chats currently active or paused. */
  automationCount?: number;
}

export interface SessionListCursor {
  updatedAt: number;
  id: string;
}

export interface SessionDetail {
  summary: SessionSummary | null;
  events: SessionEvent[];
  total: number;
  /** First sequence not represented by this response; pass back as `from` for live deltas. */
  nextFrom: number;
}

const api = {
  companyObserve: () => call<import('../main/company-observability.js').CompanyObservabilityView>('marksCompany:request', {action:'observe'}),
  company: (request: import('../main/company-ipc.js').CompanyIpcRequest) => call<import('../shared/company.js').CompanySnapshot>('marksCompany:request', request),
  companyResumeSeatOffers: () => call<import('../main/resume-newchat-fallback.js').ResumeSeatTransferOffer[]>('marksCompany:request', { action: 'resumeSeatOffers' }),
  companyResumeSeatContext: (sessionId: string) => call<Awaited<ReturnType<typeof import('../main/resume-newchat-fallback.js').untransferredResumeSeatContext>>>('marksCompany:request', { action: 'resumeSeatContext', sessionId }),
  companyChatLinkView: (sessionId: string) => call<import('../main/company-chat-link-menu.js').CompanyChatLinkView>('marksCompany:chatLinkMenu', { action: 'view', sessionId }),
  companyChatLinkSet: (sessionId: string, principal: string, mode: 'link' | 'unlink') =>
    call<import('../main/company-chat-link-menu.js').CompanyChatLinkView>('marksCompany:chatLinkMenu', { action: mode, sessionId, principal }),
  companyBlanketStatus: () => call<{
    targets: import('../main/approval-blanket.js').CompanyBlanketTarget[];
    grants: import('../main/approval-blanket.js').ApprovalBlanketGrant[];
    waitingWithGrant: number;
    reasons: Partial<Record<import('../main/approval-blanket.js').ApprovalBlanketReason, number>>
  }>('marksCompany:request', { action: 'approvalBlanketCompanyList' }),
  companyApprovalCardsCopy: () => call<string>('marksCompany:request', { action: 'approvalCardsCopy' }),
  companyApprovalNoticeStatus: () => call<{ quietUntil: number; distinctDuringCooldown: number }>(
    'marksCompany:request', { action: 'approvalNoticeStatus' }),
  companyApprovalDecisionSummary: () => call<import('../main/approval-card-diagnostics.js').ApprovalDecisionSummary>(
    'marksCompany:request', { action: 'approvalDecisionSummary' }),
  companyApprovalNoticeUnsilence: () => call<{ quietUntil: number; distinctDuringCooldown: number }>(
    'marksCompany:request', { action: 'approvalNoticeUnsilence' }),
  companyBlanketGrant: () => call<{ grants: import('../main/approval-blanket.js').ApprovalBlanketGrant[]; confirmedSeats: number }>(
    'marksCompany:request', { action: 'approvalBlanketCompanyGrant' }),
  companyProjectBlanketGrant: () => call<{ grant: import('../main/approval-blanket.js').ApprovalBlanketGrant; projectName: string; currentChats: number }>(
    'marksCompany:request', { action: 'approvalBlanketProjectGrant' }),
  companyBlanketRevoke: (id: string) => call<boolean>('marksCompany:request',
    { action: 'approvalBlanketCompanyRevoke', payload: { id } }),
  onCompanyChanged: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('marksCompany:changed', wrapped);
    return () => ipcRenderer.removeListener('marksCompany:changed', wrapped);
  },
  companyLocalGrants: (subject?: import('../main/company-local-grants.js').CompanyLocalSubject) =>
    call<import('../main/company-local-grants.js').CompanyLocalGrantsView>('marksCompany:request',
      { action: 'localGrants', ...(subject ? { payload: { subject } } : {}) }),
  revokeCompanyLocalGrant: (id: string) => call<boolean>('marksCompany:request', { action: 'localGrantRevoke', payload: { id } }),
  requestCompanyLocalGrant: (payload: Extract<import('../main/company-ipc.js').CompanyIpcRequest, { action: 'localGrantRequest' }>['payload']) =>
    call<{ authorized: boolean; epoch: number; id: string | null }>('marksCompany:request', { action: 'localGrantRequest', payload }),
  notificationWhatsAppStart: () => ipcRenderer.invoke('marksNotify:request', { action: 'wa-start' }) as Promise<
    { ok: true; data: import('../main/notification-whatsapp-web.js').WhatsAppWebStatus } |
    { ok: false; error: string; setupCode?: import('../shared/notification-center.js').WhatsAppSetupIssue; setupStage?: import('../main/notification-whatsapp-web.js').WhatsAppWebStatus['stage'] | 'unknown' }
  >,
  notificationWhatsAppStatus: () => ipcRenderer.invoke('marksNotify:request', { action: 'wa-status' }) as Promise<
    { ok: true; data: import('../main/notification-whatsapp-web.js').WhatsAppWebStatus } |
    { ok: false; error: string; setupCode?: import('../shared/notification-center.js').WhatsAppSetupIssue; setupStage?: import('../main/notification-whatsapp-web.js').WhatsAppWebStatus['stage'] | 'unknown' }
  >,
  notificationWhatsAppDisconnect: () => call<import('../main/notification-whatsapp-web.js').WhatsAppWebStatus>('marksNotify:request', { action: 'wa-disconnect' }),
  notificationTelegramPairStart: () => call<{url:string;expires:number;qr:string}>('marksNotify:request', { action: 'tg-start' }),
  notificationTelegramPairCheck: () => call<{state:'pending'|'paired'|'expired';chatId?:string}>('marksNotify:request', { action: 'tg-check' }),
  notificationTelegramPairCancel: () => call<boolean>('marksNotify:request', { action: 'tg-cancel' }),
  notificationCenterGet: () => call<import('../shared/notification-center.js').NotificationCenterView>('marksNotify:request', { action: 'get' }),
  notificationCenterSave: (settings: import('../shared/notification-center.js').NotificationCenterSettings) => call<import('../shared/notification-center.js').NotificationCenterView>('marksNotify:request', { action: 'save', settings }),
  notificationCenterSetCredential: (channel: import('../shared/notification-center.js').NotificationChannel, credential: string, masterPassword: string) => call<import('../shared/notification-center.js').NotificationCenterView>('marksNotify:request', { action: 'credential', channel, credential, masterPassword }),
  notificationCenterTest: (channel: import('../shared/notification-center.js').NotificationChannel) =>
    ipcRenderer.invoke('marksNotify:request', { action: 'test', channel }) as Promise<{ ok: true; data: { delivered: number } } | { ok: false; error: string; failure?: import('../shared/notification-center.js').NotificationFailure }>,
  notificationCenterExport: () => call<boolean>('marksNotify:request', { action: 'export' }),
  notificationCenterImport: () => call<{ imported: boolean }>('marksNotify:request', { action: 'import' }),
  /** System.Speech is available only through Windows PowerShell. */
  dictationSupported: process.platform === 'win32',
  jarvisMicrophoneConsent: (enabled?: boolean) => call<boolean>('jarvis:audio', enabled === undefined
    ? { action: 'microphone-consent' } : { action: 'microphone-consent', enabled }),
  jarvisAudioStatus: () => call<{ models: string[]; local: boolean; windows: boolean; error: string | null }>('jarvis:audio', { action: 'status' }),
  jarvisLocalStatus: () => call<import('../main/jarvis-local.js').JarvisLocalStatus>('jarvis:audio', { action: 'local-status' }),
  jarvisLocalVoices: () => call<import('../shared/jarvis-piper-voices.js').PiperVoiceView>('jarvis:audio', { action: 'local-voices' }),
  jarvisLocalVoiceSave: (settings: import('../shared/jarvis-piper-voices.js').PiperVoiceSettings) =>
    call<import('../shared/jarvis-piper-voices.js').PiperVoiceSettings>('jarvis:audio', { action: 'local-voice-save', settings }),
  jarvisLocalVoiceInstall: (voice: import('../shared/jarvis-piper-voices.js').PiperVoiceId) =>
    call<import('../shared/jarvis-piper-voices.js').PiperVoiceView>('jarvis:audio', { action: 'local-voice-install', voice }),
  jarvisLocalVoicePreview: (settings: import('../shared/jarvis-piper-voices.js').PiperVoiceSettings) =>
    call<{ mime: string; bytes: Uint8Array }>('jarvis:audio', { action: 'local-voice-preview', settings }),
  jarvisLocalInstall: (model: 'base' | 'small') => call<import('../main/jarvis-local.js').JarvisLocalStatus>('jarvis:audio', { action: 'local-install', model }),
  jarvisTranscribe: (engine: 'cliproxy' | 'local' | 'provider' | 'voice-studio', model: string, language: string, mime: 'audio/webm' | 'audio/ogg' | 'audio/mp4', bytes: Uint8Array, voice?: import('../shared/jarvis-voice.js').JarvisVoiceConfig) =>
    call<string>('jarvis:audio', { action: 'transcribe', engine, model, language, mime, bytes, ...(voice ? { voice } : {}) }),
  jarvisCancel: () => call<null>('jarvis:audio', { action: 'cancel' }),
  jarvisStudioVoices: () => call<import('../main/voice-studio.js').StudioVoice[]>('jarvis:audio', { action: 'studio-voices' }),
  jarvisStudioSpeak: (text: string, voice: string) => call<{ mime: string; bytes: Uint8Array }>('jarvis:audio', { action: 'studio-speak', text, voice }),
  /** Jarvis J3: the voice provider's catalog and whether its Vault K keys exist (never their values). */
  jarvisVoiceStatus: (voice: import('../shared/jarvis-voice.js').JarvisVoiceConfig) => call<import('../main/jarvis-voice.js').JarvisVoiceStatus>('jarvis:audio', { action: 'voice-status', voice }),
  jarvisVoiceSetKey: (slot: import('../shared/jarvis-voice.js').JarvisVoiceKeySlot, baseUrl: string, value: string, password: string) => call<boolean>('jarvis:audio', { action: 'voice-key', slot, baseUrl, value, password }),
  jarvisVoiceRouteStatus: (routing: import('../shared/jarvis-voice.js').JarvisVoiceRouting) => call<{ g4f1: boolean; g4f2: boolean; error: string | null }>('jarvis:audio', { action: 'voice-route-status', routing }),
  jarvisLocalSpeak: (text: string) => call<{ mime: string; bytes: Uint8Array }>('jarvis:audio', { action: 'local-speak', text }),
  jarvisSpeak: (voice: import('../shared/jarvis-voice.js').JarvisVoiceConfig, text: string, routing?: import('../shared/jarvis-voice.js').JarvisVoiceRouting, groupId?: string) => call<{ mime: string; bytes: Uint8Array }>('jarvis:audio', { action: 'speak', voice, text, routing, groupId }),
  jarvisSpeakStream: (voice: import('../shared/jarvis-voice.js').JarvisVoiceConfig, text: string, requestId: string, routing?: import('../shared/jarvis-voice.js').JarvisVoiceRouting, groupId?: string) =>
    call<{ firstByteMs: number; totalMs: number; bytes: number }>('jarvis:audio', { action: 'speak-stream', voice, text, requestId, routing, groupId }),
  onJarvisSpeechStream: (listener: (event: import('../main/jarvis-voice.js').JarvisAudioStreamEvent | { requestId: string; type: 'error'; error: string }) => void): (() => void) => {
    const wrapped = (_event: unknown, chunk: import('../main/jarvis-voice.js').JarvisAudioStreamEvent | { requestId: string; type: 'error'; error: string }): void => listener(chunk);
    ipcRenderer.on('jarvis:speech-stream', wrapped);
    return () => ipcRenderer.removeListener('jarvis:speech-stream', wrapped);
  },
  jarvisSpeakCancel: () => call<null>('jarvis:audio', { action: 'speak-cancel' }),
  /** No text or secrets may cross this diagnostics boundary. */
  jarvisTrace: (entry: import('../shared/jarvis-trace.js').JarvisTrace) => call<null>('jarvis:audio', { action: 'trace', ...entry }),
  /** Start microphone access only on explicit user action; audio stays in Windows recognizer. */
  startDictation: (language = '') => call<{ status: 'starting' }>('dictation:start', { language }),
  stopDictation: () => call<void>('dictation:stop'),
  onDictationEvent: (listener: (event: DictationEvent) => void): (() => void) => {
    const wrapped = (_event: unknown, value: DictationEvent): void => listener(value);
    ipcRenderer.on('dictation:event', wrapped);
    return () => ipcRenderer.removeListener('dictation:event', wrapped);
  },
  terminalCreate: (id: string, projectId: string | null, cols: number, rows: number) => call<WorkspaceTerminalInfo>('workspaceTerminal:request', { action: 'create', id, projectId, cols, rows }),
  terminalWrite: (id: string, data: string) => call<void>('workspaceTerminal:request', { action: 'write', id, data }),
  terminalResize: (id: string, cols: number, rows: number) => call<void>('workspaceTerminal:request', { action: 'resize', id, cols, rows }),
  terminalAck: (id: string, count: number) => call<void>('workspaceTerminal:request', { action: 'ack', id, count }),
  terminalClose: (id: string) => call<void>('workspaceTerminal:request', { action: 'close', id }),
  cliStatus: () => call<import('../main/cli-modules.js').CliModuleStatus[]>('marksCli:request', { action: 'status' }),
  cliChatOpen: (backend: 'markscode' | 'codex' | 'claude', projectId: string | null) => call<import('../main/cli-chat.js').CliChatThread>('cliChat:request', { action: 'open', backend, projectId }),
  cliChatSend: (backend: 'markscode' | 'codex' | 'claude', projectId: string | null, prompt: string) => call<import('../main/cli-chat.js').CliChatThread>('cliChat:request', { action: 'send', backend, projectId, prompt }),
  cliChatCancel: (backend: 'markscode' | 'codex' | 'claude', projectId: string | null) => call<import('../main/cli-chat.js').CliChatThread>('cliChat:request', { action: 'cancel', backend, projectId }),
  onCliChatEvent: (listener: (event: import('../main/cli-chat.js').CliChatThread) => void): (() => void) => {
    const wrapped = (_event: unknown, event: import('../main/cli-chat.js').CliChatThread): void => listener(event);
    ipcRenderer.on('cliChat:event', wrapped);
    return () => ipcRenderer.removeListener('cliChat:event', wrapped);
  },
  marksPanelLogout: () => call<boolean>('markspanel:logout'),
  apiChatStatus: () => call<import('../shared/api-chat.js').ApiChatStatus>('marksApiChat:request', { action: 'status' }),
  /** Stores (or, empty, removes) the API chat key; the reply never contains it. */
  apiChatSetKey: (key: string) => call<import('../shared/api-chat.js').ApiChatStatus>('marksApiChat:request', { action: 'setKey', key }),
  apiChatSetSettings: (settings: Partial<import('../shared/api-chat.js').ApiChatSettings>) => call<import('../shared/api-chat.js').ApiChatStatus>('marksApiChat:request', { action: 'setSettings', settings }),
  /** A page of an engine's models (CLIProxy's catalog when `engine` is omitted). */
  apiChatModels: (query = '', offset = 0, limit = 50, refresh = false, engine?: import('../shared/agent-engine.js').AgentEngineId, route?: import('../shared/agent-engine.js').AgentEngineRoute) => call<{ models: import('../shared/api-chat.js').ApiChatModel[]; total: number }>('marksApiChat:request', { action: 'models', query, offset, limit, refresh, ...(engine ? { engine } : {}), ...(route ? { route } : {}) }),
  /** Every chat engine with whether a new chat can use it now. */
  apiChatEngines: () => call<import('../shared/agent-engine.js').AgentEngineInfo[]>('marksApiChat:request', { action: 'engines' }),
  apiChatToggleFavorite: (model: string) => call<import('../shared/api-chat.js').ApiChatStatus>('marksApiChat:request', { action: 'toggleFavorite', model }),
  /** A minimal real request with the model (the default one when omitted); records its availability. */
  apiChatTest: (model?: string) => call<{ model: string }>('marksApiChat:request', { action: 'test', ...(model ? { model } : {}) }),
  /** A new API chat: a local session in the `cosapi-` namespace, optionally in a project, on an engine (CLIProxy by default). */
  apiChatCreate: (options: { projectId?: string | null; model?: string; engine?: import('../shared/agent-engine.js').AgentEngineId; route?: import('../shared/agent-engine.js').AgentEngineRoute } = {}) => call<import('../shared/api-chat.js').ApiChatView>('marksApiChat:request', { action: 'createChat', ...options }),
  /** Records the question and starts the answer; it streams into the session's history. */
  apiChatSend: (sessionId: string, text: string, options: { takeBackTerminal?: true } = {}) =>
    call<{ turnId: string }>('marksApiChat:request', { action: 'send', sessionId, text, ...(options.takeBackTerminal ? { takeBackTerminal: true } : {}) }),
  /** A slash command of the composer (`/compact`, `/model x`, ...); `openSessionId` is a chat to show next. */
  apiChatSlash: (sessionId: string, text: string) => call<{ command: string; turnId: string; openSessionId?: string }>('marksApiChat:request', { action: 'slash', sessionId, text }),
  /** Goal / Loop / Schedule of an API/CLI chat: its state for the header, or pause, resume, stop. */
  apiChatAutomation: (sessionId: string, op: 'get' | 'pause' | 'resume' | 'stop' = 'get') => call<import('../shared/cli-automation.js').AutomationView | null>('marksApiChat:request', { action: 'automation', sessionId, op }),
  apiChatStop: (sessionId: string) => call<{ stopped: boolean }>('marksApiChat:request', { action: 'stop', sessionId }),
  apiChatTerminal: (sessionId: string) => call<{ cliSessionId: string }>('marksApiChat:request', { action: 'terminal', sessionId }),
  apiChatChatSettings: (sessionId: string) => call<import('../shared/api-chat.js').ApiChatView>('marksApiChat:request', { action: 'chatSettings', sessionId }),
  apiChatMixedGet: (sessionId: string) => call<import('../shared/mixed-mode.js').MixedModeChat | null>('marksApiChat:request', { action: 'mixedGet', sessionId }),
  apiChatMixedRuntime: (sessionId: string) => call<import('../shared/mixed-runtime.js').MixedRuntimeView | null>('marksApiChat:request', { action: 'mixedRuntime', sessionId }),
  apiChatMixedAuthorize: (sessionId: string) => call<import('../shared/mixed-runtime.js').MixedRuntimeView | null>('marksApiChat:request', { action: 'mixedAuthorize', sessionId }),
  apiChatMixedRevoke: (sessionId: string) => call<import('../shared/mixed-runtime.js').MixedRuntimeView | null>('marksApiChat:request', { action: 'mixedRevoke', sessionId }),
  apiChatMixedSwitch: (sessionId: string, targetIndex?: number, trigger?: 'manual' | 'return') => call<{ result: import('../shared/mixed-runtime.js').MixedSwitchResult; view: import('../shared/mixed-runtime.js').MixedRuntimeView | null }>('marksApiChat:request', { action: 'mixedSwitch', sessionId, ...(targetIndex !== undefined ? { targetIndex } : {}), ...(trigger ? { trigger } : {}) }),
  apiChatMixedResolve: (sessionId: string, resolution: 'delivered' | 'abandon') => call<import('../shared/mixed-runtime.js').MixedRuntimeView | null>('marksApiChat:request', { action: 'mixedResolve', sessionId, resolution }),
  apiChatMixedSet: (sessionId: string, value: import('../shared/mixed-mode.js').MixedModeChat | null) => call<import('../shared/mixed-mode.js').MixedModeChat | null>('marksApiChat:request', { action: 'mixedSet', sessionId, value }),
  apiChatSetChatSettings: (sessionId: string, settings: { model?: string; effort?: import('../shared/api-chat.js').ApiChatEffort | null; approval?: import('../shared/api-chat.js').ApiChatApprovalMode; codexPermissions?: import('../shared/api-chat.js').CodexPermissionMode; route?: import('../shared/agent-engine.js').AgentEngineRoute; codexRevokePrefixes?: true; claudeNativeLoop?: boolean }) => call<import('../shared/api-chat.js').ApiChatView>('marksApiChat:request', { action: 'setChatSettings', sessionId, ...settings }),
  apiChatApprove: (sessionId: string, approvalId: string, decision: import('../shared/api-chat.js').ApiChatApprovalDecision) => call<import('../shared/api-chat.js').ApiChatView>('marksApiChat:request', { action: 'approve', sessionId, approvalId, decision }),
  cliAction: (module: import('../main/cli-modules.js').CliId, action: 'enable' | 'disable' | 'install' | 'update' | 'update-external' | 'stop', version?: string) => call<unknown>('marksCli:request', { action, module, ...(version ? { version } : {}) }),
  cliSessions: () => call<import('../main/cli-modules.js').CliSession[]>('marksCli:request', { action: 'sessions' }),
  /** `quickstart`: ZeroClaw's `zeroclaw quickstart` instead of its `zerocode` terminal. */
  cliCreateSession: (module: import('../main/cli-modules.js').CliId, projectId: string | null, kind?: 'quickstart' | 'claude-login' | 'claude-logout' | 'codex-login' | 'codex-logout') => call<import('../main/cli-modules.js').CliSession>('marksCli:request', { action: 'create', module, projectId, ...(kind ? { kind } : {}) }),
  cliDirectAccount: (module: 'claude' | 'codex') => call<import('../main/cli-modules.js').DirectAccountState>('marksCli:request', { action: 'account', module }),
  cliOpen: (sessionId: string, attachmentId: string, cols: number, rows: number) => call<{ id: string; cwd: string; session: string }>('marksCli:request', { action: 'open', sessionId, attachmentId, cols, rows }),
  cliWrite: (attachmentId: string, data: string) => call<void>('marksCli:request', { action: 'write', attachmentId, data }),
  cliResize: (attachmentId: string, cols: number, rows: number) => call<void>('marksCli:request', { action: 'resize', attachmentId, cols, rows }),
  cliAck: (attachmentId: string, count: number) => call<void>('marksCli:request', { action: 'ack', attachmentId, count }),
  cliDetach: (attachmentId: string) => call<void>('marksCli:request', { action: 'detach', attachmentId }),
  cliRenameSession: (sessionId: string, title: string) => call<void>('marksCli:request', { action: 'rename', sessionId, title }),
  cliDeleteSession: (sessionId: string) => call<void>('marksCli:request', { action: 'delete', sessionId }),
  onCliEvent: (listener: (event: { id: string; data?: string; exitCode?: number }) => void): (() => void) => {
    const wrapped = (_event: unknown, event: { id: string; data?: string; exitCode?: number }): void => listener(event);
    ipcRenderer.on('marksCli:event', wrapped);
    return () => ipcRenderer.removeListener('marksCli:event', wrapped);
  },
  agentOutputOpen: (id: string, sessionId: string, processId: number, incarnation: number) =>
    ipcRenderer.invoke('agentOutput:request', { action: 'open', id, sessionId, processId, incarnation }) as Promise<{ ok: true; data: true } | { ok: false; error: string }>,
  agentOutputClose: (id: string) => ipcRenderer.invoke('agentOutput:request', { action: 'close', id }) as Promise<{ ok: true; data: true } | { ok: false; error: string }>,
  onAgentOutput: (listener: (event: AgentOutputEvent) => void): (() => void) => {
    const wrapped = (_event: unknown, value: AgentOutputEvent): void => listener(value);
    ipcRenderer.on('agentOutput:event', wrapped);
    return () => ipcRenderer.removeListener('agentOutput:event', wrapped);
  },
  onTerminalEvent: (listener: (event: WorkspaceTerminalEvent) => void): (() => void) => {
    const wrapped = (_event: unknown, value: WorkspaceTerminalEvent): void => listener(value);
    ipcRenderer.on('workspaceTerminal:event', wrapped);
    return () => ipcRenderer.removeListener('workspaceTerminal:event', wrapped);
  },
  openLegalNotices: () => call<void>('plugins:legalNotices'),
  pluginsSnapshot: () => call<PluginSnapshot>('plugins:snapshot'),
  pluginsInstall: (request: PluginInstallRequest) => call<PluginSnapshot>('plugins:install', request),
  pluginsConfigure: (id: string, patch: PluginConfigPatch) => call<PluginSnapshot>('plugins:configure', { id, patch }),
  pluginsRestart: (id: string) => call<PluginSnapshot>('plugins:restart', { id }),
  pluginsAuthenticate: (id: string) => call<PluginSnapshot>('plugins:authenticate', { id }),
  pluginsCancelAuthentication: (id: string) => call<PluginSnapshot>('plugins:cancelAuthentication', { id }),
  pluginsUpdate: (id: string) => call<PluginSnapshot>('plugins:update', { id }),
  pluginsUninstall: (id: string) => call<PluginSnapshot>('plugins:uninstall', { id }),
  pluginsSetEnabled: (id: string, enabled: boolean) => call<PluginSnapshot>('plugins:enabled', { id, enabled }),
  pluginsSetToolEnabled: (id: string, name: string, enabled: boolean) => call<PluginSnapshot>('plugins:tool', { id, name, enabled }),
  pluginsImportBundle: () => call<string | null>('plugins:importBundle'),
  onPluginsChanged: (listener: (snapshot: PluginSnapshot) => void): (() => void) => {
    const wrapped = (_event: unknown, snapshot: PluginSnapshot): void => listener(snapshot);
    ipcRenderer.on('plugins:changed', wrapped);
    return () => ipcRenderer.removeListener('plugins:changed', wrapped);
  },
  chooseFiles: () => call<InputAttachment[]>('sessions:files'),
  chatGroups: () => call<ChatGroupsState>('chatGroups:get'),
  createChatGroup: (projectId: string, name: string) => call<{ group: ChatGroup; state: ChatGroupsState }>('chatGroups:create', { projectId, name }),
  renameChatGroup: (id: string, name: string) => call<ChatGroupsState>('chatGroups:rename', { id, name }),
  deleteChatGroup: (id: string) => call<ChatGroupsState>('chatGroups:delete', { id }),
  assignChatGroup: (sessionId: string, groupId: string | null) => call<ChatGroupsState>('chatGroups:assign', { sessionId, groupId }),
  moveChatProject: (sessionId: string, projectId: string | null, groupId?: string | null) =>
    call<{ from: string | null; fromGroup: string | null; groups: ChatGroupsState; summaries: SessionSummary[] }>('sessions:moveProject', { sessionId, projectId, ...(groupId !== undefined ? { groupId } : {}) }),
  petsList: () => call<PetLibraryState>('pets:list'),
  petsOverlayState: () => call<PetOverlayControlState>('pets:overlayState'),
  petsSetOverlayVisible: (visible: boolean) => call<PetOverlayControlState>('pets:overlayVisible', { visible }),
  /** The selected language's texts for the stopped-chat desktop notices (#855). */
  setStopNoticeTexts: (texts: Record<string, string>) => call<void>('ui:stopNoticeTexts', texts),
  setMainTexts: (texts: Record<string, string>) => call<void>('ui:mainTexts', texts),
  /** The interface language, kept by the app for the browser extension. */
  setUiLanguage: (language: string) => call<void>('ui:language', language),
  /** Settings backup. Saved keys go in only with a passphrase, and never come back to the page. */
  exportSettings: (includeKeys: boolean, passphrase?: string) =>
    call<{ file: string; keyCount: number } | null>('settings:export', { includeKeys, ...(passphrase !== undefined ? { passphrase } : {}) }),
  pickSettingsBackup: () => call<SettingsBackupChoice | null>('settings:importPick', undefined),
  importSettingsBackup: (token: string, includeKeys: boolean, passphrase?: string) =>
    // `warnings`: what went wrong after the settings were written, each a sentence of its own.
    call<{ state: AppState; changedCount: number; keyCount: number; warnings?: string[] }>('settings:importApply', { token, includeKeys, ...(passphrase !== undefined ? { passphrase } : {}) }),
  /** Local data backup (Settings > Backup and restore). Restoring is confirmed by a native dialog in the main process. */
  dataBackupState: () => call<import('../main/data-backup-ipc.js').DataBackupState>('dataBackup:state'),
  dataBackupSave: (settings: { enabled: boolean; time: string; directory: string; retention: number }) => call<import('../main/data-backup-ipc.js').DataBackupState>('dataBackup:save', settings),
  dataBackupChooseFolder: () => call<import('../main/data-backup-ipc.js').DataBackupState>('dataBackup:chooseFolder'),
  dataBackupNow: () => call<import('../main/data-backup-ipc.js').DataBackupState>('dataBackup:now'),
  dataBackupVerify: (name: string) => call<{ ok: boolean; state: import('../main/data-backup-ipc.js').DataBackupState }>('dataBackup:verify', { name }),
  dataBackupRestore: (name: string) => call<{ restored: boolean }>('dataBackup:restore', { name }),
  testPhonePush: () => call<void>('phonePush:test', undefined),
  connectTelegram: (token: string) => call<AppState>('telegram:connect', { token }),
  disconnectTelegram: () => call<AppState>('telegram:disconnect', undefined),
  testTelegram: () => call<void>('telegram:test', undefined),
  setPhonePushToken: (token: string) => call<AppState>('phonePush:token', { token }),
  markWhatsNewSeen: () => call<void>('ui:whatsNewSeen'),
  /** #1833: the first-run tour was taken, skipped or declined. */
  markTourDone: () => call<void>('ui:tourDone'),
  /** #1864: the desktop question waiting now, its answer from the app's window, and when it changes. */
  desktopAskPending: () => call<DesktopAskPending | null>('desktopAsk:pending'),
  /** Explicit one-time GNOME screenshot consent check, never returns the screenshot itself. */
  linuxScreenshotConsent: () => call<{ pngBytes: number }>('desktop:linuxScreenshotConsent'),
  answerDesktopAsk: (id: string, choice: 'go' | 'not-now') => call<boolean>('desktopAsk:answer', { id, choice }),
  onDesktopAskPending: (listener: (pending: DesktopAskPending | null) => void): (() => void) => {
    const wrapped = (_event: unknown, pending: DesktopAskPending | null): void => listener(pending);
    ipcRenderer.on('desktopAsk:pending', wrapped);
    return () => ipcRenderer.removeListener('desktopAsk:pending', wrapped);
  },
  /** The one-time automatic plugin refresh offer: true turns it on; either answer is kept. */
  answerPluginRefreshOffer: (turnOn: boolean) => call<AppState>('pluginRefresh:offer', { turnOn }),
  petsImport: () => call<PetLibraryState | null>('pets:import'),
  petsSetEnabled: (id: string, enabled: boolean) => call<PetLibraryState>('pets:enabled', { id, enabled }),
  petsSetFavorite: (id: string, favorite: boolean) => call<PetLibraryState>('pets:favorite', { id, favorite }),
  petsDelete: (id: string) => call<PetLibraryState>('pets:delete', { id }),
  petsAsset: (id: string, preview = false) => call<PetRuntimeAsset>('pets:asset', { id, preview }),
  onPetOverlayStateChanged: (listener: (state: PetOverlayControlState) => void): (() => void) => {
    const wrapped = (_event: unknown, state: PetOverlayControlState): void => listener(state);
    ipcRenderer.on('pet-overlay:stateChanged', wrapped);
    return () => ipcRenderer.removeListener('pet-overlay:stateChanged', wrapped);
  },
  /** True right before a Keychain read that may wait on the macOS password prompt; false once it settled. */
  onKeychainWaiting: (listener: (waiting: boolean) => void): (() => void) => {
    const wrapped = (_event: unknown, waiting: boolean): void => listener(waiting === true);
    ipcRenderer.on('keychain:waiting', wrapped);
    return () => ipcRenderer.removeListener('keychain:waiting', wrapped);
  },
  keychainNoticeReady: () => call<void>('keychain:noticeReady'),
  onPetOverlayOpenOwner: (listener: (screen: 'chat' | 'pets') => void): (() => void) => {
    const wrapped = (_event: unknown, screen: 'chat' | 'pets'): void => listener(screen);
    ipcRenderer.on('pet-overlay:openOwner', wrapped);
    return () => ipcRenderer.removeListener('pet-overlay:openOwner', wrapped);
  },
  listSkills: () => call<SkillSummary[]>('skills:list'),
  listManagedSkills: () => call<ManagedSkill[]>('skills:managed'),
  listRecommendedSkills: () => call<Array<{ id: string; name: string; description: string; installed: boolean }>>('skills:recommended'),
  listAgencyAgents: () => call<MarksAgencyCatalog>('skills:agencyCatalog'),
  importAgencyAgent: (path: string, commit: string) => call<ManagedSkill[]>('skills:agencyImport', { path, commit }),
  updateAgencyAgent: (path: string, commit: string, sha: string) => call<{ status: 'current' | 'updated'; skills: ManagedSkill[]; warning?: string }>('skills:agencyUpdate', { path, commit, sha }),
  installRecommendedSkill: (id: string) => call<ManagedSkill[]>('skills:installRecommended', { id }),
  skillsImport: (kind: 'folder' | 'file') => call<ManagedSkill[] | null>('skills:import', { kind }),
  skillsImportGithub: (url: string) => call<ManagedSkill[]>('skills:githubImport', { url }),
  skillsLinkGithub: (id: string, url: string) => call<ManagedSkill[]>('skills:githubLink', { id, url }),
  skillsCheckGithub: (id: string) => call<GitHubSkillUpdateCheck[]>('skills:githubCheck', { id }),
  skillsUpdateGithub: (id: string) => call<{ status: 'current' | 'updated'; skills: ManagedSkill[]; warning?: string }>('skills:githubUpdate', { id }),
  skillsRemove: (id: string) => call<ManagedSkill[]>('skills:remove', { id }),
  skillLibrary: (scope: SkillsDraftScope) => call<SkillLibrary>('skills:library', scope),
  dropFiles: async (files: File[]): Promise<Reply<InputAttachment[]>> => {
    if (!files.length || files.length > 20) return { ok: false, error: 'Attach up to 20 files per message' };
    try {
      const staged: Array<InputAttachment | undefined> = new Array(files.length);
      const paths: Array<{ index: number; path: string }> = [];
      const memory: Array<{ index: number; file: File }> = [];
      for (const [index, file] of files.entries()) {
        const path = webUtils.getPathForFile(file);
        if (!path && file.size > 12 * 1024 * 1024) return { ok: false, error: 'Pasted images must be 12 MB or smaller' };
        if (path) paths.push({ index, path });
        else memory.push({ index, file });
      }
      // Native disk drops carry only paths. Pathless clipboard/paste files have to materialize
      // bytes in the sandboxed preload; send those one at a time so their ArrayBuffers and IPC
      // copies do not all coexist in memory while preserving the original file order.
      if (paths.length) {
        const reply = await call<InputAttachment[]>('sessions:dropFiles', { files: paths.map(entry => entry.path) });
        if (!reply.ok) return reply;
        if (reply.data.length !== paths.length) return { ok: false, error: 'Could not stage the attachments' };
        for (const [offset, entry] of paths.entries()) staged[entry.index] = reply.data[offset];
      }
      for (const entry of memory) {
        const bytes = new Uint8Array(await entry.file.arrayBuffer());
        const reply = await call<InputAttachment[]>('sessions:dropFiles', { files: [{ name: entry.file.name, bytes }] });
        if (!reply.ok) return reply;
        if (reply.data.length !== 1) return { ok: false, error: 'Could not stage the attachment' };
        staged[entry.index] = reply.data[0];
      }
      if (staged.some(attachment => !attachment)) return { ok: false, error: 'Could not stage the attachments' };
      return { ok: true, data: staged as InputAttachment[] };
    } catch { return { ok: false, error: 'Could not read the attachment' }; }
  },
  attachText: (text: string) => call<InputAttachment>('sessions:attachText', { text }),
  getUsage: () => call<UsageOverview>('usage:get'),
  /** Codex's and Claude Code's usage from their logs here; `fresh` skips the 30-second cache. */
  getProviderUsage: (fresh = false) => call<ProviderUsage>('usage:providers', { fresh }),
  vault: (action: string, payload?: unknown) => {
    const allowed = ['status', 'list', 'create', 'recover', 'put', 'remove', 'reveal', 'changePassword', 'export', 'import', 'importGpg', 'pending', 'decide'];
    if (!allowed.includes(action)) return Promise.resolve({ ok: false as const, error: 'Unknown vault action' });
    return call<unknown>(`vault:${action}`, payload);
  },
  brain: (action: string, payload?: unknown) => {
    // Chat Marks: model memory administration is a fixed local-only IPC action list.
    const allowed: string[] = ['status','doctor','sources','settings.get','settings.set','recall','memories.list','memories.autoList','memories.autoDelete','memories.autoUndo','memories.search','memories.get','memories.save','chat.tools','chat.save','chat.saveLatestAnswer','memories.update','memories.delete','memories.export','pending.list','pending.decide','providers.test','providers.setKey','providers.importMarksCode', ...BRAIN_IMPORT_ACTIONS];
    if (!allowed.includes(action)) return Promise.resolve({ ok: false as const, error: 'Unknown Brain action' });
    return call<unknown>('marksBrain:request', { action, payload });
  },
  /** Dedicated session import with fixed actions; renderer never names an arbitrary file path. */
  sessionImport: (action: string, payload: Record<string, unknown> = {}) => {
    if (!(SESSION_IMPORT_ACTIONS as readonly string[]).includes(action)) return Promise.resolve({ ok: false as const, error: 'Unknown session import action' });
    return call<unknown>('marksSessionImport:request', { action, ...payload });
  },
  /** Chat Marks H2: copy, index and import progress of old history. */
  onBrainProgress: (listener: (event: BrainImportProgress) => void): (() => void) => {
    const handler = (_event: unknown, value: BrainImportProgress): void => listener(value);
    ipcRenderer.on('marksBrain:progress', handler);
    return () => ipcRenderer.removeListener('marksBrain:progress', handler);
  },
  onBrainApprovalsChanged: (listener: () => void): (() => void) => {
    const handler = (): void => listener();
    ipcRenderer.on('marksBrain:approvalsChanged', handler);
    return () => ipcRenderer.removeListener('marksBrain:approvalsChanged', handler);
  },
  onBrainAutoSaved: (listener: () => void): (() => void) => {
    const handler = (): void => listener();
    ipcRenderer.on('marksBrain:autoSaved', handler);
    return () => ipcRenderer.removeListener('marksBrain:autoSaved', handler);
  },
  /** The vault's pending chat requests changed; read them again with `vault('pending')`. */
  onVaultPendingChanged: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('vault:pending-changed', wrapped);
    return () => ipcRenderer.removeListener('vault:pending-changed', wrapped);
  },
  remoteHosts: (action: string, payload?: unknown) => {
    if (!['list', 'save', 'delete', 'impact', 'trash', 'restore', 'test', 'install', 'unlock', 'prepareKey', 'credentialAnswer', 'masterKeyAnswer', 'fingerprint', 'trust', 'project', 'preview', 'import', 'pending', 'decide', 'mode', 'modeView'].includes(action)) return Promise.resolve({ ok: false as const, error: 'Unknown remote action' });
    return call<unknown>(`remoteHosts:${action}`, payload);
  },
  onRemoteApprovalsChanged: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('remoteHosts:pending-changed', wrapped);
    return () => ipcRenderer.removeListener('remoteHosts:pending-changed', wrapped);
  },
  onRemoteCredentialNeeded: (listener: (request: { id: string; profileId: string; profileName: string }) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: { id: string; profileId: string; profileName: string }) => listener(request);
    ipcRenderer.on('remoteHosts:credential-needed', handler);
    return () => ipcRenderer.removeListener('remoteHosts:credential-needed', handler);
  },
  onRemoteMasterKeyNeeded: (listener: (request: { id: string; profileName: string }) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: { id: string; profileName: string }) => listener(request);
    ipcRenderer.on('remoteHosts:master-key-needed', handler);
    return () => ipcRenderer.removeListener('remoteHosts:master-key-needed', handler);
  },
  /** Saves the Usage page as CSV through a save dialog; `divisor` is the page's token divisor. */
  exportUsage: (divisor: number) => call<{ saved: false } | { saved: true; name: string }>('usage:export', { divisor }),
  getState: () => call<AppState>('state:get'),
  marksPromptPreview: () => call<string>('marks:promptPreview'),
  resetPluginRefresh: () => call<AppState>('plugin-refresh:reset'),
  /** Sets an unreadable credentials file aside (kept as a backup) so keys can be saved again. */
  startFreshCredentials: () => call<{ state: AppState; setAside: boolean }>('credentials:start-fresh'),
  recoverPreservedCredentials: (name: string) => call<AppState>('credentials:recover-preserved', { name }),
  saveSettings: (patch: SettingsPatch, base: SettingsPatch) => call<AppState>('settings:save', { patch, base }),
  addRoot: () => call<AppState>('roots:add'),
  /** A folder dropped on the window; only the preload can learn a dropped File's path. */
  addRootPath: (file: File) => call<AppState>('roots:addPath', { path: webUtils.getPathForFile(file) }),
  removeRoot: (name: string) => call<AppState>('roots:remove', { name }),
  renameRoot: (name: string, newName: string) => call<AppState>('roots:rename', { name, newName }),
  setApiKey: (value: string, profileId?: string) => call<AppState>('secret:set', { value, ...(profileId ? { profileId } : {}) }),
  addSetupProfile: (name: string) => call<AppState>('setup:profile', { action: 'add', name }),
  selectSetupProfile: (id: string) => call<AppState>('setup:profile', { action: 'select', id }),
  removeSetupProfile: (id: string) => call<AppState>('setup:profile', { action: 'remove', id }),
  // The goal loop's own credential. Same channel, named slot; the value only ever goes in.
  setGoalKey: (value: string) => call<AppState>('secret:set', { value, key: 'openRouterApiKey' }),
  // The same, for a custom provider endpoint. Optional: keyless local servers need nothing stored.
  setCustomProviderKey: (value: string) => call<AppState>('secret:set', { value, key: 'customProviderApiKey' }),
  listGoalModels: (offset: number, query = '') => call<GoalModelPage>('goal:models', { offset, query }),
  pickBinary: () => call<AppState>('binary:pick'),
  connect: () => call<AppState>('connection:connect'),
  disconnect: () => call<AppState>('connection:disconnect'),
  runDiagnostics: () => call<Diagnosis>('diagnostics:run'),
  // Commit & PR from Review (project-commit.ts).
  commitState: (projectId: string) => call<CommitState>('projectCommit:state', { projectId }),
  commitProject: (request: { projectId: string; message: string; paths: string[]; newBranch?: string; expectedToken: string }) =>
    call<{ commit: string; branch: string }>('projectCommit:commit', request),
  pushProject: (projectId: string) => call<{ branch: string; remote: string; tracking: boolean }>('projectCommit:push', { projectId }),
  createPullRequest: (projectId: string, title: string, body: string) =>
    call<{ url: string; via: 'gh' | 'existing' | 'browser' }>('projectCommit:pullRequest', { projectId, title, body }),
  setCommitFlow: (flow: CommitFlow) => call<boolean>('projectCommit:flow', { flow }),
  saveDiagnosticsReport: () => call<{ saved: false } | { saved: true; name: string }>('diagnostics:saveReport'),
  openFeedbackIssue: (report: { kind: 'bug'; what: string; steps?: string; frequency?: 'Every time' | 'Sometimes' | 'It happened once' }) =>
    call<{ trimmed: boolean }>('feedback:openIssue', report),
  requestDesktopAccessibility: () => call<AppState>('desktop:requestAccessibility'),
  repairDesktopAccess: () => call<AppState>('desktop:repairPermissions'),
  getLog: () => call<LogEntry[]>('log:get'),
  getLogText: () => call<string>('log:text'),
  getLogJson: () => call<string>('log:json'),
  writeClipboard: (text: string) => call<boolean>('clipboard:write', { text }),
  readClipboard: (primary = false) => call<string>('clipboard:read', { primary }),
  hasClipboardImage: () => call<boolean>('clipboard:hasImage'),
  readClipboardImage: () => call<{ name: string; mime: string; bytes: Uint8Array } | null>('clipboard:readImage'),
  composerCaptureSupport: () => call<{ enabled: boolean; reason: 'unsupported' | 'wayland' | 'x11-unavailable' | null }>('composer:captureSupport'),
  captureComposerScreen: () => call<{ name: string; mime: 'image/png'; bytes: Uint8Array }>('composer:captureScreen'),
  // A code block's Save: main asks where, in a native dialog, and `name` is only its suggestion.
  saveCode: (request: { text: string; name: string }) => call<{ done: 'saved'; name: string } | { done: 'cancelled' }>('code:save', request),
  exportMarkdown: (request: { id: string; scope: 'answer' | 'latest' | 'session'; turnId?: string; messageId?: string; target: 'clipboard' | 'file' }) =>
    call<{ done: 'copied' } | { done: 'saved'; name: string } | { done: 'cancelled' }>('sessions:exportMarkdown', request),
  sharePage: (request: { id: string; target: 'preview'; hide: boolean; lang: string } | { id: string; target: 'file'; preview: string }) =>
    call<{ done: 'preview'; preview: string; html: string; hidden: number } | { done: 'saved'; name: string } | { done: 'cancelled' }>('sessions:sharePage', request),
  // `external`: the system's own browser even for a page the CoS browser would open.
  openLink: (url: string, options: { external?: boolean } = {}) => call<boolean>('link:open', { url, ...(options.external ? { external: true } : {}) }),
  showCosBrowser: () => call<boolean>('cosBrowser:show'),
  perfSnapshot: () => call<import('../shared/perf.js').PerfSnapshot>('perf:snapshot'),
  perfCloseHeaviestIdle: () => call<import('../shared/perf.js').PerfCloseResult>('perf:closeHeaviestIdle'),
  openChatGpt: () => call<boolean>('chatgpt:open'),
  signOutChatGpt: () => call<boolean>('chatgpt:signOut'),
  openSetupBrowser: (browser: 'chrome' | 'edge' | 'brave' | 'firefox', page: 'extensions' | 'chatgpt') => call<boolean>('browser:setupOpen', { browser, page }),
  // Applies the update this app has already downloaded and verified: the app quits, the
  // installer runs, and the app comes back as the new version. It takes no argument because
  // there is nothing here to choose - the main process knows what is staged.
  modulesStatus: () => call<MarksModuleState[]>('modules:status'),
  localLlmPreflight: () => call<import('../shared/local-llm.js').LocalLlmStatus>('localLlm:preflight'),
  marksLlmStatus: () => call<import('../main/marksllm-runtime.js').MarksLlmState>('marksLlm:status'),
  marksLlmRequestDownload: (model?:string) => call<import('../main/marksllm-runtime.js').MarksLlmState>('marksLlm:requestDownload',model?{model}:undefined),
  marksLlmAction: (action: import('../main/marksllm-runtime.js').MarksLlmAction, payload?: import('../main/marksllm-runtime.js').MarksLlmPayload) => call<import('../main/marksllm-runtime.js').MarksLlmState>('marksLlm:action', {action,payload}),
  moduleAction: (id: MarksModuleState['id'], action: MarksModuleAction, managementUrl?: string) => call<MarksModuleState[]>('modules:action', { id, action, managementUrl }),
  // Chat Marks: CLIProxyAPI management. The password only travels in; API keys come back masked.
  cliProxyStatus: (refresh = false) => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'status', refresh }),
  cliProxySetManagementKey: (key: string) => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'setManagementKey', key }),
  cliProxyCreateKey: () => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'createKey' }),
  cliProxyRevokeKey: (id: string) => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'revokeKey', id }),
  /** Lets an existing service save its config (systemd drop-in + ownership), after confirmation. */
  cliProxyRepairConfig: () => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'repairConfig' }),
  /** Installs or updates to `version`, the release the user confirmed. */
  cliProxyInstall: (mode: 'install' | 'update', version: string) => call<import('../shared/cliproxy.js').CliProxyManageStatus>('marksCliProxy:request', { action: 'install', mode, version }),
  onCliProxyProgress: (listener: (progress: import('../shared/cliproxy.js').CliProxyInstallProgress) => void): (() => void) => {
    const wrapped = (_event: unknown, progress: import('../shared/cliproxy.js').CliProxyInstallProgress): void => listener(progress);
    ipcRenderer.on('marksCliProxy:progress', wrapped);
    return () => ipcRenderer.removeListener('marksCliProxy:progress', wrapped);
  },
  // Chat Marks: upstream OpenCode and ZeroClaw modules (official releases into the module folder).
  upstreamStatus: (module: import('../shared/upstream-module.js').UpstreamModuleId, refresh = false) => call<import('../shared/upstream-module.js').UpstreamModuleStatus>('marksUpstream:request', { action: 'status', module, refresh }),
  /** Installs or updates to `version`, the release the user confirmed. */
  upstreamInstall: (module: import('../shared/upstream-module.js').UpstreamModuleId, mode: 'install' | 'update', version: string) => call<import('../shared/upstream-module.js').UpstreamModuleStatus>('marksUpstream:request', { action: 'install', module, mode, version }),
  /** OpenCode's background service: Start / Stop / Restart (with the binary this app uses). */
  upstreamService: (op: import('../shared/upstream-module.js').OpenCodeServiceAction) => call<import('../shared/upstream-module.js').UpstreamModuleStatus>('marksUpstream:request', { action: 'service', module: 'opencode', op }),
  /** ZeroClaw's read-only key facts for its Settings page (no secrets). */
  upstreamZeroClawFacts: () => call<import('../shared/upstream-module.js').ZeroClawFacts>('marksUpstream:request', { action: 'facts', module: 'zeroclaw' }),
  upstreamMarksClawPreview: () => call<import('../shared/upstream-module.js').MarksClawMigrationPreview>('marksUpstream:request', { action: 'marksclaw-preview', module: 'zeroclaw' }),
  upstreamMarksClawImport: (ticket: string) => call<import('../shared/upstream-module.js').MarksClawMigrationResult>('marksUpstream:request', { action: 'marksclaw-import', module: 'zeroclaw', ticket }),
  onUpstreamProgress: (listener: (progress: import('../shared/upstream-module.js').UpstreamInstallProgress) => void): (() => void) => {
    const wrapped = (_event: unknown, progress: import('../shared/upstream-module.js').UpstreamInstallProgress): void => listener(progress);
    ipcRenderer.on('marksUpstream:progress', wrapped);
    return () => ipcRenderer.removeListener('marksUpstream:progress', wrapped);
  },
  // Chat Marks: Claude Code Router module (npm release into the module folder, its daemon, its web UI).
  ccrStatus: (refresh = false) => call<import('../shared/ccr-module.js').CcrStatus>('marksCcr:request', { action: 'status', refresh }),
  vmsView: () => call<import('../shared/vms.js').VmView>('marksVms:request', { action: 'view' }),
  vmsInit: (name: string, box: string, memory: number, cpus: number) => call<import('../shared/vms.js').VmView>('marksVms:request', { action: 'init', name, box, memory, cpus }),
  vmsRun: (name: string, op: import('../shared/vms.js').VmAction, confirmation?: string, dryRun = false) => call<import('../shared/vms.js').VmJob>('marksVms:request', { action: 'run', name, op, confirmation, dryRun }),
  vmsCancel: (name: string) => call<boolean>('marksVms:request', { action: 'cancel', name }),
  onVmsEvent: (listener: (job: import('../shared/vms.js').VmJob) => void): (() => void) => {
    const wrapped = (_event: unknown, job: import('../shared/vms.js').VmJob): void => listener(job);
    ipcRenderer.on('marksVms:event', wrapped);
    return () => ipcRenderer.removeListener('marksVms:event', wrapped);
  },
  /** Installs or updates to `version`, the release the user confirmed; `update-external` updates the user's own copy in place. */
  ccrInstall: (mode: import('../shared/ccr-module.js').CcrInstallMode, version: string) => call<import('../shared/ccr-module.js').CcrStatus>('marksCcr:request', { action: 'install', mode, version }),
  ccrService: (op: import('../shared/ccr-module.js').CcrServiceAction) => call<import('../shared/ccr-module.js').CcrStatus>('marksCcr:request', { action: 'service', op }),
  ccrAutoStart: (enabled: boolean) => call<import('../shared/ccr-module.js').CcrStatus>('marksCcr:request', { action: 'autoStart', enabled }),
  /** Opens CCR's web UI in the browser (main reads its address; it never reaches the renderer). */
  ccrOpenUi: () => call<import('../shared/ccr-module.js').CcrStatus>('marksCcr:request', { action: 'openUi' }),
  onCcrProgress: (listener: (progress: import('../shared/ccr-module.js').CcrInstallProgress) => void): (() => void) => {
    const wrapped = (_event: unknown, progress: import('../shared/ccr-module.js').CcrInstallProgress): void => listener(progress);
    ipcRenderer.on('marksCcr:progress', wrapped);
    return () => ipcRenderer.removeListener('marksCcr:progress', wrapped);
  },
  installUpdate: () => call<boolean>('update:install'),
  /** Check/stage/apply supported updates and request one connector refresh round. May restart. */
  updateAll: (restartVersion?: string) => call<import('../shared/types.js').UpdateAllResult>('update:all', restartVersion),
  downloadUpdate: () => call<boolean>('update:download'),
  /** Settings opened: re-check for an update if the last answer is older than ten minutes. */
  refreshUpdate: () => call<boolean>('update:refresh'),

  // Sessions, compaction and the browser bridge. Everything here is read-only or a
  // named action; there is still no channel that takes a path or a command.
  listSessions: (options?: { cursor?: SessionListCursor; limit?: number; projectId?: string; archived?: boolean; search?: string }) =>
    call<SessionList>('sessions:list', options ?? {}),
  unfinishedSessions: () => call<{ rows: UnfinishedResumeRow[]; slots: number }>('sessions:unfinished'),
  resumeUnfinishedOne: (id: string, mode: 'resume' | 'retry' | 'recreate') =>
    call<boolean>('sessions:resumeUnfinishedOne', { id, mode }),
  resumeAllUnfinished: () =>
    call<{attempted:number;succeeded:number;failures:number;deferred:number;openedIds:string[];queuedIds:string[]}>('sessions:resumeAllUnfinished'),
  listProjects: () => call<LocalProject[]>('projects:list'),
  projectTaskPoolLoopStatus: (projectId: string) => call<{ enabled: boolean; intervalMinutes: 5 | 10; lastCheckAt: number | null; nextCheckAt: number | null; inFlight?: boolean; waitReason: 'active-turn' | 'queued-input' | null; waitSince: number | null; waitDetail: string | null }>('projectTaskPoolLoop:request', { action: 'status', projectId }),
  projectTaskPoolLoopSet: (projectId: string, enabled: boolean, intervalMinutes: 5 | 10) => call<{ enabled: boolean; intervalMinutes: 5 | 10; lastCheckAt: number | null; nextCheckAt: number | null; inFlight?: boolean; waitReason: 'active-turn' | 'queued-input' | null; waitSince: number | null; waitDetail: string | null }>('projectTaskPoolLoop:request', { action: 'set', projectId, enabled, intervalMinutes }),
  renameProject: (id: string, name: string) => call<LocalProject>('projects:rename', { id, name }),
  // `chatgpt: 'later'`: the person picks a new or an existing ChatGPT Project next (#1756).
  addProject: (options?: { chatgpt?: 'later' }) => call<LocalProject | null>('projects:add', options ?? {}),
  addRemoteProject: (address: string, folder: string, options?: { chatgpt?: 'later' }) => call<LocalProject>('projects:addRemote', { address, folder, ...(options ?? {}) }),
  addRemoteProfileProject: (profileId: string, folder: string) => call<LocalProject | null>('projects:addRemoteProfile', { profileId, folder }),
  syncRemoteProfileProject: (projectId: string, direction: 'pull' | 'push') => call<{ files: number; bytes: number; skipped: number } | null>('projects:syncRemoteProfile', { projectId, direction }),
  retryChatgptProject: (id: string) => call<LocalProject | null>('projects:chatgpt-retry', { id }),
  chatgptProjectChoices: () => call<ChatgptProjectChoice[]>('projects:chatgpt-choices'),
  linkChatgptProject: (id: string, chatgptId: string) => call<LocalProject>('projects:chatgpt-link', { id, chatgptId }),
  createChatgptProject: (id: string, options: { replace?: boolean } = {}) => call<LocalProject>('projects:chatgpt-create', { id, ...(options.replace ? { replace: true } : {}) }),
  unlinkChatgptProject: (id: string) => call<LocalProject>('projects:chatgpt-unlink', { id }),
  removeProject: (id: string) => call<LocalProject>('projects:remove', { id }),
  setProjectColor: (id: string, color: ProjectColor | null) => call<LocalProject>('projects:color', { id, color }),
  setProjectSecretsShieldOff: (id: string, off: boolean) => call<LocalProject>('projects:secrets-shield', { id, off }),
  /** #1689: a project's related folders, each available or not. */
  relatedFolders: (id: string) => call<RelatedFolderView[]>('projects:related', { id }),
  setRelatedFolders: (id: string, folders: string[]) => call<RelatedFolderView[]>('projects:related-set', { id, folders }),
  /** #1826: a chat's schedule (one per chat), or null. */
  getSchedule: (sessionId: string) => call<ScheduledRun | null>('schedules:get', { sessionId }),
  listSchedules: () => call<ScheduledRunListItem[]>('schedules:list'),
  runScheduleNow: (sessionId: string) => call<boolean>('schedules:runNow', { sessionId }),
  saveSchedule: (request: { sessionId: string; text: string; repeat: ScheduleRepeat; until: number | null; catchUp?: boolean }) => call<ScheduledRun>('schedules:save', request),
  pauseSchedule: (sessionId: string, paused: boolean) => call<ScheduledRun | null>('schedules:pause', { sessionId, paused }),
  deleteSchedule: (sessionId: string) => call<boolean>('schedules:delete', { sessionId }),
  listProjectFiles: (projectId: string, directory = '') => call<ProjectDirectoryListing>('projectFiles:list', { projectId, directory }),
  watchProjectFiles: (projectId: string | null, directories: string[]) => call<boolean>('projectFiles:watch', { projectId, directories }),
  onProjectFilesChanged: (listener: (event: ProjectFilesChanged) => void): (() => void) => {
    const wrapped = (_event: unknown, change: ProjectFilesChanged): void => listener(change);
    ipcRenderer.on('projectFiles:changed', wrapped);
    return () => ipcRenderer.removeListener('projectFiles:changed', wrapped);
  },
  previewProjectFile: (projectId: string, path: string) => call<ProjectFilePreview>('projectFiles:preview', { projectId, path }),
  createProjectFileEntry: (projectId: string, directory: string, name: string, kind: 'file' | 'directory') =>
    call<ProjectFileMutationResult>('projectFiles:create', { projectId, directory, name, kind }),
  renameProjectFileEntry: (projectId: string, path: string, name: string) => call<ProjectFileMutationResult>('projectFiles:rename', { projectId, path, name }),
  saveProjectFile: (projectId: string, path: string, text: string, expectedModifiedAt: string, expectedBytes: number, expectedRevision: string) =>
    call<ProjectFileSaveResult>('projectFiles:save', { projectId, path, text, expectedModifiedAt, expectedBytes, expectedRevision }),
  deleteProjectFileEntry: (projectId: string, path: string) => call<boolean>('projectFiles:delete', { projectId, path }),
  revealProjectFileEntry: (projectId: string, path = '') => call<boolean>('projectFiles:reveal', { projectId, path }),
  attachProjectFile: (projectId: string, path: string) => call<InputAttachment>('projectFiles:attach', { projectId, path }),
  getProjectGitSnapshot: (projectId: string, baseRef?: string) => call<ProjectGitSnapshot>('projectGit:snapshot', { projectId, ...(baseRef ? { baseRef } : {}) }),
  getProjectGitDiff: (projectId: string, path: string, baseRef?: string, expectedRevision?: string) => call<ProjectGitDiff>('projectGit:diff', {
    projectId, path, ...(baseRef ? { baseRef } : {}), ...(expectedRevision ? { expectedRevision } : {})
  }),
  restoreCheckpoint: (projectId: string, checkpointId: string, paths: string[] | null, expectedRevision: string) =>
    call<CheckpointRestoreResult>('checkpoints:restore', { projectId, checkpointId, paths, expectedRevision }),
  getToolEditReview: (sessionId: string, callId: string, changeIndex: number) =>
    call<ToolEditReview | null>('sessions:toolEditReview', { sessionId, callId, changeIndex }),
  /** #1827: what one answer changed, per file, read from the turn's first event (`from`, a sequence number) on. */
  turnChanges: (sessionId: string, turnId: string, from: number) => call<{ changes: TurnFileChange[]; total: number }>('sessions:turnChanges', { sessionId, turnId, from }),
  turnFileDiff: (sessionId: string, turnId: string, from: number, path: string) => call<{ before: string; after: string } | null>('sessions:turnFileDiff', { sessionId, turnId, from, path }),
  onProjectGitChanged: (listener: (event: ProjectGitChanged) => void): (() => void) => {
    const wrapped = (_event: unknown, change: ProjectGitChanged): void => listener(change);
    ipcRenderer.on('projectGit:changed', wrapped);
    return () => ipcRenderer.removeListener('projectGit:changed', wrapped);
  },
  getSessionImage: (id: string, assetId: string) => call<string | null>('sessions:image', { id, assetId }),
  getImageStorage: () => call<ImageStorageInfo>('sessions:imageStorage'),
  clearImageStorage: (mode: ImageStorageClearMode) => call<ImageStorageClearResult>('sessions:clearImageStorage', { mode }),
    getSession: (id: string, options?: { from?: number; before?: number; after?: number; limit?: number; actions?: boolean }) =>
    call<SessionDetail>('sessions:events', { id, ...options }),
  stopSessionTurn: (id: string, expectedTurnId: string, expectedConversationId?: string | null) =>
    call<SessionControlsView>('sessions:stopTurn', { id, expectedTurnId, ...(expectedConversationId ? { expectedConversationId } : {}) }),
  releaseSessionFinish: (id: string, expectedTurnId: string) => call<SessionControlsView>('sessions:releaseFinish', { id, expectedTurnId }),
  generateFinishGoal: (id: string, expectedTurnId: string) => call<string>('sessions:generateFinishGoal', { id, expectedTurnId }),
  getChatModels: () => call<ChatModelCatalog>('chatModels:get'),
  browserPreferences: (patch: Partial<BrowserPreferences> = {}) => call<BrowserPreferences>('browser:preferences', patch),
  companionDiagnostics: () => call<CompanionDiagnostics | null>('bridge:diagnostics'),
  requestChatModels: () => call<ChatModelCatalog>('chatModels:request'),
  onToolApprovalNotice: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('setup:toolApprovalNotice', wrapped);
    return () => ipcRenderer.removeListener('setup:toolApprovalNotice', wrapped);
  },
  onChatModelsChanged: (listener: (catalog: ChatModelCatalog) => void): (() => void) => {
    const wrapped = (_event: unknown, catalog: ChatModelCatalog): void => listener(catalog);
    ipcRenderer.on('chatModels:changed', wrapped);
    return () => ipcRenderer.removeListener('chatModels:changed', wrapped);
  },
  getSessionControls: (id: string) => call<SessionControlsView>('sessions:controls', { id }),
  resumeAutomaticSends: () => call<boolean>('automation:resumeNow'),
  answerUserRequest: (id: string, requestId: string, answer: 'done' | 'skipped') =>
    call<NonNullable<SessionControlsView['userRequests']>>('sessions:answerUserRequest', { id, requestId, answer }),
  cancelRecovery: (id: string) => call<boolean>('sessions:cancelRecovery', { id }),
  pickupNow: (id: string, shown: { next: 'queue' | 'goal' | 'loop' | 'continue'; stoppedAt: number }) =>
    call<{ ok: true; did: 'queued' | 'retrying' } | { ok: false; code: 'no-chat' | 'history-limit' | 'nothing-waiting' | 'changed' | 'not-sent' | 'not-started' }>('sessions:pickupNow', { id, ...shown }),
  setSessionAutomation: (id: string, automation: SessionControlsView['automation'], afterTurn?: boolean) => call<SessionControlsView>('sessions:automation', { id, automation, afterTurn }),
  setSessionObjective: (id: string, text: string, mode: 'goal' | 'loop') => call<SessionControlsView>('sessions:objective', { id, text, mode }),
  compactSession: (id: string) => call<SessionControlsView>('sessions:compact', { id }),
  resumeFromHandoff: (id: string, handoffId: string, ticket?: { token: string; openedAt: number; from: string }) => call<SessionControlsView>('sessions:resumeFromHandoff', { id, handoffId, ...(ticket ? { ticket } : {}) }),
  /** Continue a chat that belongs to another ChatGPT account in a new chat of the current one. */
  continueWaitingChat: (id: string) => call<SessionControlsView>('sessions:continueWaiting', { id }),
  migrateSessionAccount: (id: string) => call<SessionControlsView>('sessions:migrateAccount', { id }),
  cancelSessionCompaction: (id: string) => call<SessionControlsView>('sessions:cancelCompaction', { id }),
  retrySessionResume: (id: string) => call<SessionControlsView>('sessions:retryResume', { id }),
  draftTaskPlan: (text: string, backend: 'api' | 'chatgpt', requestId?: string) => call<string[]>('sessions:plan', { text, backend, requestId }),
  sendInput: (input: InputArgs) => call<InputEntry>('sessions:send', input),
  retryInputBrowser: (id: string) => call<InputEntry | null>('sessions:retryBrowser', { id }),
  listInputs: () => call<InputEntry[]>('sessions:outbox'),
  listPausedHelpers: () => call<Array<{ id: string; sourceSessionId: string }>>('sessions:pausedHelpers'),
  runningTools: (conversationIds: string[]) => call<RunningToolActivity[]>('sessions:runningTools', { conversationIds }),
  turnTraces: (id: string, turnIds: string[]) => call<Record<string, TurnTrace>>('sessions:traces', { id, turnIds }),
  runningProcesses: (sessionId: string) => call<RunningExecProcess[]>('sessions:runningProcesses', { sessionId }),
  stopProcess: (sessionId: string, processId: number, incarnation: number) =>
    call<boolean>('sessions:stopProcess', { sessionId, processId, incarnation }),
  onBackgroundProcessesChanged: (listener: () => void): (() => void) => {
    const wrapped = (): void => listener();
    ipcRenderer.on('sessions:backgroundExecChanged', wrapped);
    return () => ipcRenderer.removeListener('sessions:backgroundExecChanged', wrapped);
  },
  retryHelper: (id: string, sourceSessionId: string) => call<boolean>('sessions:retryHelper', { id, sourceSessionId }),
  editQueuedInput: (id: string, text: string, afterTurn?: boolean) => call<boolean>('sessions:editInput', { id, text, afterTurn }),
  sendQueuedInputNow: (id: string) => call<boolean>('sessions:sendQueuedNow', { id }),
  retryQueuedPickup: (id: string) => call<boolean>('sessions:retryPickup', { id }),
  reorderQueuedInputs: (sessionId: string, ids: string[]) => call<boolean>('sessions:reorderInputs', { sessionId, ids }),
  cancelInput: (id: string) => call<boolean>('sessions:cancelInput', { id }),
  setInputAutomation: (id: string, mode: 'off' | 'goal' | 'loop', loopAfterTurn?: boolean) => call<boolean>('sessions:inputAutomation', { id, mode, loopAfterTurn }),
  setZoom: (factor: number) => call<number>('window:zoom', { factor }),
  getZoom: () => call<number>('window:getZoom'),
  openSessionChat: (id: string) => call<boolean>('sessions:openChat', { id }),
  /** ChatGPT's tool approval card in this chat's page, as the app may show it (2.1.38). */
  approvalCard: (id: string) => call<ApprovalCardView | null>('sessions:approvalCard', { id }),
  approvalCards: (id: string) => call<ApprovalCardView[]>('sessions:approvalCards', { id }),
  unattributedApprovalCards: () => call<Array<{ conversationId: string; cards: ApprovalCardView[] }>>('sessions:unattributedApprovalCards'),
  denyUnattributedApproval: (conversationId: string, cardId: string) =>
    call<{ ok: true } | { ok: false; error: string }>('sessions:denyUnattributedApproval', { conversationId, cardId }),
  approvalExactRules: () => call<import('../main/approval-exact-rules.js').ApprovalExactRule[]>('sessions:approvalExactRules'),
  createExactApprovalRule: (id:string,cardId:string) => call<import('../main/approval-exact-rules.js').ApprovalExactRule>('sessions:createExactRule',{id,cardId}),
  revokeExactApprovalRule: (id:string) => call<boolean>('sessions:revokeExactRule',{id}),
  approvalBatchCount: (originSessionId?:string) => call<number>('sessions:approvalBatchCount',originSessionId?{originSessionId}:{}),
  approveSafeBatch: (originSessionId?:string) => call<{approved:number;excluded:number}>('sessions:approveSafeBatch',originSessionId?{originSessionId}:{}),
  approvalAllCount: (originSessionId?:string) => call<number>('sessions:approvalAllCount',originSessionId?{originSessionId}:{}),
  approveAllCeo: (originSessionId?:string) => call<{approved:number;excluded:number}>('sessions:approveAllCeo',originSessionId?{originSessionId}:{}),
  approvalBlanket: (id: string) => call<ApprovalBlanketGrant | null>('sessions:approvalBlanket', { id }),
  approvalBlanketDiagnosis: (id: string, cardId: string) => call<import('../main/approval-blanket.js').ApprovalBlanketDiagnosis | null>(
    'sessions:approvalBlanketDiagnosis', { id, cardId }),
  approvalBlankets: (id: string) => call<ApprovalBlanketGrant[]>('sessions:approvalBlankets', { id }),
  grantApprovalBlanket: (id: string, scope: ApprovalBlanketScope, persistent = false) => call<{ ok: true; grant: ApprovalBlanketGrant } | { ok: false; error: string }>('sessions:grantApprovalBlanket', { id, scope, persistent }),
  revokeApprovalBlanket: (id: string, grantId: string) => call<boolean>('sessions:revokeApprovalBlanket', { id, grantId }),
  /** The person's answer to that exact card; the page presses it only if the card still stands. */
  answerApproval: (id: string, cardId: string, choice: 'allow' | 'deny') =>
    call<{ ok: true } | { ok: false; error: string }>('sessions:answerApproval', { id, cardId, choice }),
  followSessionTab: (id: string | null) => call<boolean>('sessions:followTab', { id }),
  // Stops a chat this app cannot stop in the page: every tool call it has already been proved
  // to own is refused until it is released. Returns the whole blocked set, so one press
  // repaints without a second read.
  setSessionBlocked: (id: string, blocked: boolean) => call<string[]>('sessions:block', { id, blocked }),
  setSessionTrusted: (id: string, expectedConversationId: string, trusted: boolean) =>
    call<string[]>('sessions:trust', { id, expectedConversationId, trusted }),
  deleteSession: (id: string) => call<boolean>('sessions:delete', { id }),
  archiveSession: (id: string, archived: boolean) => call<SessionSummary>('sessions:archive', { id, archived }),
  setSessionPins: (ids: string[]) => call<boolean>('sessions:setPins', { ids }),
  /** Chats matching every word of `query`, by title first, then by what was said in them. */
  searchSessions: (query: string) => call<SessionSearchReply>('sessions:search', { query }),
  locateSearchMatch: (id: string, query: string) => call<SessionSearchLocation | null>('sessions:locate-match', { id, query }),
  locateMessage: (id: string, messageId: string) => call<SessionSearchLocation | null>('sessions:locate-message', { id, messageId }),
  listBookmarks: (id: string) => call<SessionBookmark[]>('sessions:bookmarks', { id }),
  setBookmark: (id: string, messageId: string, excerpt: string, messageTime: number, on: boolean) =>
    call<SessionBookmark[]>('sessions:bookmark', { id, messageId, excerpt, messageTime, on }),
  findInChat: (id: string, query: string) => call<SessionSearchLocation[]>('sessions:find', { id, query }),
  /** The chat's own name in the app; null clears it and ChatGPT's title shows again. */
  renameSession: (id: string, title: string | null) => call<boolean>('sessions:rename', { id, title }),
  getHandoff: (id: string, handoffId?: string) => call<Handoff | null>('handoff:get', { id, handoffId }),

  unpairExtension: () => call<AppState>('bridge:unpair'),
  downloadExtension: () => call<boolean>('bridge:downloadExtension'),
  // The renderer can ask where the extension is and ask for it to be opened, but the
  // path it gets back is only ever displayed: the open happens in the main process
  // against a folder the renderer never chose.
  extensionPath: () => call<string | null>('bridge:extensionPath'),
  openExtensionFolder: () => call<string>('bridge:openExtensionFolder'),

  getSwarm: () => call<SwarmState>('swarm:get'),
  archiveAllWorkers: (sessionId: string) => call<import('../main/worker-cleanup.js').WorkerCleanupReport>('swarm:archiveAll', { sessionId }),
  archiveFinishedWorkers: () => call<import('../main/worker-auto-archive.js').FinishedWorkerArchiveReport>('swarm:archiveFinished'),
  resetSwarm: () => call<SwarmState>('swarm:reset'),
  // Clearing the prime ends the run; clearing a worker frees that slot. Which of the two
  // happened comes back in the result — the renderer does not decide it.
  clearAgent: (id: string, runId?: string) => call<ClearAgentResult>('swarm:clearAgent', { id, runId }),
  /** Review only. Scans retained broker-owned checkouts on demand, never at app startup. */
  listWorktreeCleanupOffers: () => call<WorkerWorktreeCleanupOffer[]>('swarm:worktreeCleanupList'),
  /** Main process asks the user for explicit approval before discarding checkout files. */
  removeWorktreeCleanupOffer: (runId: string, agentId: string) =>
    call<WorkerWorktreeCleanupResult>('swarm:worktreeCleanupRemove', { runId, agentId }),

  onStateChanged: (listener: (state: AppState) => void): (() => void) => {
    const wrapped = (_event: unknown, state: AppState): void => listener(state);
    ipcRenderer.on('state:changed', wrapped);
    return () => ipcRenderer.removeListener('state:changed', wrapped);
  },
  onLogEntry: (listener: (entry: LogEntry) => void): (() => void) => {
    const wrapped = (_event: unknown, entry: LogEntry): void => listener(entry);
    ipcRenderer.on('log:entry', wrapped);
    return () => ipcRenderer.removeListener('log:entry', wrapped);
  },
  /** `change` names changed transcript owners; without it only catalog/controls changed. */
  onSessionChanged: (listener: (change?: SessionChange) => void): (() => void) => {
    const wrapped = (_event: unknown, change?: SessionChange): void => listener(change);
    ipcRenderer.on('session:changed', wrapped);
    return () => ipcRenderer.removeListener('session:changed', wrapped);
  },
  /** #1802: the main process decided a sound plays now. */
  onSoundCue: (listener: (kind: SoundCue) => void): (() => void) => {
    const wrapped = (_event: unknown, kind: SoundCue): void => listener(kind);
    ipcRenderer.on('sound:cue', wrapped);
    // From now on a cue reaches this page; until then main does not count one as played.
    ipcRenderer.send('sound:ready');
    return () => ipcRenderer.removeListener('sound:cue', wrapped);
  },
  onWriteSession: (listener: (id: string) => void): (() => void) => {
    const wrapped = (_event: unknown, id: string): void => listener(id);
    ipcRenderer.on('session:write', wrapped);
    return () => ipcRenderer.removeListener('session:write', wrapped);
  },
  onTaskProgress: (listener: (progress: TaskProgress) => void): (() => void) => {
    const wrapped = (_event: unknown, progress: TaskProgress): void => listener(progress);
    ipcRenderer.on('task:progress', wrapped);
    return () => ipcRenderer.removeListener('task:progress', wrapped);
  },
  cancelTaskRequest: (requestId: string) => call<boolean>('tasks:cancel', { requestId }),
  draftGoalOpening: (text: string, mode: 'goal' | 'loop', requestId: string) =>
    call<{ reply: string; model: string }>('sessions:goalOpening', { text, mode, requestId }),
  onSwarmChanged: (listener: (state: SwarmState) => void): (() => void) => {
    const wrapped = (_event: unknown, state: SwarmState): void => listener(state);
    ipcRenderer.on('swarm:changed', wrapped);
    return () => ipcRenderer.removeListener('swarm:changed', wrapped);
  }
};

export type AppApi = typeof api;

contextBridge.exposeInMainWorld('api', api);
