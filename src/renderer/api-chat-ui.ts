import { askConfirm } from './ask-dialog.js';
/**
 * Chat Marks API chats in the normal chat screen. An API chat is an ordinary session: the
 * sidebar lists it and the timeline paints its events. This module owns only what differs:
 * New chat's CLIProxy item, sending and stopping through the executor instead of the ChatGPT
 * outbox, the chat's own model and effort, and hiding the ChatGPT-only controls (`is-api-chat`
 * on the chat panel, styled in settings.css). D4 adds the chat's approval mode and the card that
 * answers a paused edit or command (main owns the pending call; this only shows and answers it).
 * Engines: the New chat and project menu items come from main's engine registry: every enabled,
 * not hidden engine, an unavailable one disabled with its reason. The chat's own engine names the
 * header and chooses which model list to load. A Claude Code chat whose hand-over terminal is still
 * attached offers "Close the terminal and continue here" instead of only refusing the send.
 */
import type { AppApi } from '../preload/index.js';
import { isApiConversationId, API_CHAT_APPROVAL_MODES, API_CHAT_EFFORTS, CODEX_PERMISSION_MODES, type ApiChatApprovalDecision, type ApiChatApprovalMode, type ApiChatEffort, type ApiChatModel, type ApiChatView, type CodexPermissionMode } from '../shared/api-chat.js';
import {
  AGENT_ENGINE_IDS, AGENT_ENGINE_LABELS, AGENT_ENGINE_ROUTES, DEFAULT_AGENT_ENGINE, DEFAULT_AGENT_ENGINE_ROUTE, ENGINE_TERMINAL_OPEN_ELSEWHERE, ENGINE_TERMINAL_OPEN_IN_APP,
  ROUTED_AGENT_ENGINES, type AgentEngineId, type AgentEngineInfo, type AgentEngineRoute, type AgentEngineTerminalMode
} from '../shared/agent-engine.js';
import { setIcon, toast } from './dom.js';
import { chatTypeIcon, chatTypeMark, chatTypeOf } from './chat-types.js';
import { t, ui, onLanguageChange } from './i18n.js';
import { marksAiError } from './marksai-errors.js';
import type { MixedRuntimeView, MixedSwitchResult } from '../shared/mixed-runtime.js';
import { MIXED_DEFAULT_ORDER, type MixedModeChat, type MixedModeEngine, type MixedModeStep } from '../shared/mixed-mode.js';
import type { RowMenuItem } from './row-menu.js';
import { createSlashMenu } from './slash-menu.js';
import { isSlashCommandText } from '../shared/slash-commands.js';
import type { AutomationView } from '../shared/cli-automation.js';
import { LOCAL_LLM_MODELS } from '../shared/local-llm.js';
import type { MarksLlmState } from '../main/marksllm-runtime.js';

export interface ApiChatUiHooks {
  showTab(name: string): void;
  workspace(): string | null;
  /** The chat the timeline shows, or null for a new chat. */
  selectedChat?(): { id: string; conversationId: string | null; engine?: AgentEngineId } | null;
  /** Shows that session in the normal chat view. */
  selectChat?(id: string): void | Promise<void>;
  /** Shows that module terminal (an engine chat's live or hand-over terminal), by its id. */
  openCliSession?(id: string): void | Promise<void>;
}

export interface ApiChatUi {
  /** New chat's menu items: one per offered engine (`new-chat-engine-<id>`), unavailable ones disabled. */
  newChatItems(): RowMenuItem[];
  /** A project's menu items: a chat of each offered engine that belongs to that project. */
  projectChatItems(projectId: string): RowMenuItem[];
  /** Follows the selected chat: called whenever the chat list or selection repaints. */
  sync(): void;
  create(projectId?: string | null, engine?: AgentEngineId): Promise<string | null>;
  refresh(): Promise<void>;
}

/** The menu wording of each engine. */
const ENGINE_MENU: Readonly<Record<AgentEngineId, { title(): string; project(): string }>> = {
  cliproxy: { title: () => t('Chat with CLIProxy'), project: () => t('New CLIProxy chat in this project') },
  marksai: { title: () => t('Chat with MarksAI'), project: () => t('New MarksAI chat in this project') },
  opencode: { title: () => t('Chat with {0}', [AGENT_ENGINE_LABELS.opencode]), project: () => t('New {0} chat in this project', [AGENT_ENGINE_LABELS.opencode]) },
  markscode: { title: () => t('Chat with {0}', [AGENT_ENGINE_LABELS.markscode]), project: () => t('New {0} chat in this project', [AGENT_ENGINE_LABELS.markscode]) },
  codex: { title: () => t('Chat with {0}', [AGENT_ENGINE_LABELS.codex]), project: () => t('New {0} chat in this project', [AGENT_ENGINE_LABELS.codex]) },
  claude: { title: () => t('Chat with {0}', [AGENT_ENGINE_LABELS.claude]), project: () => t('New {0} chat in this project', [AGENT_ENGINE_LABELS.claude]) },
  marksllm: { title: () => t('New local model chat'), project: () => t('New local model chat in this project') }
};

/** MarksLLM is introduced by the server branch. Keep the menu tolerant of either merge order. */
const LOCAL_ENGINE = 'marksllm';
const isLocalEngine = (engine: unknown): boolean => engine === LOCAL_ENGINE;
const LOCAL_USE_NOTICE = 'Local models are initially suitable for summarizing and classifying. They are not recommended for heavy programming.';
const LOCAL_CONSENT_NOTICE = 'Models run on this computer and use its RAM and VRAM. Select a locally installed model explicitly. No model will be downloaded automatically.';

/**
 * A model as the list and the header show it: the engine's own label with the exact id
 * (`GPT-6.1-Sol (gpt-6.1-sol)`), or a label that already carries it (`opus (claude-opus-5-5)`).
 */
export function modelText(item: Pick<ApiChatModel, 'id' | 'label'>): string {
  const label = item.label?.trim();
  if (!label || label === item.id) return item.id;
  return label.includes(item.id) ? label : `${label} (${item.id})`;
}

/** The route as the chat header says it (Codex and Claude Code chats). */
const routeShort = (route: AgentEngineRoute): string => route === 'router' ? t('via Claude Code Router') : t('direct');
/** The route as its choice and the model list's group say it. */
const routeLong = (route: AgentEngineRoute): string => route === 'router' ? t('Via Claude Code Router') : t('CLI account (direct)');

/** New chat's engine item ids: their own namespace, never a terminal module's (`new-terminal-<id>`). */
export const engineMenuAction = (id: AgentEngineId): string => `new-chat-engine-${id}`;

export interface OfferedEngine { id: AgentEngineId; available: boolean; detail: string; router?: boolean }

/**
 * The engines New chat lists, in the registry's fixed order: every one whose module is enabled
 * (or that is available), except the hidden ones. An unavailable one keeps its reason.
 */
export function offeredEngines(list: unknown): OfferedEngine[] {
  if (!Array.isArray(list)) return [];
  const byId = new Map<AgentEngineId, OfferedEngine>();
  for (const item of list as Partial<AgentEngineInfo>[]) {
    if (!item || typeof item.id !== 'string' || (!(AGENT_ENGINE_IDS as readonly string[]).includes(item.id) && !isLocalEngine(item.id)) || item.hidden === true) continue;
    const available = item.available === true;
    // A local provider remains discoverable while off, with the registry's disabled reason.
    if (!available && item.enabled !== true && !isLocalEngine(item.id)) continue;
    byId.set(item.id, { id: item.id, available, detail: typeof item.detail === 'string' ? item.detail.slice(0, 200) : '', ...(item.router === true ? { router: true } : {}) });
  }
  return [...AGENT_ENGINE_IDS, ...(AGENT_ENGINE_IDS as readonly string[]).includes(LOCAL_ENGINE) ? [] : [LOCAL_ENGINE as AgentEngineId]].flatMap(id => byId.get(id) ?? []);
}

/** An engine listed but not usable now: a disabled item that says why (main's redacted, short detail). */
const unavailable = (detail: string): Pick<RowMenuItem, 'disabled' | 'detail' | 'title'> => {
  const reason = (): string => detail ? t(detail) : t('Not available right now');
  return { disabled: true, detail: reason, title: reason };
};

export function createApiChatUi(api: AppApi, hooks: ApiChatUiHooks, onAvailability: () => void = () => undefined): ApiChatUi {
  const host = document.querySelector<HTMLElement>('[data-panel="chat"]') ?? document.body;
  const composer = document.getElementById('composer') as HTMLFormElement | null;
  const input = document.getElementById('chatInput') as HTMLTextAreaElement | null;
  const send = document.getElementById('chatSend') as HTMLButtonElement | null;

  const controls = document.createElement('div');
  controls.className = 'api-chat-controls';
  controls.id = 'apiChatControls';
  controls.hidden = true;
  // Codex and Claude Code: the CLI's own account, or a detected Claude Code Router (main/agent-engine/router.ts).
  const route = document.createElement('select');
  route.id = 'apiChatComposerRoute';
  route.hidden = true;
  ui(route, 'aria-label', () => t('Route'));
  ui(route, 'title', () => t('Route'));
  for (const value of ['direct', 'router'] as const) {
    const option = document.createElement('option');
    option.value = value;
    ui(option, 'textContent', () => routeLong(value));
    route.append(option);
  }
  const model = document.createElement('select');
  model.id = 'apiChatComposerModel';
  model.setAttribute('translate', 'no');
  ui(model, 'aria-label', () => t('CLIProxy model'));
  ui(model, 'title', () => t('CLIProxy model'));
  const localNotice = document.createElement('p');
  localNotice.id = 'apiChatLocalNotice';
  localNotice.className = 'api-chat-route-notice';
  localNotice.setAttribute('role', 'status');
  localNotice.hidden = true;
  const effort = document.createElement('select');
  effort.id = 'apiChatComposerEffort';
  ui(effort, 'aria-label', () => t('Reasoning'));
  ui(effort, 'title', () => t('Reasoning'));
  for (const [value, text] of [['', () => t('Default')], ['low', () => t('Low')], ['medium', () => t('Medium')], ['high', () => t('High')]] as const) {
    const option = document.createElement('option');
    option.value = value;
    ui(option, 'textContent', text);
    effort.append(option);
  }
  const approval = document.createElement('select');
  approval.id = 'apiChatComposerApproval';
  ui(approval, 'aria-label', () => t('Edits and commands'));
  ui(approval, 'title', () => t('Edits and commands'));
  for (const [value, text] of [['ask', () => t('Ask before edits and commands')], ['auto', () => t('Run edits and commands automatically')]] as const) {
    const option = document.createElement('option');
    option.value = value;
    ui(option, 'textContent', text);
    approval.append(option);
  }
  const claudeNativeLoop = document.createElement('button');
  claudeNativeLoop.id = 'apiChatClaudeNativeLoop';
  claudeNativeLoop.type = 'button';
  claudeNativeLoop.className = 'btn';
  claudeNativeLoop.hidden = true;
  claudeNativeLoop.setAttribute('aria-pressed', 'false');
  ui(claudeNativeLoop, 'title', () => t('Claude native /loop runs scheduled tasks only while Chat Marks remains open. It can consume usage. This is separate from Chat Marks Goal/Loop.'));
  // Engines with a terminal: Codex and OpenCode attach their TUI live to the same session,
  // Claude Code hands its session over. One button; its wording and whether it waits for the turn follow the mode.
  const terminal = document.createElement('button');
  terminal.type = 'button';
  terminal.id = 'apiChatTerminal';
  terminal.className = 'btn api-chat-terminal';
  terminal.hidden = true;
  ui(terminal, 'textContent', () => t('Open in terminal'));
  terminal.addEventListener('click', () => void openTerminal());
  const claudeLogin = document.createElement('button');
  claudeLogin.type = 'button';
  claudeLogin.id = 'apiChatDirectLogin';
  claudeLogin.className = 'btn';
  ui(claudeLogin, 'textContent', () => t('Sign in'));
  claudeLogin.addEventListener('click', () => void (async () => {
    const engine = engineOf();
    if (engine !== 'claude' && engine !== 'codex') return;
    const result = await api.cliCreateSession(engine, hooks.workspace(), engine === 'claude' ? 'claude-login' : 'codex-login');
    if (!result.ok) { toast(t(result.error)); return; }
    await hooks.openCliSession?.(result.data.id);
  })());
  const directAccountStatus = document.createElement('span');
  directAccountStatus.id = 'apiChatDirectAccountStatus';
  directAccountStatus.setAttribute('role', 'status');
  let accountPolledAt = 0;
  let accountPending = false;
  // The composer row has room for one account action: Sign in, only while signed out. Status, Sign in
  // again and Sign out live in Settings > Modules; shown here they overlapped the route and model.
  let accountSignedIn: boolean | null = null;
  const paintAccount = (shown: boolean): void => {
    claudeLogin.hidden = !shown || accountSignedIn !== false;
    directAccountStatus.hidden = true;
    directLoginAgain.hidden = true;
    directLogout.hidden = true;
  };
  async function refreshDirectAccount(): Promise<void> {
    const engine = engineOf();
    if (engine !== 'claude' && engine !== 'codex') return;
    if (typeof api.cliDirectAccount !== 'function') return;
    if (accountPending || Date.now() - accountPolledAt < 5_000) return;
    accountPending = true;
    accountPolledAt = Date.now();
    try {
      const result = await api.cliDirectAccount(engine).catch(() => null);
      accountSignedIn = result?.ok && result.data ? result.data.signedIn : null;
      directAccountStatus.textContent = result?.ok && result.data
        ? t(result.data.signedIn ? 'Direct account connected' : 'Direct account not signed in')
        : t('Account status unavailable');
      claudeLogin.title = directAccountStatus.textContent;
      paintAccount(engineOf() === engine && !claudeLogin.dataset.offRoute);
    } finally { accountPending = false; }
  }
  const directLoginAgain = document.createElement('button');
  directLoginAgain.type = 'button';
  ui(directLoginAgain, 'textContent', () => t('Sign in again'));
  directLoginAgain.addEventListener('click', () => void (async () => {
    const engine = engineOf();
    if (engine !== 'claude' && engine !== 'codex') return;
    const result = await api.cliCreateSession(engine, hooks.workspace(), engine === 'claude' ? 'claude-login' : 'codex-login');
    if (result.ok) await hooks.openCliSession?.(result.data.id); else toast(t(result.error));
  })());
  const directLogout = document.createElement('button');
  directLogout.type = 'button';
  ui(directLogout, 'textContent', () => t('Sign out'));
  directLogout.addEventListener('click', () => void (async () => {
    const engine = engineOf();
    if ((engine !== 'claude' && engine !== 'codex') || !await askConfirm(t('Confirm'), t('Sign out of the direct CLI account?'))) return;
    const result = await api.cliCreateSession(engine, null, engine === 'claude' ? 'claude-logout' : 'codex-logout');
    if (result.ok) await hooks.openCliSession?.(result.data.id); else toast(t(result.error));
  })());
  // A chat on "Via Claude Code Router" whose router is configured but not installed or not running,
  // or a Codex chat whose own local openai_base_url proxy is not running: a row of the composer
  // dock (above the composer), like the approval card.
  const routeNotice = document.createElement('p');
  routeNotice.id = 'apiChatRouteNotice';
  routeNotice.className = 'api-chat-route-notice';
  routeNotice.setAttribute('role', 'status');
  routeNotice.hidden = true;
  controls.append(route, model, effort, approval, claudeNativeLoop, terminal, claudeLogin, directAccountStatus, directLoginAgain, directLogout);

  // The paused call of the running turn: tool, readable arguments and the three answers.
  const card = document.createElement('section');
  card.className = 'api-chat-approval';
  card.id = 'apiChatApproval';
  card.hidden = true;
  card.setAttribute('role', 'alertdialog');
  ui(card, 'aria-label', () => t('Approve this action?'));
  const cardTitle = document.createElement('strong');
  const cardTool = document.createElement('code');
  cardTool.setAttribute('translate', 'no');
  const cardSummary = document.createElement('pre');
  cardSummary.setAttribute('translate', 'no');
  const cardFiles = document.createElement('ul');
  cardFiles.setAttribute('translate', 'no');
  const actions = document.createElement('div');
  actions.className = 'api-chat-approval-actions';
  const answer = (decision: ApiChatApprovalDecision, text: () => string, primary = false): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.decision = decision;
    if (primary) button.className = 'primary';
    ui(button, 'textContent', text);
    button.addEventListener('click', () => void decide(decision));
    return button;
  };
  const alwaysAnswer = answer('always', () => t('Approve and don\'t ask again in this chat'));
  const prefixAnswer = answer('prefix', () => t('Approve this command family for the session'));
  const denyAnswer = answer('deny', () => t('Deny'));
  const suspiciousConfirm = document.createElement('button');
  suspiciousConfirm.id = 'apiChatSuspiciousConfirm';
  suspiciousConfirm.type = 'button';
  suspiciousConfirm.className = 'primary';
  ui(suspiciousConfirm, 'textContent', () => t('Approve (I confirm it is suspicious)'));
  suspiciousConfirm.hidden = true;
  alwaysAnswer.addEventListener('click', event => { if (engineOf() === 'claude') { event.stopImmediatePropagation(); event.preventDefault(); } }, { capture: true });
  actions.append(answer('approve', () => t('Approve'), true), denyAnswer, alwaysAnswer, prefixAnswer, suspiciousConfirm);
  const revokePrefixes = document.createElement('button');
  revokePrefixes.id = 'apiChatRevokeCodexPrefixes';
  revokePrefixes.type = 'button';
  revokePrefixes.className = 'btn';
  ui(revokePrefixes, 'textContent', () => t('Revoke command permissions for this session'));
  revokePrefixes.hidden = true;
  controls.append(revokePrefixes);
  // A send refused because the chat's hand-over terminal is attached: the explicit way back.
  const takeBack = document.createElement('section');
  takeBack.className = 'api-chat-approval api-chat-take-back';
  takeBack.id = 'apiChatTakeBack';
  takeBack.hidden = true;
  takeBack.setAttribute('role', 'alertdialog');
  const takeBackText = document.createElement('p');
  takeBackText.className = 'api-chat-take-back-text';
  const takeBackActions = document.createElement('div');
  takeBackActions.className = 'api-chat-approval-actions';
  const takeBackConfirm = document.createElement('button');
  takeBackConfirm.type = 'button';
  takeBackConfirm.className = 'primary';
  takeBackConfirm.id = 'apiChatTakeBackConfirm';
  ui(takeBackConfirm, 'textContent', () => t('Close the terminal and continue here'));
  const takeBackCancel = document.createElement('button');
  takeBackCancel.type = 'button';
  ui(takeBackCancel, 'textContent', () => t('Cancel'));
  takeBackActions.append(takeBackConfirm, takeBackCancel);
  takeBack.append(takeBackText, takeBackActions);
  ui(takeBack, 'aria-label', () => t('Close the terminal and continue here'));
  const head = document.createElement('div');
  head.className = 'api-chat-approval-head';
  head.append(cardTitle, cardTool);
  card.append(head, cardSummary, cardFiles, actions);
  ui(cardTitle, 'textContent', () => t('Approve this action?'));
  // Goal / Loop / Schedule of this chat (main/api-chat/automation.ts): kind and progress, state, next run, pause/resume and stop.
  const automationBar = document.createElement('div');
  automationBar.id = 'apiChatAutomation';
  automationBar.className = 'api-chat-automation';
  automationBar.hidden = true;
  const automationText = document.createElement('span');
  automationText.className = 'api-chat-automation-text';
  const automationToggle = document.createElement('button');
  automationToggle.type = 'button';
  automationToggle.className = 'btn';
  const automationStop = document.createElement('button');
  automationStop.type = 'button';
  automationStop.className = 'btn';
  ui(automationStop, 'textContent', () => t('Stop'));
  automationBar.append(automationText, automationToggle, automationStop);
  const automationHead = document.querySelector('.is-session .chat-head');
  if (automationHead) automationHead.append(automationBar);
  else if (composer) composer.before(automationBar);

  const AUTOMATION_KIND = { goal: () => t('Goal'), loop: () => t('Loop'), schedule: () => t('Schedule') } as const;
  const AUTOMATION_STATE = { active: () => t('Running'), paused: () => t('Paused'), done: () => t('Done'), stopped: () => t('Stopped') } as const;
  function paintAutomation(): void {
    const current = shownFor ? automation : null;
    automationBar.hidden = !current;
    if (!current) return;
    const live = current.status === 'active' || current.status === 'paused';
    const parts = [`${AUTOMATION_KIND[current.kind]()} ${Math.min(current.turns, current.maxTurns)}/${current.maxTurns}`, AUTOMATION_STATE[current.status]()];
    if (live && current.nextRunAt) parts.push(t('Next: {0}', [new Date(current.nextRunAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })]));
    if (current.queued) parts.push(t('{0} queued', [String(current.queued)]));
    if (!live && current.reason) parts.push(t(current.reason));
    else if (current.status === 'paused' && current.reason) parts.push(t(current.reason));
    automationText.textContent = parts.join(' · ');
    automationText.title = current.preview;
    automationToggle.hidden = !live;
    automationStop.hidden = !live;
    ui(automationToggle, 'textContent', () => current.status === 'paused' ? t('Resume') : t('Pause'));
  }
  async function automationOp(op: 'pause' | 'resume' | 'stop'): Promise<void> {
    const id = shownFor;
    if (!id) return;
    const reply = await api.apiChatAutomation(id, op).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
    if (!reply.ok) { toast(t(reply.error)); return; }
    automation = reply.data;
    paintAutomation();
  }
  automationToggle.addEventListener('click', () => void automationOp(automation?.status === 'paused' ? 'resume' : 'pause'));
  automationStop.addEventListener('click', () => void automationOp('stop'));

  // A row of the composer dock, like the queue and plan rows: directly above the composer.
  const dockBody = document.querySelector('#composerDock .composer-dock-body');
  if (dockBody) dockBody.append(card, takeBack, routeNotice, localNotice);
  else if (composer) composer.before(card, takeBack, routeNotice, localNotice);
  else host.append(card, takeBack, routeNotice, localNotice);
  const modelMenu = document.getElementById('modelMenu');
  if (modelMenu?.parentElement) modelMenu.before(controls);
  else composer?.querySelector('.composer-toolbar')?.append(controls);

  const label = document.createElement('span');
  label.className = 'api-chat-label';
  label.id = 'apiChatLabel';
  label.hidden = true;
  label.setAttribute('translate', 'no');
  // The engine's type icon, then its name and the model; the name stays the label's text.
  const labelIcon = chatTypeMark(DEFAULT_AGENT_ENGINE, 'api-chat-label-icon');
  const labelText = document.createElement('span');
  label.append(labelIcon, labelText);
  // The chat's header names its provider and model, where a ChatGPT chat shows its project.
  const chatHead = document.querySelector('.is-session .chat-head');
  const anchor = chatHead?.querySelector('#chatProjectContext') ?? chatHead?.querySelector('#chatTitle');
  if (anchor) anchor.after(label); else chatHead?.prepend(label);
  // An opened ChatGPT chat shows its own type icon before its title (an API chat's is in the label).
  const nativeMark = chatTypeMark('chatgpt', 'chat-head-type');
  nativeMark.hidden = true;
  chatHead?.querySelector('#chatTitle')?.before(nativeMark);

  /** Sessions this window created before the chat list carried their summary. */
  const created = new Set<string>();
  let engines: OfferedEngine[] = [];
  /** The message a refused send left, while the take-back offer shows for that chat. */
  let offer: { sessionId: string; text: string; elsewhere: boolean } | null = null;
  /** Engines whose chats can open a terminal, as main's registry reports them. */
  let terminalEngines = new Map<AgentEngineId, AgentEngineTerminalMode>();
  let shownFor: string | null = null;
  let view: ApiChatView | null = null;
  let slashList: ReturnType<typeof createSlashMenu> | null = null;
  let automation: AutomationView | null = null;
  /** Chat catalogs loaded once per engine and route (`codex:direct`, `cliproxy`), for owner and mixed steps. */
  const modelsBy = new Map<string, ApiChatModel[]>();
  const modelsLoading = new Set<string>();
  const modelsUnavailable = new Set<string>();
  // Before the chat's view answers, the engine the chat list projected for it.
  const engineOf = (): AgentEngineId => view?.engine ?? (shownFor ? hooks.selectedChat?.()?.engine : undefined) ?? DEFAULT_AGENT_ENGINE;
  /** The chat's route; null for an engine without routes. */
  const routeOfChat = (): AgentEngineRoute | null => ROUTED_AGENT_ENGINES.has(engineOf()) ? view?.route ?? DEFAULT_AGENT_ENGINE_ROUTE : null;
  const modelsKey = (engine: AgentEngineId, chosen: AgentEngineRoute | null): string => chosen ? `${engine}:${chosen}` : engine;
  /** Explicit per-chat local selection. The server owns the final allowlist and admission. */
  function chooseLocalModel(models: ApiChatModel[], state: MarksLlmState): Promise<string | null> {
    return new Promise(resolve => {
      type LocalChoice = ApiChatModel & { role?: string; fit?: string };
      const roleText: Record<string, string> = {
        general: 'General conversation', chat: 'General conversation', conversation: 'General conversation',
        programmer: 'Programmer', coding: 'Programmer', reviewer: 'Reviewer',
        operator: 'CPU operator', light: 'CPU operator', reasoning: 'Reasoning alternative'
      };
      const describe = (model: LocalChoice): string => {
        const role = model.role ?? LOCAL_LLM_MODELS.find(entry => entry.id === model.id || (entry as typeof entry & { ollamaName?: string }).ollamaName === model.id)?.role;
        return role && roleText[role] ? `${modelText(model)} · ${t(roleText[role])}` : modelText(model);
      };
      const selectable = (model: LocalChoice): boolean => model.fit !== 'insufficient' && model.availability?.ok !== false;
      const dialog = document.createElement('dialog');
      dialog.className = 'plugin-dialog local-model-dialog';
      dialog.setAttribute('aria-labelledby', 'localModelChoiceTitle');
      const title = document.createElement('h2');
      title.id = 'localModelChoiceTitle';
      title.textContent = t('Choose a local model');
      const notice = document.createElement('p');
      notice.textContent = `${t(LOCAL_USE_NOTICE)} ${t(LOCAL_CONSENT_NOTICE)}`;
      const field = document.createElement('label');
      field.textContent = t('Installed local model');
      const select = document.createElement('select');
      select.id = 'localChatModelChoice';
      select.setAttribute('aria-label', t('Installed local model'));
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = t('Select a model');
      select.append(empty);
      for (const item of models) {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = `${describe(item)}${selectable(item) ? '' : ` · ${t('Not available right now')}`}`;
        option.disabled = !selectable(item);
        select.append(option);
      }
      select.value = '';
      field.append(select);
      const purpose = document.createElement('p');
      purpose.textContent = t('Use locally installed models for short summaries and classification. Performance and memory use depend on the selected model.');
      const limits = document.createElement('p');
      limits.className = 'modules-detail';
      const hardware = state.hardware?.hardware;
      const gib = (value: number | null | undefined): string => Number.isFinite(value) ? `${(value! / 1024 ** 3).toFixed(1)} GiB` : t('Unavailable');
      limits.textContent = `${t('RAM available')}: ${gib(hardware?.ramAvailableBytes)} · ${t('VRAM free')}: ${gib(hardware?.vramFreeBytes)} · ${t('Context limit')}: ${state.context ?? t('Unavailable')} · ${t('Max output tokens')}: ${state.maxTokens ?? t('Unavailable')}`;
      const actions = document.createElement('div');
      actions.className = 'plugin-dialog-actions';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = t('Cancel');
      const confirm = document.createElement('button');
      confirm.type = 'button';
      confirm.className = 'btn btn-solid';
      confirm.textContent = t('Use selected local model');
      confirm.disabled = true;
      select.addEventListener('change', () => { confirm.disabled = !models.some(item => item.id === select.value && selectable(item)); });
      cancel.addEventListener('click', () => dialog.close());
      confirm.addEventListener('click', () => {
        if (confirm.disabled) return;
        selected = select.value;
        dialog.close();
      });
      actions.append(cancel, confirm);
      dialog.append(title, notice, field, purpose, limits, actions);
      let selected: string | null = null;
      dialog.addEventListener('close', () => { dialog.remove(); resolve(selected); }, { once: true });
      document.body.append(dialog);
      dialog.showModal();
      select.focus();
    });
  }
  let busy = false;
  let answering = false;
  // Mixed mode (2.1.49.3): every chat's header offers one compact button, and the configuration
  // opens in a modal — a scrolling list of compact, collapsible steps between a sticky header and
  // a sticky footer — instead of growing inside the chat screen. The header keeps only the
  // indicator of the engine that answers this chat now. A ChatGPT web chat holds a list too.
  const chatHeadBar = document.querySelector('.is-session .chat-head');
  const mixedIndicator = document.createElement('span');
  mixedIndicator.className = 'chat-mixed-indicator';
  mixedIndicator.id = 'chatMixedIndicator';
  mixedIndicator.setAttribute('role', 'status');
  mixedIndicator.setAttribute('translate', 'no');
  mixedIndicator.hidden = true;
  const mixedButton = document.createElement('button');
  mixedButton.type = 'button';
  mixedButton.className = 'btn chat-mixed-button';
  mixedButton.id = 'chatMixedMode';
  mixedButton.setAttribute('aria-haspopup', 'dialog');
  mixedButton.hidden = true;
  chatHeadBar?.querySelector('#chatTitle')?.after(mixedIndicator, mixedButton);
  if (!mixedIndicator.isConnected) chatHeadBar?.append(mixedIndicator, mixedButton);
  /** The chat whose list the header shows: any chat, a ChatGPT web chat included. */
  let mixedFor: string | null = null;
  let mixedValue: MixedModeChat | null = null;
  let mixedRuntime: MixedRuntimeView | null = null;
  const refreshMixedRuntime = (chat: string): void => {
    void (api.apiChatMixedRuntime?.(chat) ?? Promise.resolve({ ok: true as const, data: null })).then(reply => {
      if (mixedFor === chat && reply.ok) { mixedRuntime = reply.data ?? null; renderMixed(); }
    }).catch(() => undefined);
  };
  let mixedDialog: { dialog: HTMLDialogElement; render(): void } | null = null;
  const mixedOwnerEngine = (): MixedModeEngine => shownFor ? engineOf() : 'chatgpt';
  const mixedEngineLabel = (engine: MixedModeEngine): string => engine === 'chatgpt' ? t('ChatGPT web') : isLocalEngine(engine) ? t('MarksLLM (local)') : AGENT_ENGINE_LABELS[engine];
  const mixedSwitchNotice = (runtime: MixedRuntimeView | null): string => runtime?.lastSwitch
    ? `${t('Mixed mode switched from {0} to {1}.', [
      mixedEngineLabel(runtime.lastSwitch.fromEngine as MixedModeEngine),
      mixedEngineLabel(runtime.lastSwitch.toEngine as MixedModeEngine)
    ])}${runtime.lastSwitch.trigger === 'failover' ? ` ${t('Mixed mode switched after an engine failure.')}` : ''}`
    : runtime?.lastNotice ?? '';
  const mixedCatalog = (engine: AgentEngineId, chosen: AgentEngineRoute | null): ApiChatModel[] => modelsBy.get(modelsKey(engine, chosen)) ?? [];
  const mixedSelectable = (engine: AgentEngineId, chosen: AgentEngineRoute | null): ApiChatModel[] =>
    mixedCatalog(engine, chosen).filter(item => item.modality === 'chat' && item.id.trim().toLowerCase() !== 'default');
  const stepRoute = (step: MixedModeStep): AgentEngineRoute | null => step.engine !== 'chatgpt' && ROUTED_AGENT_ENGINES.has(step.engine) ? step.route ?? DEFAULT_AGENT_ENGINE_ROUTE : null;
  const engineAvailable = (engine: MixedModeEngine): boolean => engine === 'chatgpt' || engines.some(item => item.id === engine && item.available);
  const mixedStepRouterAvailable = (step: MixedModeStep): boolean =>
    engines.some(item => item.id === step.engine && item.available && item.router === true);
  const mixedStepHasCatalogModel = (step: MixedModeStep): boolean => {
    if (step.engine === 'chatgpt') return true;
    const chosen = stepRoute(step);
    return engineAvailable(step.engine) && (chosen !== 'router' || mixedStepRouterAvailable(step)) &&
      !!step.model && step.model.trim().toLowerCase() !== 'default' && mixedSelectable(step.engine, chosen).some(item => item.id === step.model);
  };
  /** Why the list cannot be turned on yet, in words; empty when it can. */
  const mixedBlockReason = (value: MixedModeChat | null): string => {
    if (!value?.steps.length) return t('Add at least one engine to the plan.');
    for (const step of value.steps) {
      if (step.engine === 'chatgpt') continue;
      if (!engineAvailable(step.engine)) return `${mixedEngineLabel(step.engine)}: ${engines.find(item => item.id === step.engine)?.detail || t('Not installed or not enabled')}`;
      if (!mixedStepHasCatalogModel(step)) return `${mixedEngineLabel(step.engine)}: ${t('Choose a model from each observed engine catalog before enabling mixed mode.')}`;
    }
    return '';
  };
  const mixedCanEnable = (value: MixedModeChat | null): boolean => mixedBlockReason(value) === '';
  /** The default model of a step: the observed catalog's favorite, then its recent, then its first chat model. */
  const defaultModelFor = (step: MixedModeStep): string | null => {
    if (step.engine === 'chatgpt') return null;
    const models = mixedSelectable(step.engine, stepRoute(step));
    return (models.find(item => item.favorite) ?? models.find(item => item.recent) ?? models[0])?.id ?? null;
  };
  const newStep = (engine: MixedModeEngine): MixedModeStep =>
    ({ id: crypto.randomUUID(), engine, model: null, effort: null, approval: 'ask', limits: { maxTurnsPerHour: null, maxTokensPerDay: null } }) as MixedModeStep;
  /** Three default steps: the other main engines in a fixed order, never the chat's own, only those available now. */
  const defaultMixed = (): MixedModeChat => {
    const owner = mixedOwnerEngine();
    const steps = MIXED_DEFAULT_ORDER.filter(engine => engine !== owner && engineAvailable(engine)).slice(0, 3).map(newStep);
    return { enabled: false, steps: steps.length ? steps : [newStep(owner === 'chatgpt' ? 'chatgpt' : owner)] };
  };
  const paintMixedHead = (): void => {
    const visible = !!mixedFor;
    mixedButton.hidden = !visible;
    mixedIndicator.hidden = !visible;
    if (!visible) return;
    const owner = mixedOwnerEngine();
    const activeEngine = (mixedRuntime?.activeEngine ?? owner) as MixedModeEngine;
    mixedIndicator.textContent = `${t('Active engine')}: ${mixedEngineLabel(activeEngine)}`;
    mixedIndicator.title = mixedRuntime?.held ? t('A switch is held and needs your decision.') : mixedSwitchNotice(mixedRuntime);
    const on = !!mixedValue?.enabled;
    mixedButton.textContent = on ? t('Mixed mode on') : t('Enable mixed mode');
    mixedButton.classList.toggle('is-on', on);
    mixedButton.title = t('Mixed mode configuration');
  };
  const renderMixed = (): void => { paintMixedHead(); mixedDialog?.render(); };
  function openMixedDialog(): void {
    const chat = mixedFor;
    if (!chat || mixedDialog) return;
    const draft: MixedModeChat = mixedValue ? JSON.parse(JSON.stringify(mixedValue)) as MixedModeChat : defaultMixed();
    /** Steps whose model is still the engine's default: filled in once that engine's catalog is observed. */
    const auto = new Set(mixedValue ? [] : draft.steps.map(step => step.id));
    const expanded = new Set<string>();
    const target: string = chat;
    refreshMixedRuntime(target);
    const dialog = document.createElement('dialog');
    dialog.className = 'plugin-dialog mixed-mode-dialog';
    dialog.setAttribute('aria-labelledby', 'mixedModeTitle');
    const head = document.createElement('div'); head.className = 'plugin-dialog-head mixed-mode-head';
    const heading = document.createElement('h2'); heading.id = 'mixedModeTitle'; heading.textContent = t('Mixed mode configuration');
    const owner = document.createElement('p'); owner.className = 'mixed-mode-owner'; owner.setAttribute('role', 'status');
    const enabled = document.createElement('input'); enabled.type = 'checkbox'; enabled.id = 'mixedModeEnabled';
    const enabledLabel = document.createElement('label'); enabledLabel.className = 'mixed-mode-enable';
    enabledLabel.append(enabled, document.createTextNode(` ${t('Enable mixed mode')}`));
    head.append(heading, owner, enabledLabel);
    const body = document.createElement('div'); body.className = 'plugin-dialog-body mixed-mode-body';
    const notice = document.createElement('p'); notice.className = 'mixed-mode-notice'; notice.setAttribute('role', 'status'); notice.setAttribute('aria-live', 'polite');
    const unavailable = document.createElement('p'); unavailable.className = 'mixed-mode-unavailable';
    const list = document.createElement('ol'); list.className = 'mixed-mode-steps';
    // Runtime: the CEO authorizes the saved plan once, then a switch hands the chat over with the app's brief.
    const runtimeBox = document.createElement('div'); runtimeBox.className = 'mixed-mode-runtime';
    const runtimeStatus = document.createElement('p'); runtimeStatus.className = 'mixed-mode-runtime-status'; runtimeStatus.setAttribute('role', 'status'); runtimeStatus.setAttribute('aria-live', 'polite');
    const runtimeActions = document.createElement('div'); runtimeActions.className = 'mixed-mode-runtime-actions';
    runtimeBox.append(runtimeStatus, runtimeActions);
    let runtimeResult = '';
    const runtimeCall = async (action: () => Promise<{ ok: true; data: unknown } | { ok: false; error: string }> | undefined): Promise<void> => {
      const reply = await (action() ?? Promise.resolve({ ok: false as const, error: 'Mixed mode is unavailable' })).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
      if (!reply.ok) { runtimeResult = t(reply.error); render(); return; }
      const data = reply.data as { result?: MixedSwitchResult; view?: MixedRuntimeView | null } | MixedRuntimeView | null;
      if (data && 'result' in data && data.result) {
        mixedRuntime = data.view ?? null;
        runtimeResult = data.result.ok ? mixedSwitchNotice(mixedRuntime) : t(data.result.reason);
      } else mixedRuntime = (data as MixedRuntimeView | null) ?? null;
      renderMixed();
    };
    body.append(notice, unavailable, runtimeBox, list);
    const foot = document.createElement('div'); foot.className = 'mixed-mode-foot';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn'; cancel.textContent = t('Cancel');
    const add = document.createElement('button'); add.type = 'button'; add.className = 'btn mixed-mode-add'; add.textContent = t('Add step');
    const save = document.createElement('button'); save.type = 'button'; save.className = 'btn btn-solid mixed-mode-save'; save.textContent = t('Save');
    foot.append(cancel, add, save);
    dialog.append(head, body, foot);
    const changed = (): void => { draft.enabled = false; render(); };
    function render(): void {
      const ownerEngine = mixedOwnerEngine();
      owner.textContent = `${t('Current engine owner')}: ${mixedEngineLabel(ownerEngine)}`;
      for (const step of draft.steps) if (auto.has(step.id) && !step.model) step.model = defaultModelFor(step);
      const can = mixedCanEnable(draft);
      if (draft.enabled && !can) draft.enabled = false;
      enabled.checked = draft.enabled;
      enabled.disabled = !draft.enabled && !can;
      notice.textContent = can ? '' : mixedBlockReason(draft);
      const missing = MIXED_DEFAULT_ORDER.filter(engine => engine !== ownerEngine && !engineAvailable(engine));
      unavailable.hidden = missing.length === 0;
      unavailable.textContent = missing.map(engine => {
        const detail = engines.find(item => item.id === engine)?.detail;
        return `${mixedEngineLabel(engine)}: ${detail || t('Not installed or not enabled')}`;
      }).join(' · ');
      if (missing.length) unavailable.prepend(`${t('Unavailable')} — `);
      add.disabled = draft.steps.length >= 8;
      const saved = !!mixedValue?.enabled && JSON.stringify(mixedValue) === JSON.stringify(draft);
      const rt = mixedRuntime;
      runtimeStatus.textContent = rt?.held ? `${t('A switch is held and needs your decision.')} ${rt.held.error ?? ''}`.trim()
        : runtimeResult || (!saved ? t('Save an enabled plan to authorize and switch engines.')
          : rt?.authorized ? `${t('Authorized')} · ${t('Active engine')}: ${mixedEngineLabel((rt.activeEngine ?? ownerEngine) as MixedModeEngine)}${rt.lastSwitch ? ` · ${mixedSwitchNotice(rt)}` : ''}`
            : t('The plan is not authorized: authorize it before switching engines.'));
      const action = (text: string, run: () => Promise<void>, disabled = false): HTMLButtonElement => {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'btn'; button.textContent = text; button.disabled = disabled;
        button.addEventListener('click', () => { button.disabled = true; void run(); }); return button;
      };
      runtimeActions.replaceChildren(...(rt?.held ? [
        action(t('Keep the new engine'), () => runtimeCall(() => api.apiChatMixedResolve?.(target, 'delivered'))),
        action(t('Go back to the previous engine'), () => runtimeCall(() => api.apiChatMixedResolve?.(target, 'abandon')))
      ] : [
        rt?.authorized ? action(t('Revoke authorization'), () => runtimeCall(() => api.apiChatMixedRevoke?.(target)), !saved)
          : action(t('Authorize plan'), () => runtimeCall(() => api.apiChatMixedAuthorize?.(target)), !saved),
        action(t('Switch engine now'), () => runtimeCall(() => api.apiChatMixedSwitch?.(target, undefined, 'manual')), !saved || !rt?.authorized),
        action(t('Return to the first engine'), () => runtimeCall(() => api.apiChatMixedSwitch?.(target, 0, 'return')), !saved || !rt?.authorized || rt.activeEngine === ownerEngine)
      ]));
      list.replaceChildren(...draft.steps.map((step, index) => stepRow(step, index)));
    }
    function stepRow(step: MixedModeStep, index: number): HTMLLIElement {
      const row = document.createElement('li'); row.className = 'mixed-step'; row.dataset.stepId = step.id;
      const chosen = stepRoute(step);
      const modelKey = step.engine === 'chatgpt' ? '' : modelsKey(step.engine, chosen);
      const engineInfo = step.engine === 'chatgpt' ? null : engines.find(item => item.id === step.engine);
      if (step.engine !== 'chatgpt' && engineInfo?.available && (chosen !== 'router' || engineInfo.router === true)) void loadModels(step.engine, chosen);
      const isOpen = expanded.has(step.id);
      const summary = document.createElement('div'); summary.className = 'mixed-step-summary';
      const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'mixed-step-toggle';
      toggle.setAttribute('aria-expanded', String(isOpen));
      toggle.textContent = `${index + 1}. ${mixedEngineLabel(step.engine)} · ${step.engine === 'chatgpt' ? t('Account default') : step.model ?? t('Select a model')}`;
      toggle.title = isOpen ? t('Collapse step') : t('Expand step');
      toggle.addEventListener('click', () => { if (expanded.has(step.id)) expanded.delete(step.id); else expanded.add(step.id); render(); });
      const move = (to: number): void => { const [item] = draft.steps.splice(index, 1); draft.steps.splice(to, 0, item!); changed(); };
      const iconButton = (text: string, label: string, disabled: boolean, onClick: () => void): HTMLButtonElement => {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'btn mixed-step-action'; button.textContent = text;
        button.setAttribute('aria-label', t(label)); button.title = t(label); button.disabled = disabled; button.addEventListener('click', onClick); return button;
      };
      summary.append(toggle,
        iconButton('↑', 'Move step up', index === 0, () => move(index - 1)),
        iconButton('↓', 'Move step down', index === draft.steps.length - 1, () => move(index + 1)),
        iconButton('×', 'Remove step', draft.steps.length === 1, () => { draft.steps.splice(index, 1); changed(); }));
      row.append(summary);
      const fields = document.createElement('div'); fields.className = 'mixed-step-fields'; fields.hidden = !isOpen;
      row.append(fields);
      const field = (label: string, value: string, values: readonly string[], onChange: (value: string) => void): HTMLLabelElement => {
        const wrapper = document.createElement('label'); wrapper.append(document.createTextNode(`${t(label)} `));
        const select = document.createElement('select'); select.setAttribute('aria-label', t(label));
        for (const choice of values) { const option = document.createElement('option'); option.value = choice; option.textContent = choice || t('Default'); select.append(option); }
        select.value = value; select.addEventListener('change', () => onChange(select.value)); wrapper.append(select); return wrapper;
      };
      const numberField = (label: string, value: number | null, max: number, onChange: (value: number | null) => void): HTMLLabelElement => {
        const wrapper = document.createElement('label'); wrapper.append(document.createTextNode(`${t(label)} `));
        const input = document.createElement('input'); input.type = 'number'; input.min = '1'; input.max = String(max); input.value = value === null ? '' : String(value); input.setAttribute('aria-label', t(label));
        input.addEventListener('change', () => { if (input.value === '') onChange(null); else if (input.validity.valid) onChange(Number(input.value)); else { input.setCustomValidity(t('Enter a value in the allowed range')); input.reportValidity(); } }); wrapper.append(input); return wrapper;
      };
      const choices: MixedModeEngine[] = ['chatgpt', ...AGENT_ENGINE_IDS.filter(id => engines.some(item => item.id === id))];
      if (!choices.includes(step.engine)) choices.push(step.engine);
      const engineField = field('Engine', step.engine, choices, value => {
        if (!engineAvailable(value as MixedModeEngine)) return;
        const next = newStep(value as MixedModeEngine);
        next.id = step.id; draft.steps[index] = next; auto.add(next.id); next.model = defaultModelFor(next); changed();
      });
      for (const option of [...engineField.querySelector('select')!.options]) {
        const id = option.value as MixedModeEngine;
        const ok = engineAvailable(id);
        option.textContent = ok ? mixedEngineLabel(id) : `${mixedEngineLabel(id)} — ${engines.find(item => item.id === id)?.detail || t('Unavailable')}`;
        option.disabled = !ok;
      }
      fields.append(engineField);
      if (step.engine === 'chatgpt') {
        fields.append(numberField('Maximum turns per hour', step.limits.maxTurnsPerHour, 1000, value => { step.limits.maxTurnsPerHour = value; render(); }));
        return row;
      }
      if (ROUTED_AGENT_ENGINES.has(step.engine)) {
        const routeField = field('Route', step.route ?? DEFAULT_AGENT_ENGINE_ROUTE, engineInfo?.router ? AGENT_ENGINE_ROUTES : step.route === 'router' ? ['direct', 'router'] : ['direct'], value => {
          if (value === 'router' && engineInfo?.router !== true) return;
          (step as { route?: AgentEngineRoute }).route = value as AgentEngineRoute; step.model = null; changed();
        });
        if (step.route === 'router' && engineInfo?.router !== true) {
          const routerOption = routeField.querySelector<HTMLOptionElement>('option[value="router"]');
          if (routerOption) routerOption.disabled = true;
        }
        fields.append(routeField);
      }
      const modelField = document.createElement('label'); modelField.append(document.createTextNode(`${t('Model')} `));
      const modelSelect = document.createElement('select'); modelSelect.setAttribute('aria-label', t('Model')); modelSelect.title = t('Model');
      const selectableModels = mixedSelectable(step.engine, chosen);
      const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = modelsLoading.has(modelKey) || selectableModels.length ? t('Select a model') : t('No observed models available'); modelSelect.append(placeholder);
      for (const item of selectableModels) { const option = document.createElement('option'); option.value = item.id; option.textContent = modelText(item); modelSelect.append(option); }
      if (step.model && !selectableModels.some(item => item.id === step.model)) { const option = document.createElement('option'); option.value = step.model; option.textContent = t('Model is not in the observed catalog'); option.disabled = true; modelSelect.append(option); }
      modelSelect.value = step.model ?? ''; modelSelect.disabled = modelsLoading.has(modelKey) || selectableModels.length === 0;
      modelSelect.addEventListener('change', () => { auto.delete(step.id); step.model = modelSelect.value || null; changed(); });
      modelField.append(modelSelect);
      fields.append(modelField,
        field('Effort', step.effort ?? '', ['', ...API_CHAT_EFFORTS], value => { step.effort = (value || null) as typeof step.effort; render(); }),
        field('Approval', step.approval, API_CHAT_APPROVAL_MODES, value => { step.approval = value as typeof step.approval; render(); }),
        numberField('Maximum turns per hour', step.limits.maxTurnsPerHour, 1000, value => { step.limits.maxTurnsPerHour = value; render(); }),
        numberField('Maximum tokens per day', step.limits.maxTokensPerDay, 100_000_000, value => { step.limits.maxTokensPerDay = value; render(); }));
      return row;
    }
    enabled.addEventListener('change', () => { draft.enabled = enabled.checked && mixedCanEnable(draft); render(); });
    add.addEventListener('click', () => {
      if (draft.steps.length >= 8) return;
      const ownerEngine = mixedOwnerEngine();
      const engine = MIXED_DEFAULT_ORDER.find(item => item !== ownerEngine && engineAvailable(item) && !draft.steps.some(step => step.engine === item)) ??
        MIXED_DEFAULT_ORDER.find(item => item !== ownerEngine && engineAvailable(item)) ?? 'chatgpt';
      const step = newStep(engine);
      step.model = defaultModelFor(step);
      draft.steps.push(step);
      auto.add(step.id);
      expanded.add(step.id);
      changed();
      list.lastElementChild?.scrollIntoView?.({ block: 'nearest' });
    });
    cancel.addEventListener('click', () => dialog.close());
    save.addEventListener('click', async () => {
      if (draft.enabled && !mixedCanEnable(draft)) { draft.enabled = false; render(); toast(t('Choose a model from each observed engine catalog before enabling mixed mode.')); return; }
      save.disabled = true;
      const reply = await (api.apiChatMixedSet?.(chat, draft) ?? Promise.resolve({ ok: false as const, error: 'Mixed mode is unavailable' })).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
      save.disabled = false;
      if (!reply.ok) { toast(t(reply.error)); return; }
      if (mixedFor === chat) mixedValue = reply.data;
      dialog.close();
    });
    dialog.addEventListener('close', () => { dialog.remove(); mixedDialog = null; paintMixedHead(); mixedButton.focus(); }, { once: true });
    mixedDialog = { dialog, render };
    document.body.append(dialog);
    render();
    dialog.showModal();
    enabled.disabled ? (list.querySelector<HTMLButtonElement>('.mixed-step-toggle') ?? cancel).focus() : enabled.focus();
  }
  mixedButton.addEventListener('click', () => openMixedDialog());

  const selectedApiChat = (): string | null => {
    const selected = hooks.selectedChat?.() ?? null;
    return selected && (created.has(selected.id) || isApiConversationId(selected.conversationId)) ? selected.id : null;
  };

  function paint(): void {
    const id = shownFor;
    slashList?.repaint();
    paintAutomation();
    alwaysAnswer.hidden = engineOf() === 'claude' ||
      (engineOf() === 'codex' && !view?.pending?.codexPrefix);
    prefixAnswer.hidden = engineOf() !== 'codex' || !view?.pending?.codexPrefix;
    revokePrefixes.hidden = engineOf() !== 'codex' || !(view?.codexApprovedPrefixes?.length);
    host.classList.toggle('is-api-chat', !!id);
    controls.hidden = !id;
    const nativeLoopVisible = !!id && engineOf() === 'claude';
    claudeNativeLoop.hidden = !nativeLoopVisible;
    const nativeLoopOn = view?.claudeNativeLoop === true;
    claudeNativeLoop.setAttribute('aria-pressed', String(nativeLoopOn));
    claudeNativeLoop.textContent = nativeLoopOn ? t('Claude /loop: On') : t('Claude /loop: Off');
    claudeNativeLoop.disabled = !view || busy || view.running;
    label.hidden = !id;
    const selected = id ? null : hooks.selectedChat?.() ?? null;
    const nativeType = selected ? chatTypeOf(selected) : null;
    nativeMark.hidden = !!id || !selected || (nativeType !== 'chatgpt' && nativeType !== 'temporary');
    if (nativeType === 'chatgpt' || nativeType === 'temporary') {
      setIcon(nativeMark, chatTypeIcon(nativeType), 'ico chat-type-icon chat-head-type');
      nativeMark.dataset.chatType = nativeType;
    }
    paintApproval(id ? view?.pending ?? null : null);
    paintTakeBack();
    if (!id) { routeNotice.hidden = true; localNotice.hidden = true; localNotice.textContent = ''; return; }
    setIcon(labelIcon, chatTypeIcon(engineOf()), 'ico chat-type-icon api-chat-label-icon');
    labelIcon.dataset.chatType = engineOf();
    const chosenRoute = routeOfChat();
    const models = modelsBy.get(modelsKey(engineOf(), chosenRoute)) ?? [];
    const current = view?.model ?? '';
    const shownModel = current ? modelText(models.find(item => item.id === current) ?? { id: current }) : '—';
    labelText.textContent = `${isLocalEngine(engineOf()) ? t('MarksLLM (local)') : AGENT_ENGINE_LABELS[engineOf()] ?? AGENT_ENGINE_LABELS.cliproxy} · ${shownModel}${chosenRoute ? ` · ${routeShort(chosenRoute)}` : ''}`;
    if (isLocalEngine(engineOf())) {
      localNotice.hidden = false;
      localNotice.textContent = `${t(LOCAL_USE_NOTICE)} ${t(LOCAL_CONSENT_NOTICE)}`;
      model.setAttribute('aria-label', t('Installed local model'));
      model.title = t('Installed local model');
    } else {
      localNotice.hidden = true;
      localNotice.textContent = '';
      const modelLabel = engineOf() === 'marksai' ? t('MarksAI model') : t('CLIProxy model');
      model.setAttribute('aria-label', modelLabel);
      model.title = modelLabel;
    }
    const options: HTMLOptionElement[] = [];
    const option = (value: string, text: string): HTMLOptionElement => Object.assign(document.createElement('option'), { value, textContent: text });
    if (!current) options.push(option('', '—'));
    if (current && !models.some(item => item.id === current)) options.push(option(current, current));
    // Favorites and recents first, as the catalog returns them.
    const listed = models.map(item => option(item.id, `${item.favorite ? '★ ' : ''}${modelText(item)}`));
    // With a router detected, the list says which route's models these are.
    const routes = view?.routes ?? [];
    if (chosenRoute && routes.length > 1 && listed.length) {
      const group = document.createElement('optgroup');
      group.label = routeLong(chosenRoute);
      group.append(...listed);
      model.replaceChildren(...options, group);
    } else model.replaceChildren(...options, ...listed);
    model.value = current;
    effort.value = view?.effort ?? '';
    const codexPermissions = engineOf() === 'codex';
    if (codexPermissions) {
      approval.replaceChildren(
        Object.assign(document.createElement('option'), { value: 'read-only', textContent: t('Read-only') }),
        Object.assign(document.createElement('option'), { value: 'auto', textContent: t('Auto') }),
        Object.assign(document.createElement('option'), { value: 'full-access', textContent: t('Full access') })
      );
      approval.value = view?.codexPermissions ?? (view?.approval === 'auto' ? 'auto' : 'read-only');
      approval.disabled = !view || busy || view.running || !!view.pending;
      ui(approval, 'aria-label', () => t('Codex permissions'));
      ui(approval, 'title', () => t('Codex permissions'));
    } else {
      approval.replaceChildren(
        Object.assign(document.createElement('option'), { value: 'ask', textContent: t('Ask before edits and commands') }),
        Object.assign(document.createElement('option'), { value: 'auto', textContent: t('Run edits and commands automatically') })
      );
      approval.value = view?.approval ?? 'ask';
      approval.disabled = !view || busy || view.running;
      ui(approval, 'aria-label', () => t('Edits and commands'));
      ui(approval, 'title', () => t('Edits and commands'));
    }
    // Both routes while the router is usable; a chat stored on the router while it is unavailable
    // may still move to direct (its router choice stays visible, disabled).
    route.hidden = !chosenRoute || !(routes.length > 1 || (routes.length === 1 && !routes.includes(chosenRoute)));
    for (const option of route.options) option.disabled = !routes.includes(option.value as AgentEngineRoute) && option.value !== chosenRoute;
    route.value = chosenRoute ?? DEFAULT_AGENT_ENGINE_ROUTE;
    const notice = chosenRoute === 'router' ? view?.routeNotice : undefined;
    // Codex without a router: the loopback openai_base_url proxy of its config.toml is not answering.
    const proxyDown = !notice ? view?.localProxyDown : undefined;
    routeNotice.hidden = !notice && !proxyDown;
    routeNotice.textContent = proxyDown
      ? t('The local proxy at {0} (openai_base_url in the Codex config.toml) is not running; start it to use it. Until then Codex uses the official endpoint of the CLI account.', [proxyDown])
      : !notice ? '' : `${notice === 'not_installed'
        ? t('Claude Code Router is not installed. Install it from Settings > Modules.')
        : t('Claude Code Router is not running. Start it from Settings > Modules.')} ${engineOf() === 'codex'
        ? t('This Codex chat cannot answer until then; switch to "CLI account (direct)" to continue in a new Codex thread.')
        : t('Until then this chat answers with the CLI account (direct).')}`;
    // Between turns only: the next message runs on the other route.
    route.disabled = !view || busy || view.running;
    model.disabled = !view || busy;
    const supportsEffort = engineOf() !== 'marksai' && !isLocalEngine(engineOf());
    effort.hidden = !supportsEffort;
    effort.disabled = !view || busy || !supportsEffort;
    approval.hidden = isLocalEngine(engineOf());
    approval.disabled = !view || busy || isLocalEngine(engineOf());
    // A CLI engine lists each model's own efforts; the ones that model lacks are not offered.
    const efforts = models.find(item => item.id === current)?.efforts;
    for (const choice of effort.options) choice.disabled = !!choice.value && !!efforts?.length && !efforts.includes(choice.value);
    const mode = terminalEngines.get(engineOf()) ?? null;
    terminal.hidden = !view || !mode;
    const directAccountShown = !!view && (engineOf() === 'claude' || engineOf() === 'codex') && view.route === 'direct';
    if (directAccountShown) delete claudeLogin.dataset.offRoute; else claudeLogin.dataset.offRoute = '1';
    paintAccount(directAccountShown);
    if (directAccountShown) void refreshDirectAccount();
    // A hand-over stops the app's own session, so it waits for the turn; a live attach does not.
    terminal.disabled = !view || busy || (mode === 'handover' && view.running);
    terminal.title = mode === 'live'
      ? t("Open this chat's {0} session in a terminal", [AGENT_ENGINE_LABELS[engineOf()]])
      : t('Continue this chat in a terminal. The app stops its own session first; your next message here resumes it.');
  }

  async function openTerminal(): Promise<void> {
    const id = shownFor;
    if (!id || busy) return;
    busy = true;
    paint();
    try {
      const reply = await api.apiChatTerminal(id);
      if (!reply.ok) toast(t(reply.error));
      else await hooks.openCliSession?.(reply.data.cliSessionId);
    } finally {
      busy = false;
      paint();
    }
  }

  function paintTakeBack(): void {
    const shown = !!offer && offer.sessionId === shownFor;
    takeBack.hidden = !shown;
    if (!shown) return;
    takeBackText.textContent = t(offer!.elsewhere ? ENGINE_TERMINAL_OPEN_ELSEWHERE : ENGINE_TERMINAL_OPEN_IN_APP);
    takeBackConfirm.disabled = busy;
    takeBackCancel.disabled = busy;
  }

  /** Sends the chat's message; a refusal for an attached hand-over terminal becomes the offer. */
  async function sendText(id: string, text: string, takeBackTerminal = false): Promise<void> {
    const reply = await (takeBackTerminal ? api.apiChatSend(id, text, { takeBackTerminal: true }) : api.apiChatSend(id, text))
      .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
    if (!reply.ok) {
      const elsewhere = reply.error === ENGINE_TERMINAL_OPEN_ELSEWHERE;
      if (elsewhere || reply.error === ENGINE_TERMINAL_OPEN_IN_APP) { offer = { sessionId: id, text, elsewhere }; paint(); return; }
      toast(t(reply.error));
      return;
    }
    if (offer?.sessionId === id) offer = null;
    if (input && selectedApiChat() === id && input.value.trim() === text) {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    paint();
  }

  // Only this explicit action closes the terminal: main detaches the app's view, ends the
  // terminal's Claude Code (the session is saved) and resumes the chat with the message.
  takeBackConfirm.addEventListener('click', () => {
    const pending = offer;
    if (!pending || busy) return;
    busy = true;
    paint();
    // The composer's text as it is now (it may have been edited since), else the refused message.
    const text = (selectedApiChat() === pending.sessionId ? input?.value.trim() : '') || pending.text;
    void sendText(pending.sessionId, text, true).finally(() => { busy = false; paint(); });
  });
  takeBackCancel.addEventListener('click', () => { offer = null; paint(); input?.focus(); });

  function paintApproval(pending: ApiChatView['pending'] | null): void {
    card.hidden = !pending;
    if (!pending) { delete card.dataset.approvalId; delete suspiciousConfirm.dataset.approvalId; delete suspiciousConfirm.dataset.sessionId; return; }
    card.dataset.approvalId = pending.approvalId;
    cardTool.textContent = pending.tool;
    cardSummary.textContent = pending.summary;
    cardFiles.replaceChildren(...pending.files.map(file => Object.assign(document.createElement('li'), { textContent: file })));
    cardFiles.hidden = !pending.files.length;
    cardSummary.textContent = pending.suspicious
      ? `${t('Suspicious action requires explicit confirmation in this app.')}\n${t('Reason')}: ${pending.suspiciousReason ?? t('Suspicious action')}\n${t('Full command/action')}:\n${pending.suspiciousAction ?? pending.summary}`
      : pending.summary;
    const cliSuspect = !!pending.suspicious && (engineOf() === 'codex' || engineOf() === 'claude');
    suspiciousConfirm.hidden = !cliSuspect;
    suspiciousConfirm.dataset.sessionId = shownFor ?? '';
    suspiciousConfirm.dataset.approvalId = pending.approvalId;
    suspiciousConfirm.disabled = answering || !shownFor || !pending.suspiciousAction ||
      Date.now() < pending.requestedAt || Date.now() - pending.requestedAt >= 5 * 60 * 1000;
    prefixAnswer.title = pending.codexPrefix ? `Somente nesta sessão: ${pending.codexPrefix}` : '';
    for (const button of actions.querySelectorAll('button')) {
      const action = (button as HTMLButtonElement);
      if (action === suspiciousConfirm) continue;
      action.disabled = answering || !!pending.suspicious && action !== denyAnswer;
    }
  }
  revokePrefixes.addEventListener('click', () => void change({ codexRevokePrefixes: true }));

  /** Answers exactly the call the card shows; main refuses a stale id. */
  async function decide(decision: ApiChatApprovalDecision): Promise<void> {
    const id = shownFor;
    const approvalId = card.dataset.approvalId;
    if (!id || !approvalId || answering) return;
    if (decision !== 'deny' && view?.pending?.approvalId === approvalId && view.pending.suspicious) return;
    answering = true;
    paint();
    try {
      const reply = await api.apiChatApprove(id, approvalId, decision);
      if (!reply.ok) toast(t(reply.error));
      else if (shownFor === id) view = reply.data;
    } finally {
      answering = false;
      paint();
    }
  }

  async function loadView(id: string): Promise<void> {
    const reply = await api.apiChatChatSettings(id).catch(() => null);
    if (shownFor !== id) return;
    if (reply?.ok) view = reply.data;
    const state = await api.apiChatAutomation?.(id).catch(() => null);
    if (shownFor !== id) return;
    automation = state?.ok ? state.data : null;
    void loadModels(engineOf(), routeOfChat());
    paint();
  }

  /** The chat's own engine (and route) decides which list its model select shows. */
  async function loadModels(engine: AgentEngineId, chosen: AgentEngineRoute | null = null): Promise<void> {
    const key = modelsKey(engine, chosen);
    if (modelsBy.has(key) || modelsUnavailable.has(key) || modelsLoading.has(key)) return;
    modelsLoading.add(key);
    const reply = await (chosen ? api.apiChatModels('', 0, 200, false, engine, chosen) : api.apiChatModels('', 0, 200, false, engine)).catch(() => null);
    modelsLoading.delete(key);
    if (reply?.ok && Array.isArray(reply.data?.models)) modelsBy.set(key, reply.data.models.filter(item => item.modality === 'chat'));
    else modelsUnavailable.add(key);
    paint();
    renderMixed();
  }

  function sync(): void {
    const id = selectedApiChat();
    if (id !== shownFor) {
      shownFor = id;
      modelsUnavailable.clear();
      view = null;
      if (id) void loadView(id);
    }
    const chat = hooks.selectedChat?.()?.id ?? null;
    if (chat !== mixedFor) {
      mixedFor = chat;
      mixedValue = null;
      mixedRuntime = null;
      if (mixedDialog) mixedDialog.dialog.close();
      if (chat) void (api.apiChatMixedGet?.(chat) ?? Promise.resolve({ ok: true as const, data: null })).then(reply => {
        if (mixedFor === chat && reply.ok) { mixedValue = reply.data ?? null; renderMixed(); refreshMixedRuntime(chat); }
      }).catch(error => toast(t(error instanceof Error ? error.message : String(error))));
    }
    paint();
    renderMixed();
  }

  async function change(settings: { model?: string; effort?: ApiChatEffort | null; approval?: ApiChatApprovalMode; codexPermissions?: CodexPermissionMode; route?: AgentEngineRoute; codexRevokePrefixes?: true; claudeNativeLoop?: boolean }): Promise<void> {
    const id = shownFor;
    if (!id) return;
    const before = view?.route;
    busy = true;
    paint();
    try {
      const reply = await api.apiChatSetChatSettings(id, settings);
      if (!reply.ok) toast(t(reply.error));
      else if (shownFor === id) {
        view = reply.data;
        if (settings.route && settings.route !== before) {
          void loadModels(view.engine, view.route ?? settings.route);
          // A Codex thread keeps the provider it started with; Claude Code resumes the same session.
          if (view.engine === 'codex') toast(t('Codex threads do not move between routes. Your next message starts a new Codex thread in this chat; Codex will not see the earlier messages.'));
        }
      }
    } finally {
      busy = false;
      paint();
    }
  }
  route.addEventListener('change', () => void change({ route: route.value === 'router' ? 'router' : 'direct' }));
  model.addEventListener('change', () => { if (model.value) void change({ model: model.value }); });
  effort.addEventListener('change', () => void change({ effort: (effort.value || null) as ApiChatEffort | null }));
  approval.addEventListener('change', () => {
    if (engineOf() === 'codex') {
      if ((CODEX_PERMISSION_MODES as readonly string[]).includes(approval.value)) void change({ codexPermissions: approval.value as CodexPermissionMode });
    } else void change({ approval: approval.value === 'auto' ? 'auto' : 'ask' });
  });
  claudeNativeLoop.addEventListener('click', () => void (async () => {
    if (view?.running || busy || engineOf() !== 'claude') return;
    const enable = view?.claudeNativeLoop !== true;
    if (enable && !await askConfirm(t('Confirm'), t('Enable Claude native /loop? Scheduled work may consume usage and runs only while Chat Marks remains open. Existing scheduled tasks require review after restart.'))) return;
    await change({ claudeNativeLoop: enable });
  })());

  function openSettings(message: string): void {
    toast(message);
    hooks.showTab('agents-models');
    document.getElementById('apiChatSettings')?.scrollIntoView?.({ block: 'start' });
  }

  /** `projectId` is the project whose menu was used; New chat uses the selected workspace. */
  async function create(projectId?: string | null, requestedEngine?: AgentEngineId): Promise<string | null> {
    const defaultStatus = requestedEngine ? null : await api.apiChatStatus().catch(() => null);
    const engine: AgentEngineId = requestedEngine ?? (defaultStatus?.ok ? defaultStatus.data.defaultProvider : undefined) ?? DEFAULT_AGENT_ENGINE;
    if (isLocalEngine(engine)) {
      // The app owns local admission and credentials. A fresh chat cannot select a model by
      // merely accepting a provider default: show the installed list and require a click.
      const status = await api.marksLlmStatus().catch(() => null);
      if (!status?.ok || !status.data.enabled || !status.data.ollamaRunning || status.data.apiListening === false) {
        toast(t('MarksLLM is unavailable. Enable it in Settings > Modules.'));
        return null;
      }
      const models = await api.apiChatModels('', 0, 200, false, engine).catch(() => null);
      const choices = models?.ok ? models.data.models.filter(item => item.modality === 'chat') : [];
      if (!choices.length) {
        toast(t('No authorized local model is available. Select and enable one in Settings > Modules.'));
        return null;
      }
      const chosen = await chooseLocalModel(choices, status.data);
      if (!chosen) return null;
      const target = projectId === undefined ? hooks.workspace() : projectId;
      const result = await api.apiChatCreate({ projectId: target, engine, model: chosen });
      if (!result.ok) { toast(t(result.error)); return null; }
      created.add(result.data.sessionId);
      hooks.showTab('chat');
      await hooks.selectChat?.(result.data.sessionId);
      shownFor = result.data.sessionId;
      view = result.data;
      void loadModels(engine, null);
      paint();
      input?.focus();
      return result.data.sessionId;
    }
    if (engine === 'cliproxy') {
      // CLIProxy's own setup: a missing key or default model is fixed in Settings > Modules.
      const status = await api.apiChatStatus().catch(() => null);
      if (!status?.ok) { openSettings(status?.error ?? t('CLIProxy is not set up yet.')); return null; }
      if (status.data.keyRequired && !status.data.hasKey) { openSettings(t('CLIProxy needs an API key. Add it in Settings > Modules.')); return null; }
      if (!status.data.model) { openSettings(t('Choose a default CLIProxy model in Settings > Models first.')); return null; }
    }
    if (engine === 'marksai') {
      const status = defaultStatus?.ok ? defaultStatus : await api.apiChatStatus().catch(() => null);
      if (!status?.ok) { openSettings(status?.error ?? t('Connect a MarksPanel account to use MarksAI.')); return null; }
      if (!status.data.marksAi.connected) { openSettings(t('Connect a MarksPanel account to use MarksAI.')); return null; }
      if (!status.data.model) { openSettings(t('Choose a default MarksAI model in Settings > Models first.')); return null; }
    }
    const target = projectId === undefined ? hooks.workspace() : projectId;
    const reply = await api.apiChatCreate(engine === 'cliproxy' ? { projectId: target } : { projectId: target, engine });
    if (!reply.ok) { toast(engine === 'marksai' ? marksAiError(reply.error) : t(reply.error)); return null; }
    created.add(reply.data.sessionId);
    hooks.showTab('chat');
    await hooks.selectChat?.(reply.data.sessionId);
    shownFor = reply.data.sessionId;
    view = reply.data;
    void loadModels(engineOf(), routeOfChat());
    paint();
    input?.focus();
    return reply.data.sessionId;
  }

  // Slash commands: the menu follows the chat's engine; a typed command runs through main's registry
  // (one timeline entry, the engine's own mechanism) and is never sent to the model as text.
  slashList = composer && input ? createSlashMenu({
    composer, input, engine: () => selectedApiChat() ? engineOf() : null, running: () => !!view?.running || !!view?.pending
  }) : null;
  async function runCommand(id: string, text: string): Promise<void> {
    const reply = await api.apiChatSlash(id, text).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
    if (!reply.ok) { toast(t(reply.error)); return; }
    if (input && selectedApiChat() === id && input.value.trim() === text) {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    slashList?.close();
    if (reply.data.openSessionId) { await hooks.selectChat?.(reply.data.openSessionId); shownFor = reply.data.openSessionId; void loadView(reply.data.openSessionId); }
    paint();
  }

  // The composer belongs to the selected chat: an API chat sends and stops through its executor,
  // never the ChatGPT outbox (which refuses it). This listens before the composer's own handler.
  document.addEventListener('submit', event => {
    if (event.target !== composer) return;
    const id = selectedApiChat();
    if (!id) return;
    event.preventDefault();
    event.stopPropagation();
    const stop = (event as SubmitEvent).submitter === send && send?.dataset.action === 'stop';
    if (stop) { void api.apiChatStop(id).then(reply => { if (!reply.ok) toast(t(reply.error)); }); return; }
    const text = input?.value.trim() ?? '';
    if (!text) return;
    if (document.querySelector('#composerImages > *')) { toast(t('Attachments are not available in CLIProxy chats yet.')); return; }
    if (isSlashCommandText(text)) { void runCommand(id, text); return; }
    void sendText(id, text);
  }, { capture: true });

  // The native Cmd/Ctrl+Shift+Enter shortcut bypasses form submit and calls
  // ChatGPT's outbox directly. CLI conversations have no delivery-mode choice:
  // always route that shortcut through their own form/engine instead.
  // Skills and @file mentions are ChatGPT tools, and their menu is hidden here.
  document.addEventListener('keydown', event => {
    if (event.target !== input || event.key !== 'Enter' || event.isComposing || !selectedApiChat()) return;
    if (event.shiftKey && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      composer?.requestSubmit();
      return;
    }
    if (event.shiftKey) return;
    if (document.getElementById('skillPicker')?.hidden !== false) return;
    event.preventDefault();
    event.stopPropagation();
    composer?.requestSubmit();
  }, { capture: true });

  api.onSessionChanged?.(notice => {
    if (shownFor && (!notice?.sessionIds || notice.sessionIds.includes(shownFor))) void loadView(shownFor);
  });

  /** Main's registry says which engines a new chat can use; nothing is offered until it answers. */
  async function refresh(): Promise<void> {
    const reply = await api.apiChatEngines?.().catch(() => null);
    const next = reply?.ok ? offeredEngines(reply.data) : [];
    terminalEngines = new Map(reply?.ok && Array.isArray(reply.data) ? reply.data.filter(item => item?.terminal).map(item => [item.id, item.terminal!] as const) : []);
    if (JSON.stringify(next) !== JSON.stringify(engines)) { engines = next; onAvailability(); }
    paint();
    renderMixed();
  }
  void refresh();
  // Model labels and local usage guidance depend on the selected language.
  onLanguageChange(paint);

  return {
    newChatItems: () => engines.map(({ id, available, detail }): RowMenuItem => ({
      action: engineMenuAction(id), icon: isLocalEngine(id) ? 'i-monitor' : chatTypeIcon(id), label: () => isLocalEngine(id) ? t('MarksLLM (local)') : AGENT_ENGINE_LABELS[id],
      ...(available ? { title: isLocalEngine(id) ? () => t('New local model chat') : ENGINE_MENU[id].title } : unavailable(detail)),
      run: () => void create(undefined, id)
    })),
    projectChatItems: projectId => engines.map(({ id, available, detail }): RowMenuItem => ({
      action: engineMenuAction(id), icon: isLocalEngine(id) ? 'i-monitor' : chatTypeIcon(id), label: isLocalEngine(id) ? () => t('New local model chat in this project') : ENGINE_MENU[id].project,
      ...(available ? {} : unavailable(detail)),
      run: () => void create(projectId, id)
    })),
    sync,
    create,
    refresh
  };
}
