import { autoAnswerInAppDialog, installInAppDialog } from './helpers/inapp-confirm.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createApiChatUi } from '../src/renderer/api-chat-ui.js';
import { createCliModulesUi } from '../src/renderer/cli-modules-ui.js';

const dom = new JSDOM(`<!doctype html>
  <div class="app"><div id="sidebarPrimary"><button id="newChat" type="button">New chat</button></div>
  <details id="cliModuleChats"></details>
  <section class="panel" data-panel="chat"><section class="card is-session">
    <header class="chat-head"><span id="chatTitle">New chat</span><span id="chatProjectContext" hidden></span></header>
    <div class="subhead"><span id="chatState"></span></div>
    <div id="chatBody"><div class="view" data-view="timeline"></div></div>
    <form id="composer"><div id="composerImages" hidden></div><div id="skillPicker" hidden></div><textarea id="chatInput"></textarea>
      <div class="composer-toolbar"><details id="attachmentMenu"></details><details id="modelMenu"></details>
      <button id="chatSend" type="submit" data-action="send">Send</button></div></form>
    <div id="composerDock"></div>
  </section></section>
  <nav><button id="moduleCliNav"></button></nav>
  <div data-panel="modules"><div class="appearance-content"></div></div></div>`, { url: 'http://localhost' });
const bodyMarkup = dom.window.document.body.innerHTML;
const old = { document: globalThis.document, window: globalThis.window, ResizeObserver: globalThis.ResizeObserver, CSS: globalThis.CSS, Event: globalThis.Event };

beforeEach(() => {
  dom.window.document.body.innerHTML = bodyMarkup;
  dom.window.matchMedia = (() => ({ matches: false, media: '', onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as typeof dom.window.matchMedia;
  dom.window.requestAnimationFrame = callback => dom.window.setTimeout(() => callback(Date.now()), 0);
  Object.assign(globalThis, {
    document: dom.window.document, window: dom.window, Event: dom.window.Event,
    ResizeObserver: class { observe() {} disconnect() {} },
    CSS: { escape: (value: string) => value },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window)
  });
  autoAnswerInAppDialog(dom);
});

afterEach(() => { Object.assign(globalThis, old); });

const view = (over: Partial<{ model: string | null; effort: 'low' | 'medium' | 'high' | null; running: boolean }> = {}) =>
  ({ sessionId: 'session-api', conversationId: 'cosapi-1', model: 'gpt-5', effort: null, running: false, ...over });

const engineList = (available: string[] = ['cliproxy'], extra: Partial<Record<string, { available?: boolean; enabled?: boolean; hidden?: boolean; detail?: string; router?: boolean }>> = {}) =>
  (['cliproxy', 'opencode', 'codex', 'claude', 'markscode'] as const).map(id => ({
    id, label: { cliproxy: 'CLIProxy', opencode: 'OpenCode', codex: 'Codex', claude: 'Claude Code', markscode: 'MarksCode' }[id], available: available.includes(id),
    enabled: available.includes(id), hidden: id === 'markscode', detail: '',
    terminal: id === 'cliproxy' || id === 'markscode' ? null : id === 'claude' ? 'handover' : 'live', ...extra[id]
  }));

function apiMock(over: Record<string, unknown> = {}) {
  return {
    apiChatStatus: vi.fn(async () => ({ ok: true as const, data: { endpoint: 'http://127.0.0.1:18081/v1', defaultProvider: 'cliproxy', model: 'gpt-5', effort: null, favorites: [], recents: [], hasKey: true, detected: true, keyRequired: false, marksAi: { connected: false, hostId: null, plan: null, quotaScope: null, dailyLimitUsd: null } } })),
    // Main's engine registry: only CLIProxy is available; the reserved engines are listed unavailable.
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList() })),
    apiChatCreate: vi.fn(async () => ({ ok: true as const, data: view() })),
    apiChatSend: vi.fn(async () => ({ ok: true as const, data: { turnId: 'turn-1' } })),
    apiChatStop: vi.fn(async () => ({ ok: true as const, data: { stopped: true } })),
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: view() })),
    apiChatSetChatSettings: vi.fn(async (_id: string, settings: object) => ({ ok: true as const, data: { ...view(), ...settings } })),
    apiChatModels: vi.fn(async () => ({ ok: true as const, data: { total: 3, models: [
      { id: 'claude-sonnet', ownedBy: 'anthropic', modality: 'chat', favorite: true, recent: false, availability: null },
      { id: 'gpt-5', ownedBy: 'openai', modality: 'chat', favorite: false, recent: true, availability: null },
      { id: 'gpt-image-1', ownedBy: 'openai', modality: 'image', favorite: false, recent: false, availability: null }
    ] } })),
    onSessionChanged: vi.fn(() => () => undefined),
    ...over
  } as any;
}

const $ = <T extends HTMLElement>(id: string) => dom.window.document.getElementById(id) as T;
const submit = (submitter?: HTMLElement) => $('composer').dispatchEvent(new dom.window.SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: submitter ?? null }));

it('shows the Claude native /loop switch and sends an explicit per-chat choice', async () => {
  dom.window.confirm = () => true;
  const api = apiMock({
    apiChatChatSettings: vi.fn(async () => ({ ok: true, data: { ...view(), engine: 'claude', approval: 'ask', pending: null, claudeNativeLoop: false } })),
    apiChatSetChatSettings: vi.fn(async (_id: string, settings: Record<string, unknown>) => ({
      ok: true, data: { ...view(), engine: 'claude', approval: 'ask', pending: null, claudeNativeLoop: false, ...settings }
    }))
  });
  const ui = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null,
    selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  ui.sync();
  await vi.waitFor(() => expect($<HTMLButtonElement>('apiChatClaudeNativeLoop').hidden).toBe(false));
  expect($<HTMLButtonElement>('apiChatClaudeNativeLoop').getAttribute('aria-pressed')).toBe('false');
  $<HTMLButtonElement>('apiChatClaudeNativeLoop').click();
  await vi.waitFor(() => expect(api.apiChatSetChatSettings).toHaveBeenCalledWith('session-api', { claudeNativeLoop: true }));
  expect($<HTMLButtonElement>('apiChatClaudeNativeLoop').getAttribute('aria-pressed')).toBe('true');
});

it('offers direct Codex account controls and opens an authentication terminal', async () => {
  const openCliSession = vi.fn();
  const api = apiMock({
    apiChatChatSettings: vi.fn(async () => ({ ok: true, data: { ...view(), engine: 'codex', route: 'direct', routes: ['direct'], approval: 'ask', pending: null } })),
    cliDirectAccount: vi.fn(async () => ({ ok: true, data: { signedIn: false, detail: '' } })),
    cliCreateSession: vi.fn(async () => ({ ok: true, data: { id: 'auth-terminal' } }))
  });
  const chat = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, openCliSession,
    selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  chat.sync();
  await vi.waitFor(() => expect($('apiChatDirectAccountStatus').textContent).toContain('not signed in'));
  $<HTMLButtonElement>('apiChatDirectLogin').click();
  await vi.waitFor(() => expect(api.cliCreateSession).toHaveBeenCalledWith('codex', null, 'codex-login'));
  expect(openCliSession).toHaveBeenCalledWith('auth-terminal');
  const buttons = [...$('apiChatControls').querySelectorAll('button')];
  const again = buttons.find(button => button.textContent === 'Sign in again');
  expect(again).toBeDefined();
  again!.click();
  await vi.waitFor(() => expect(api.cliCreateSession).toHaveBeenCalledTimes(2));
  const logout = buttons.find(button => button.textContent === 'Sign out');
  expect(logout).toBeDefined();
  dom.window.confirm = vi.fn(() => false);
  logout!.click();
  expect(api.cliCreateSession).toHaveBeenCalledTimes(2);
  dom.window.confirm = vi.fn(() => true);
  logout!.click();
  await vi.waitFor(() => expect(api.cliCreateSession).toHaveBeenCalledWith('codex', null, 'codex-logout'));
});

it('offers CLIProxy after ChatGPT in New chat and opens the created API chat in the chat view', async () => {
  const api = { ...apiMock(),
    cliStatus: async () => ({ ok: true as const, data: [] }), cliSessions: async () => ({ ok: true as const, data: [] }),
    listProjects: async () => ({ ok: true as const, data: [] }) } as any;
  let selected: string | null = null;
  const selectChat = vi.fn((id: string) => { selected = id; });
  const showTab = vi.fn();
  let repaint = (): void => undefined;
  const chats = createApiChatUi(api, { showTab, workspace: () => 'project-1', selectChat, selectedChat: () => selected ? { id: selected, conversationId: null } : null }, () => repaint());
  const cli = createCliModulesUi(api, { showTab, openChatView: () => undefined, workspace: () => 'project-1', newChatItems: chats.newChatItems });
  repaint = cli.repaintNewChat;
  await vi.waitFor(() => expect($('newChat').getAttribute('aria-haspopup')).toBe('menu'));
  $('newChat').click();
  const items = await vi.waitFor(() => {
    const found = [...dom.window.document.querySelectorAll<HTMLElement>('[data-row-action^="new-chat-"]')];
    expect(found.length).toBe(2);
    return found;
  });
  expect(items.map(item => item.dataset.rowAction)).toEqual(['new-chat-chatgpt', 'new-chat-engine-cliproxy']);
  expect(items[1]!.textContent).toContain('CLIProxy');
  items[1]!.click();
  await vi.waitFor(() => expect(selectChat).toHaveBeenCalledWith('session-api'));
  expect(api.apiChatCreate).toHaveBeenCalledWith({ projectId: 'project-1' });
  expect(showTab).toHaveBeenCalledWith('chat');
  // The new chat is known as an API chat before the chat list carries its summary.
  chats.sync();
  expect(dom.window.document.querySelector('[data-panel="chat"]')!.classList.contains('is-api-chat')).toBe(true);
  expect($('apiChatLabel').textContent).toBe('CLIProxy · gpt-5');
});

it('offers an enabled local provider and requires explicit model choice before creating its chat', async () => {
  installInAppDialog(dom);
  const local = { id: 'marksllm', label: 'MarksLLM', available: true, enabled: true, hidden: false, detail: '', terminal: null };
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true, data: [...engineList(), local] })),
    marksLlmStatus: vi.fn(async () => ({ ok: true, data: { enabled: true, ollamaRunning: true } })),
    apiChatModels: vi.fn(async () => ({ ok: true, data: { models: [
      { id: 'local:small', label: 'Local compact', modality: 'chat', role: 'general' },
      { id: 'local:large', label: 'Large model', modality: 'chat', role: 'programmer', fit: 'insufficient' },
      { id: 'local:embedding', label: 'Embeddings', modality: 'embedding' }
    ] } })),
    apiChatCreate: vi.fn(async () => ({ ok: true, data: { ...view({ model: 'local:small' }), engine: 'marksllm' } }))
  });
  const chat = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectChat: vi.fn(), selectedChat: () => null });
  await vi.waitFor(() => expect(chat.newChatItems().some(item => item.action === 'new-chat-engine-marksllm')).toBe(true));
  const pending = chat.create(null, 'marksllm' as never);
  const selector = await vi.waitFor(() => {
    const node = dom.window.document.querySelector<HTMLSelectElement>('#localChatModelChoice');
    expect(node).not.toBeNull();
    return node!;
  });
  expect(api.apiChatCreate).not.toHaveBeenCalled();
  expect(dom.window.document.querySelector('.local-model-dialog')?.textContent).toContain('heavy programming');
  expect([...selector.options].map(item => item.value)).toEqual(['', 'local:small', 'local:large']);
  expect(selector.options[1]?.textContent).toContain('General conversation');
  expect(selector.options[2]?.disabled).toBe(true);
  selector.value = 'local:small';
  selector.dispatchEvent(new dom.window.Event('change'));
  (dom.window.document.querySelector('.local-model-dialog .btn-solid') as HTMLButtonElement).click();
  await pending;
  expect(api.apiChatCreate).toHaveBeenCalledWith({ projectId: null, engine: 'marksllm', model: 'local:small' });
  expect(dom.window.document.querySelector('.local-model-dialog')).toBeNull();
  const notice = $('apiChatLocalNotice');
  expect(notice.hidden).toBe(false);
  chat.sync();
  expect(notice.hidden).toBe(true);
});

it('does not create a local chat when the runtime is disabled or no model is authorized', async () => {
  const api = apiMock({ marksLlmStatus: vi.fn(async () => ({ ok: true, data: { enabled: false, ollamaRunning: true } })) });
  const chat = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => null });
  expect(await chat.create(null, 'marksllm' as never)).toBeNull();
  expect(api.apiChatCreate).not.toHaveBeenCalled();
  api.marksLlmStatus.mockResolvedValueOnce({ ok: true, data: { enabled: true, ollamaRunning: true, apiListening: false } });
  expect(await chat.create(null, 'marksllm' as never)).toBeNull();
  expect(api.apiChatModels).not.toHaveBeenCalled();
  api.marksLlmStatus.mockResolvedValueOnce({ ok: true, data: { enabled: true, ollamaRunning: true } });
  api.apiChatModels.mockResolvedValueOnce({ ok: true, data: { models: [] } });
  expect(await chat.create(null, 'marksllm' as never)).toBeNull();
  expect(api.apiChatCreate).not.toHaveBeenCalled();
});

it('shows disabled MarksLLM in the New chat provider list while the local engine is switched off', async () => {
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true, data: [...engineList(),
      { id: 'marksllm', label: 'MarksLLM', available: false, enabled: false, hidden: false, detail: 'Enable MarksLLM in Modules', terminal: null }
    ] }))
  });
  const chat = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => null });
  await vi.waitFor(() => expect(chat.newChatItems().some(item => item.action === 'new-chat-engine-marksllm')).toBe(true));
  const local = chat.newChatItems().find(item => item.action === 'new-chat-engine-marksllm')!;
  expect(local.disabled).toBe(true);
  expect(local.detail?.()).toContain('Enable MarksLLM');
});

it("offers a CLIProxy chat in a project's menu that belongs to that project, not the selected one", async () => {
  const api = apiMock();
  const selectChat = vi.fn();
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => 'selected-project', selectChat, selectedChat: () => null });
  const items = await vi.waitFor(() => {
    const found = chats.projectChatItems('menu-project');
    expect(found).toHaveLength(1);
    return found;
  });
  expect(items[0]!.action).toBe('new-chat-engine-cliproxy');
  expect(items[0]!.label()).toBe('New CLIProxy chat in this project');
  items[0]!.run!();
  await vi.waitFor(() => expect(api.apiChatCreate).toHaveBeenCalledWith({ projectId: 'menu-project' }));
  await vi.waitFor(() => expect(selectChat).toHaveBeenCalledWith('session-api'));
});

it('opens Modules instead of creating a chat while no default model is set', async () => {
  const api = apiMock({ apiChatStatus: vi.fn(async () => ({ ok: true as const, data: { endpoint: 'http://x/v1', model: null, effort: null, favorites: [], recents: [], hasKey: false, detected: null, keyRequired: false } })) });
  const showTab = vi.fn();
  const chats = createApiChatUi(api, { showTab, workspace: () => null });
  await chats.create();
  expect(api.apiChatCreate).not.toHaveBeenCalled();
  expect(showTab).toHaveBeenCalledWith('agents-models');
  expect(dom.window.document.querySelector('.toast')?.textContent).toContain('default CLIProxy model');
});

it('creates the default API chat on MarksAI when Settings selects it', async () => {
  const api = apiMock({ apiChatStatus: vi.fn(async () => ({ ok: true as const, data: {
    endpoint: 'http://127.0.0.1:18081/v1', defaultProvider: 'marksai', model: 'MarksAI-1.0.0', effort: null,
    favorites: [], recents: [], hasKey: false, detected: null, keyRequired: false,
    marksAi: { connected: true, hostId: 'chatmarks:123e4567-e89b-42d3-a456-426614174000', plan: 'default', quotaScope: 'per_installation', dailyLimitUsd: 0.25 }
  } })) });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => null });
  await chats.create();
  expect(api.apiChatCreate).toHaveBeenCalledWith({ projectId: null, engine: 'marksai' });
});

it('asks the user to connect MarksPanel instead of falling back when MarksAI is the disconnected default', async () => {
  const api = apiMock({ apiChatStatus: vi.fn(async () => ({ ok: true as const, data: {
    endpoint: 'http://127.0.0.1:18081/v1', defaultProvider: 'marksai', model: 'MarksAI-1.0.0', effort: null,
    favorites: [], recents: [], hasKey: false, detected: null, keyRequired: false,
    marksAi: { connected: false, hostId: null, plan: null, quotaScope: null, dailyLimitUsd: null }
  } })) });
  const showTab = vi.fn();
  const chats = createApiChatUi(api, { showTab, workspace: () => null, selectedChat: () => null });
  expect(await chats.create()).toBeNull();
  expect(api.apiChatCreate).not.toHaveBeenCalled();
  expect(showTab).toHaveBeenCalledWith('agents-models');
  expect(dom.window.document.querySelector('.toast')?.textContent).toContain('Connect a MarksPanel account to use MarksAI.');
});

it('sends an API chat through apiChatSend and clears the composer; other chats keep the normal path', async () => {
  const api = apiMock();
  let selected = { id: 'session-api', conversationId: 'cosapi-1' };
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => selected });
  chats.sync();
  const normal = vi.fn((event: Event) => event.preventDefault());
  $('composer').addEventListener('submit', normal);
  $<HTMLTextAreaElement>('chatInput').value = '  hello there ';
  submit();
  await vi.waitFor(() => expect(api.apiChatSend).toHaveBeenCalledWith('session-api', 'hello there'));
  await vi.waitFor(() => expect($<HTMLTextAreaElement>('chatInput').value).toBe(''));
  expect(normal).not.toHaveBeenCalled();

  selected = { id: 'session-chatgpt', conversationId: '11111111-1111-4111-8111-111111111111' };
  chats.sync();
  expect(dom.window.document.querySelector('[data-panel="chat"]')!.classList.contains('is-api-chat')).toBe(false);
  $<HTMLTextAreaElement>('chatInput').value = 'to ChatGPT';
  submit();
  expect(normal).toHaveBeenCalledTimes(1);
  expect(api.apiChatSend).toHaveBeenCalledTimes(1);
});

const step = (over: Record<string, unknown> = {}) => ({ id: '00000000-0000-4000-8000-000000000001', engine: 'codex', model: null, effort: null, approval: 'ask', limits: { maxTurnsPerHour: null, maxTokensPerDay: null }, ...over });
/** Opens the Mixed mode modal from the chat header (2.1.49.3) with real dialog close semantics. */
async function openMixed(): Promise<HTMLDialogElement> {
  installInAppDialog(dom);
  const button = await vi.waitFor(() => { const found = $<HTMLButtonElement>('chatMixedMode'); expect(found?.hidden).toBe(false); return found; });
  button.click();
  return vi.waitFor(() => { const found = dom.window.document.querySelector<HTMLDialogElement>('dialog.mixed-mode-dialog'); expect(found?.open).toBe(true); return found!; });
}
const saveMixed = (dialog: HTMLDialogElement) => dialog.querySelector<HTMLButtonElement>('.mixed-mode-save')!.click();
const changeValue = (element: HTMLSelectElement | HTMLInputElement, value: string) => { element.value = value; element.dispatchEvent(new dom.window.Event('change', { bubbles: true })); };
const stepEngines = (dialog: HTMLDialogElement) => [...dialog.querySelectorAll<HTMLSelectElement>('.mixed-step select[aria-label="Engine"]')].map(select => select.value);

it('Mixed mode lives in a modal opened from the header; the chat keeps only the active-engine indicator', async () => {
  const stored = { enabled: false, steps: [step({ route: 'direct', model: 'gpt-6' })] };
  const api = apiMock({
    apiChatMixedGet: vi.fn(async () => ({ ok: true as const, data: stored })),
    apiChatMixedSet: vi.fn(async (_id: string, value: unknown) => ({ ok: true as const, data: value }))
  });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-one', engine: 'cliproxy' as const }) });
  chats.sync();
  await vi.waitFor(() => expect(api.apiChatMixedGet).toHaveBeenCalledWith('session-api'));
  expect(dom.window.document.querySelector('.api-chat-mixed')).toBeNull();
  expect($('chatMixedIndicator').textContent).toBe('Active engine: CLIProxy');
  expect($('chatMixedMode').textContent).toBe('Enable mixed mode');
  expect($('chatMixedMode').closest('.chat-head')).not.toBeNull();
  const dialog = await openMixed();
  expect(dialog.querySelector('.mixed-mode-owner')?.textContent).toContain('CLIProxy');
  const enable = dialog.querySelector<HTMLInputElement>('#mixedModeEnabled')!;
  expect(enable.disabled).toBe(true);
  // Escape (a native cancel) and Cancel close without saving.
  dialog.close();
  await vi.waitFor(() => expect(dialog.isConnected).toBe(false));
  const again = await openMixed();
  again.querySelector<HTMLButtonElement>('.mixed-mode-foot .btn:not(.mixed-mode-save):not(.mixed-mode-add)')!.click();
  await vi.waitFor(() => expect(again.isConnected).toBe(false));
  expect(api.apiChatMixedSet).not.toHaveBeenCalled();
  const third = await openMixed();
  saveMixed(third);
  await vi.waitFor(() => expect(api.apiChatMixedSet).toHaveBeenCalledWith('session-api', expect.objectContaining({ enabled: false, steps: [expect.objectContaining({ engine: 'codex', model: 'gpt-6' })] })));
  await vi.waitFor(() => expect(third.isConnected).toBe(false));
  expect(api.apiChatSend).not.toHaveBeenCalled();
  expect(api.apiChatSetChatSettings).not.toHaveBeenCalled();
  expect(api.apiChatCreate).not.toHaveBeenCalled();
});

it.each([
  ['opencode', ['chatgpt', 'codex', 'claude']],
  ['codex', ['chatgpt', 'claude', 'opencode']],
  ['claude', ['chatgpt', 'codex', 'opencode']]
] as const)('proposes three default steps without duplicating the %s chat engine', async (owner, expected) => {
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'codex', 'claude', 'opencode']) })),
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view(), engine: owner, approval: 'ask', pending: null } })),
    apiChatMixedGet: vi.fn(async () => ({ ok: true as const, data: null })),
    apiChatMixedSet: vi.fn(async (_id: string, value: unknown) => ({ ok: true as const, data: value }))
  });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-one', engine: owner }) });
  chats.sync();
  await vi.waitFor(() => expect(api.apiChatEngines).toHaveBeenCalled());
  await vi.waitFor(() => expect(api.apiChatChatSettings).toHaveBeenCalled());
  await vi.waitFor(() => expect($('chatMixedIndicator').textContent).not.toBe(''));
  const dialog = await openMixed();
  await vi.waitFor(() => expect(stepEngines(dialog)).toEqual(expected));
  // Each CLI step takes its engine's default model from the observed catalog; ChatGPT keeps the account's.
  await vi.waitFor(() => expect([...dialog.querySelectorAll('.mixed-step-toggle')].map(node => node.textContent)).toEqual(
    expected.map((engine, index) => `${index + 1}. ${{ chatgpt: 'ChatGPT web', codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' }[engine]} · ${engine === 'chatgpt' ? 'Account default' : 'claude-sonnet'}`)));
});

it('a ChatGPT web chat gets the button too, proposes CLI engines and can enable the hand-over to them', async () => {
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'codex', 'opencode'], { claude: { available: false, enabled: true, detail: 'Claude Code is not signed in' } }) })),
    apiChatMixedGet: vi.fn(async () => ({ ok: true as const, data: null })),
    apiChatMixedSet: vi.fn(async (_id: string, value: unknown) => ({ ok: true as const, data: value }))
  });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => ({ id: 'chatgpt-session', conversationId: '11111111-1111-4111-8111-111111111111' }) });
  chats.sync();
  await vi.waitFor(() => expect(api.apiChatMixedGet).toHaveBeenCalledWith('chatgpt-session'));
  await vi.waitFor(() => expect(api.apiChatEngines).toHaveBeenCalled());
  expect($('chatMixedIndicator').textContent).toBe('Active engine: ChatGPT web');
  expect($('apiChatControls').hidden).toBe(true);
  const dialog = await openMixed();
  await vi.waitFor(() => expect(stepEngines(dialog)).toEqual(['codex', 'opencode']));
  expect(dialog.querySelector('.mixed-mode-unavailable')?.textContent).toContain('Claude Code: Claude Code is not signed in');
  const claude = dialog.querySelector<HTMLOptionElement>('.mixed-step select[aria-label="Engine"] option[value="claude"]')!;
  expect(claude.disabled).toBe(true);
  expect(claude.textContent).toContain('not signed in');
  // Web -> CLI is live: no "Coming soon", the switch is enabled once every step has an observed model.
  expect(dialog.querySelector<HTMLInputElement>('#mixedModeEnabled')?.disabled).toBe(false);
  expect(dialog.querySelector('.mixed-mode-notice')?.textContent ?? '').not.toMatch(/Coming soon/);
  saveMixed(dialog);
  await vi.waitFor(() => expect(api.apiChatMixedSet).toHaveBeenCalledWith('chatgpt-session', expect.objectContaining({ enabled: false, steps: [expect.objectContaining({ engine: 'codex' }), expect.objectContaining({ engine: 'opencode' })] })));
  await vi.waitFor(() => expect($('chatMixedMode').textContent).toBe('Enable mixed mode'));
});

it('adds a second and third step, reorders, removes and saves them', async () => {
  const stored = { enabled: false, steps: [step({ engine: 'cliproxy', model: 'gpt-5' })] };
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'codex', 'opencode']) })),
    apiChatMixedGet: vi.fn(async () => ({ ok: true as const, data: stored })),
    apiChatMixedSet: vi.fn(async (_id: string, value: unknown) => ({ ok: true as const, data: value }))
  });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-one', engine: 'cliproxy' as const }) });
  chats.sync();
  await vi.waitFor(() => expect(api.apiChatMixedGet).toHaveBeenCalledWith('session-api'));
  await vi.waitFor(() => expect(api.apiChatEngines).toHaveBeenCalled());
  const dialog = await openMixed();
  const add = dialog.querySelector<HTMLButtonElement>('.mixed-mode-add')!;
  expect(add.closest('.mixed-mode-foot')).not.toBeNull();
  add.click();
  add.click();
  expect(stepEngines(dialog)).toEqual(['cliproxy', 'chatgpt', 'codex']);
  // A new step opens expanded; an existing one stays a compact row until expanded.
  const rows = [...dialog.querySelectorAll<HTMLElement>('.mixed-step')];
  expect(rows[0]!.querySelector<HTMLElement>('.mixed-step-fields')!.hidden).toBe(true);
  expect(rows[2]!.querySelector<HTMLElement>('.mixed-step-fields')!.hidden).toBe(false);
  rows[0]!.querySelector<HTMLButtonElement>('.mixed-step-toggle')!.click();
  expect(dialog.querySelector('.mixed-step .mixed-step-toggle')?.getAttribute('aria-expanded')).toBe('true');
  dialog.querySelectorAll<HTMLButtonElement>('.mixed-step')[2]!.querySelector<HTMLButtonElement>('[aria-label="Move step up"]')!.click();
  expect(stepEngines(dialog)).toEqual(['cliproxy', 'codex', 'chatgpt']);
  add.click();
  expect(stepEngines(dialog)).toEqual(['cliproxy', 'codex', 'chatgpt', 'opencode']);
  dialog.querySelectorAll<HTMLButtonElement>('.mixed-step')[3]!.querySelector<HTMLButtonElement>('[aria-label="Remove step"]')!.click();
  await vi.waitFor(() => expect(dialog.querySelectorAll('.mixed-step')[1]?.querySelector('.mixed-step-toggle')?.textContent).toBe('2. Codex · claude-sonnet'));
  expect(api.apiChatMixedSet).not.toHaveBeenCalled();
  saveMixed(dialog);
  await vi.waitFor(() => expect(api.apiChatMixedSet).toHaveBeenCalledWith('session-api', expect.objectContaining({ steps: [
    expect.objectContaining({ engine: 'cliproxy', model: 'gpt-5' }), expect.objectContaining({ engine: 'codex', model: 'claude-sonnet' }), expect.objectContaining({ engine: 'chatgpt', model: null })] })));
  const saved = (api.apiChatMixedSet.mock.calls[0] as any)[1];
  const { mixedChatSchema } = await import('../src/shared/mixed-mode.js');
  expect(mixedChatSchema.safeParse(saved).success).toBe(true);
});

it('shows routes only for routed engine steps and loads their route-specific catalogs', async () => {
  const stored = { enabled: false, steps: [step({ route: 'direct', model: 'gpt-5' })] };
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'codex'], { codex: { router: true } }) })),
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view(), engine: 'codex', route: 'direct', approval: 'ask', pending: null } })),
    apiChatMixedGet: vi.fn(async () => ({ ok: true as const, data: stored })),
    apiChatMixedSet: vi.fn(async (_id: string, value: unknown) => ({ ok: true as const, data: value }))
  });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-one', engine: 'codex' as const }) });
  chats.sync();
  await vi.waitFor(() => expect(api.apiChatMixedGet).toHaveBeenCalledWith('session-api'));
  await vi.waitFor(() => expect(api.apiChatEngines).toHaveBeenCalled());
  const dialog = await openMixed();
  await vi.waitFor(() => expect(dialog.querySelector<HTMLSelectElement>('select[aria-label="Route"] option[value="router"]')?.disabled).toBe(false));
  changeValue(dialog.querySelector<HTMLSelectElement>('select[aria-label="Route"]')!, 'router');
  await vi.waitFor(() => expect(api.apiChatModels).toHaveBeenCalledWith('', 0, 200, false, 'codex', 'router'));
  saveMixed(dialog);
  await vi.waitFor(() => expect(api.apiChatMixedSet).toHaveBeenCalledWith('session-api', expect.objectContaining({ steps: [expect.objectContaining({ engine: 'codex', route: 'router', model: null })] })));
  expect(api.apiChatModels).toHaveBeenCalledWith('', 0, 200, false, 'codex', 'direct');
  expect(api.apiChatSetChatSettings).not.toHaveBeenCalled();
});

it('keeps an unavailable engine or saved router route visible but disabled and blocks opt-in', async () => {
  const stored = { enabled: false, steps: [step({ route: 'router', model: 'old-router-model' }), step({ id: '00000000-0000-4000-8000-000000000002', engine: 'opencode' })] };
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'codex'], { opencode: { available: false, enabled: true } }) })),
    apiChatMixedGet: vi.fn(async () => ({ ok: true as const, data: stored })),
    apiChatMixedSet: vi.fn()
  });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-one', engine: 'cliproxy' as const }) });
  chats.sync();
  await vi.waitFor(() => expect(api.apiChatMixedGet).toHaveBeenCalledWith('session-api'));
  await vi.waitFor(() => expect(api.apiChatEngines).toHaveBeenCalled());
  const dialog = await openMixed();
  const route = dialog.querySelector<HTMLSelectElement>('select[aria-label="Route"]')!;
  expect([...route.options].map(option => [option.value, option.disabled])).toEqual([['direct', false], ['router', true]]);
  const second = dialog.querySelectorAll('.mixed-step')[1]!.querySelector<HTMLSelectElement>('select[aria-label="Engine"]')!;
  expect(second.querySelector<HTMLOptionElement>('option[value="opencode"]')?.disabled).toBe(true);
  expect(dialog.querySelector('.mixed-step select[aria-label="Model"] option:disabled')?.textContent).toBe('Model is not in the observed catalog');
  expect(dialog.querySelector<HTMLInputElement>('#mixedModeEnabled')?.disabled).toBe(true);
  changeValue(second, 'opencode');
  expect(stepEngines(dialog)).toEqual(['codex', 'opencode']);
  expect(api.apiChatMixedSet).not.toHaveBeenCalled();
});

it('disables the model selector when the observed catalog contains only literal default', async () => {
  const stored = { enabled: false, steps: [step({ route: 'direct' })] };
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'codex']) })),
    apiChatModels: vi.fn(async () => ({ ok: true as const, data: { total: 1, models: [{ id: 'default', ownedBy: 'openai', modality: 'chat', favorite: false, recent: false, availability: null }] } })),
    apiChatMixedGet: vi.fn(async () => ({ ok: true as const, data: stored })),
    apiChatMixedSet: vi.fn()
  });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-one', engine: 'cliproxy' as const }) });
  chats.sync();
  await vi.waitFor(() => expect(api.apiChatMixedGet).toHaveBeenCalledWith('session-api'));
  await vi.waitFor(() => expect(api.apiChatEngines).toHaveBeenCalled());
  const dialog = await openMixed();
  await vi.waitFor(() => expect(api.apiChatModels).toHaveBeenCalledWith('', 0, 200, false, 'codex', 'direct'));
  await vi.waitFor(() => expect(dialog.querySelector<HTMLSelectElement>('select[aria-label="Model"]')?.options[0]?.textContent).toBe('No observed models available'));
  const model = dialog.querySelector<HTMLSelectElement>('select[aria-label="Model"]')!;
  expect(model.disabled).toBe(true);
  expect(model.options).toHaveLength(1);
  expect(dialog.querySelector<HTMLInputElement>('#mixedModeEnabled')?.disabled).toBe(true);
});

it('holds a draft invalid while its catalog is loading, then accepts only an observed choice and saves it enabled', async () => {
  let finishCatalog!: (value: unknown) => void;
  const catalogReply = new Promise(resolve => { finishCatalog = resolve; });
  const stored = { enabled: false, steps: [step({ route: 'direct' })] };
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'codex']) })),
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view(), engine: 'codex', route: 'direct', approval: 'ask', pending: null } })),
    apiChatModels: vi.fn(() => catalogReply),
    apiChatMixedGet: vi.fn(async () => ({ ok: true as const, data: stored })),
    apiChatMixedSet: vi.fn(async (_id: string, value: any) => ({ ok: true as const, data: value }))
  });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-one', engine: 'codex' as const }) });
  chats.sync();
  await vi.waitFor(() => expect(api.apiChatMixedGet).toHaveBeenCalledWith('session-api'));
  await vi.waitFor(() => expect(api.apiChatEngines).toHaveBeenCalled());
  const dialog = await openMixed();
  expect(dialog.querySelector<HTMLInputElement>('#mixedModeEnabled')?.disabled).toBe(true);
  expect(dialog.querySelector<HTMLSelectElement>('select[aria-label="Model"]')?.disabled).toBe(true);
  finishCatalog({ ok: true, data: { total: 1, models: [{ id: 'gpt-observed', ownedBy: 'openai', modality: 'chat', favorite: false, recent: false, availability: null }] } });
  await vi.waitFor(() => expect(dialog.querySelector<HTMLSelectElement>('select[aria-label="Model"]')?.disabled).toBe(false));
  changeValue(dialog.querySelector<HTMLSelectElement>('select[aria-label="Model"]')!, 'gpt-observed');
  const enable = dialog.querySelector<HTMLInputElement>('#mixedModeEnabled')!;
  expect(enable.disabled).toBe(false);
  enable.checked = true; enable.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  saveMixed(dialog);
  await vi.waitFor(() => expect(api.apiChatMixedSet).toHaveBeenCalledWith('session-api', expect.objectContaining({ enabled: true, steps: [expect.objectContaining({ model: 'gpt-observed' })] })));
  await vi.waitFor(() => expect($('chatMixedMode').textContent).toBe('Mixed mode on'));
  expect(api.apiChatSetChatSettings).not.toHaveBeenCalled();
  expect(api.apiChatSend).not.toHaveBeenCalled();
});

it('routes Ctrl+Shift+Enter through the CLI engine instead of the ChatGPT delivery shortcut', async () => {
  const api = apiMock();
  let selected = { id: 'session-api', conversationId: 'cosapi-1' };
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => selected });
  chats.sync();
  const normalShortcut = vi.fn();
  $('chatInput').addEventListener('keydown', normalShortcut);
  $<HTMLTextAreaElement>('chatInput').value = 'continue with Codex';
  const shortcut = () => new dom.window.KeyboardEvent('keydown', {
    key: 'Enter', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true
  });
  $('chatInput').dispatchEvent(shortcut());
  await vi.waitFor(() => expect(api.apiChatSend).toHaveBeenCalledWith('session-api', 'continue with Codex'));
  expect(normalShortcut).not.toHaveBeenCalled();

  selected = { id: 'chatgpt-session', conversationId: '11111111-1111-4111-8111-111111111111' };
  chats.sync();
  $('chatInput').dispatchEvent(shortcut());
  expect(normalShortcut).toHaveBeenCalledTimes(1);
  expect(api.apiChatSend).toHaveBeenCalledTimes(1);
});

it('does not show per-chat Codex folder or network permission controls in the chat header', async () => {
  const api = apiMock({
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: {
      ...view(), engine: 'codex', codexExtraWritableRoots: ['legacy-root'], codexAllowNetwork: true
    } }))
  });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null,
    selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1', engine: 'codex' }) });
  chats.sync();
  await vi.waitFor(() => expect(api.apiChatChatSettings).toHaveBeenCalledWith('session-api'));
  expect($('apiChatCodexExtraWritableRoots')).toBeNull();
  expect($('apiChatCodexAllowNetwork')).toBeNull();
});

it('keeps the text and says why when an API send fails or carries attachments', async () => {
  const api = apiMock({ apiChatSend: vi.fn(async () => ({ ok: false as const, error: 'This chat is still answering' })) });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  chats.sync();
  $<HTMLTextAreaElement>('chatInput').value = 'again';
  submit();
  await vi.waitFor(() => expect(dom.window.document.querySelector('.toast')?.textContent).toBe('This chat is still answering'));
  expect($<HTMLTextAreaElement>('chatInput').value).toBe('again');
  $('composerImages').append(dom.window.document.createElement('div'));
  submit();
  expect(api.apiChatSend).toHaveBeenCalledTimes(1);
  expect(dom.window.document.querySelector('.toast')?.textContent).toContain('Attachments are not available');
});

it('offers to close an attached Claude Code terminal and continue here, and only then sends with the take-back', async () => {
  const { ENGINE_TERMINAL_OPEN_IN_APP, ENGINE_TERMINAL_OPEN_ELSEWHERE } = await import('../src/shared/agent-engine.js');
  let refusal = ENGINE_TERMINAL_OPEN_IN_APP;
  const apiChatSend = vi.fn(async (_id: string, _text: string, options?: { takeBackTerminal?: true }) => options?.takeBackTerminal
    ? { ok: true as const, data: { turnId: 'turn-2' } } : { ok: false as const, error: refusal });
  const api = apiMock({ apiChatSend, apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view({ model: 'opus' }), engine: 'claude', approval: 'ask', pending: null } })) });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  chats.sync();
  $<HTMLTextAreaElement>('chatInput').value = 'continue the refactor';
  submit();
  const offer = $('apiChatTakeBack');
  await vi.waitFor(() => expect(offer.hidden).toBe(false));
  // Nothing closed yet: the refusal only offers the action, the text stays in the composer.
  expect(apiChatSend).toHaveBeenCalledTimes(1);
  expect(apiChatSend).toHaveBeenLastCalledWith('session-api', 'continue the refactor');
  expect(offer.textContent).toContain(ENGINE_TERMINAL_OPEN_IN_APP);
  expect($('apiChatTakeBackConfirm').textContent).toBe('Close the terminal and continue here');
  expect($<HTMLTextAreaElement>('chatInput').value).toBe('continue the refactor');
  expect(dom.window.document.querySelector('.toast')).toBeNull();
  // Cancel keeps the terminal; a terminal outside the app says it will be closed too.
  (offer.querySelector('button:not(.primary)') as HTMLButtonElement).click();
  expect(offer.hidden).toBe(true);
  refusal = ENGINE_TERMINAL_OPEN_ELSEWHERE;
  submit();
  await vi.waitFor(() => expect(offer.hidden).toBe(false));
  expect(offer.textContent).toContain('outside the app');
  $('apiChatTakeBackConfirm').click();
  await vi.waitFor(() => expect(apiChatSend).toHaveBeenLastCalledWith('session-api', 'continue the refactor', { takeBackTerminal: true }));
  await vi.waitFor(() => expect(offer.hidden).toBe(true));
  expect($<HTMLTextAreaElement>('chatInput').value).toBe('');
  expect(apiChatSend).toHaveBeenCalledTimes(3);
});

it('stops the running API turn from the Stop button', async () => {
  const api = apiMock();
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  chats.sync();
  $('chatSend').dataset.action = 'stop';
  submit($('chatSend'));
  await vi.waitFor(() => expect(api.apiChatStop).toHaveBeenCalledWith('session-api'));
  expect(api.apiChatSend).not.toHaveBeenCalled();
});

it('lists chat models with favorites first and saves model and effort for the chat', async () => {
  const api = apiMock();
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  chats.sync();
  const model = $<HTMLSelectElement>('apiChatComposerModel');
  await vi.waitFor(() => expect([...model.options].map(option => option.value)).toEqual(['claude-sonnet', 'gpt-5']));
  await vi.waitFor(() => expect(model.disabled).toBe(false));
  expect(model.value).toBe('gpt-5');
  expect(model.options[0]!.textContent).toBe('★ claude-sonnet');
  model.value = 'claude-sonnet';
  model.dispatchEvent(new dom.window.Event('change'));
  await vi.waitFor(() => expect(api.apiChatSetChatSettings).toHaveBeenCalledWith('session-api', { model: 'claude-sonnet' }));
  await vi.waitFor(() => expect($('apiChatLabel').textContent).toBe('CLIProxy · claude-sonnet'));
  const effort = $<HTMLSelectElement>('apiChatComposerEffort');
  await vi.waitFor(() => expect(effort.disabled).toBe(false));
  effort.value = 'high';
  effort.dispatchEvent(new dom.window.Event('change'));
  await vi.waitFor(() => expect(api.apiChatSetChatSettings).toHaveBeenCalledWith('session-api', { effort: 'high' }));
  effort.value = '';
  effort.dispatchEvent(new dom.window.Event('change'));
  await vi.waitFor(() => expect(api.apiChatSetChatSettings).toHaveBeenCalledWith('session-api', { effort: null }));
});

it('hides the ChatGPT-only composer controls for API chats only', () => {
  const api = apiMock();
  let selected: { id: string; conversationId: string } | null = { id: 'session-api', conversationId: 'cosapi-1' };
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => selected });
  const style = dom.window.document.createElement('style');
  style.textContent = [...readFileSync('src/renderer/settings.css', 'utf8').matchAll(/^\.is-api-chat :is\([^]*?\}/gm)].map(match => match[0]).join('\n');
  dom.window.document.head.append(style);
  chats.sync();
  const panel = dom.window.document.querySelector('[data-panel="chat"]')!;
  expect(panel.classList.contains('is-api-chat')).toBe(true);
  expect($('apiChatControls').hidden).toBe(false);
  for (const id of ['attachmentMenu', 'modelMenu']) expect(dom.window.getComputedStyle($(id)).display).toBe('none');
  const css = readFileSync('src/renderer/settings.css', 'utf8');
  for (const id of ['#composerSettings', '#createPlan', '#contextMeter', '#sendOptions', '#activeGoalRow', '#skillPicker']) expect(css).toMatch(new RegExp(`\\.is-api-chat :is\\([^)]*${id}`));
  selected = null;
  chats.sync();
  expect(panel.classList.contains('is-api-chat')).toBe(false);
  expect($('apiChatControls').hidden).toBe(true);
  expect(dom.window.getComputedStyle($('modelMenu')).display).not.toBe('none');
});

it('shows a pending edit or command, answers exactly that approval and switches the approval mode', async () => {
  const pending = { approvalId: '0f1e2d3c-aaaa-4bbb-8ccc-0123456789ab', turnId: 'api-1', toolCallId: 'call_1', tool: 'apply_patch',
    summary: '4 patch lines', files: ['add /work/made.txt'], requestedAt: 1 };
  let current: any = { ...view({ running: true }), approval: 'ask', pending };
  const api = apiMock({
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: current })),
    apiChatApprove: vi.fn(async () => { current = { ...current, pending: null }; return { ok: true as const, data: current }; }),
    apiChatSetChatSettings: vi.fn(async (_id: string, settings: object) => { current = { ...current, ...settings }; return { ok: true as const, data: current }; })
  });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  chats.sync();
  const card = $('apiChatApproval');
  await vi.waitFor(() => expect(card.hidden).toBe(false));
  expect(card.textContent).toContain('apply_patch');
  expect(card.textContent).toContain('add /work/made.txt');
  expect([...card.querySelectorAll('button')].filter(button => !button.hidden).map(button => button.textContent)).toEqual(['Approve', 'Deny', "Approve and don't ask again in this chat"]);
  card.querySelector<HTMLButtonElement>('[data-decision="deny"]')!.click();
  await vi.waitFor(() => expect(api.apiChatApprove).toHaveBeenCalledWith('session-api', pending.approvalId, 'deny'));
  await vi.waitFor(() => expect(card.hidden).toBe(true));
  const mode = $<HTMLSelectElement>('apiChatComposerApproval');
  expect(mode.value).toBe('ask');
  mode.value = 'auto';
  mode.dispatchEvent(new dom.window.Event('change'));
  await vi.waitFor(() => expect(api.apiChatSetChatSettings).toHaveBeenCalledWith('session-api', { approval: 'auto' }));
  await vi.waitFor(() => expect(mode.value).toBe('auto'));
});

it.each(['codex','claude'] as const)('shows complete suspicious %s action and reserves its confirmation for the trusted preload click',async engine=>{
  const pending={approvalId:'0f1e2d3c-aaaa-4bbb-8ccc-0123456789ab',turnId:'turn-1',toolCallId:'tool-1',
    tool:engine==='codex'?'exec_command':'Bash',summary:'Dangerous command',files:[],
    requestedAt:Date.now(),suspicious:true,suspiciousReason:'destructive',
    suspiciousAction:JSON.stringify({command:'rm -rf /synthetic/test',cwd:'/synthetic'})};
  const api=apiMock({apiChatChatSettings:vi.fn(async()=>({ok:true,data:{...view({running:true}),engine,pending,approval:'auto'}})),
    apiChatApprove:vi.fn()});
  const chats=createApiChatUi(api,{showTab:vi.fn(),workspace:()=>null,selectedChat:()=>({id:'session-api',conversationId:'cosapi-1',engine})});
  chats.sync();
  await vi.waitFor(()=>expect($('apiChatApproval').hidden).toBe(false));
  const card=$('apiChatApproval');
  expect(card.textContent).toContain('destructive');
  expect(card.textContent).toContain('rm -rf /synthetic/test');
  expect(card.textContent).not.toContain('approve in the original chat');
  const confirmation=$<HTMLButtonElement>('apiChatSuspiciousConfirm');
  expect(confirmation.hidden).toBe(false);
  expect(confirmation.disabled).toBe(false);
  expect(confirmation.dataset).toMatchObject({sessionId:'session-api',approvalId:pending.approvalId});
  expect(card.querySelector<HTMLButtonElement>('[data-decision="approve"]')!.disabled).toBe(true);
  expect(card.querySelector<HTMLButtonElement>('[data-decision="always"]')!.disabled).toBe(true);
  expect(card.querySelector<HTMLButtonElement>('[data-decision="prefix"]')!.disabled).toBe(true);
  expect(card.querySelector<HTMLButtonElement>('[data-decision="deny"]')!.disabled).toBe(false);
  confirmation.click();
  await Promise.resolve();
  expect(api.apiChatApprove).not.toHaveBeenCalled();
});

it('does not promise persistent Always approval on a Claude Code card, including after repaint', async () => {
  const cardRequest = { approvalId: 'abc-123', turnId: 'api-1', toolCallId: 'toolu_1', tool: 'Bash',
    summary: 'echo hi', files: [], requestedAt: 1 };
  const api = apiMock({ apiChatApprove: vi.fn(), apiChatChatSettings: vi.fn(async () => ({ ok: true, data: {
    ...view({ running: true }), engine: 'claude', pending: cardRequest, approval: 'ask'
  } })) });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null,
    selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1', engine: 'claude' }) });
  chats.sync();
  await vi.waitFor(() => expect($('apiChatApproval').hidden).toBe(false));
  const always = $('apiChatApproval').querySelector<HTMLButtonElement>('[data-decision="always"]')!;
  expect(always.hidden).toBe(true);
  chats.sync();
  expect(always.hidden).toBe(true);
  always.click();
  expect(api.apiChatApprove).not.toHaveBeenCalled();
  expect([...$('apiChatApproval').querySelectorAll('button')].filter(button => !button.hidden)
    .map(button => button.textContent)).toEqual(['Approve', 'Deny']);
});

it('offers Codex session-prefix approval only with server eligibility and permits revocation', async () => {
  const pending = { approvalId: '0f1e2d3c-aaaa-4bbb-8ccc-0123456789ac',
    turnId: 'api-1', toolCallId: 'item-1', tool: 'exec_command',
    summary: 'git status --short', files: [], requestedAt: 1, codexPrefix: 'git status' };
  let current: any = { ...view({ running: true }), engine: 'codex', approval: 'ask', pending, codexApprovedPrefixes: [] };
  const api = apiMock({
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: current })),
    apiChatApprove: vi.fn(async () => {
      current = { ...current, pending: null, codexApprovedPrefixes: ['git status'] };
      return { ok: true as const, data: current };
    }),
    apiChatSetChatSettings: vi.fn(async () => {
      current = { ...current, codexApprovedPrefixes: [] };
      return { ok: true as const, data: current };
    })
  });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null,
    selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1', engine: 'codex' }) });
  chats.sync();
  const card = $('apiChatApproval');
  const prefix = card.querySelector<HTMLButtonElement>('[data-decision="prefix"]')!;
  await vi.waitFor(() => expect(card.hidden).toBe(false));
  expect(prefix.hidden).toBe(false);
  prefix.click();
  await vi.waitFor(() => expect(api.apiChatApprove).toHaveBeenCalledWith('session-api', pending.approvalId, 'prefix'));
  const revoke = $<HTMLButtonElement>('apiChatRevokeCodexPrefixes');
  await vi.waitFor(() => expect(revoke.hidden).toBe(false));
  revoke.click();
  await vi.waitFor(() => expect(api.apiChatSetChatSettings).toHaveBeenCalledWith('session-api', { codexRevokePrefixes: true }));
  await vi.waitFor(() => expect(revoke.hidden).toBe(true));
});

it('offers the engines main reports available, in New chat and in a project menu', async () => {
  const api = apiMock({ apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'codex']) })) });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => 'project-1', selectChat: vi.fn(), selectedChat: () => null });
  await vi.waitFor(() => expect(chats.newChatItems()).toHaveLength(2));
  expect(chats.newChatItems().map(item => `${item.action}=${item.label()}`)).toEqual(['new-chat-engine-cliproxy=CLIProxy', 'new-chat-engine-codex=Codex']);
  expect(chats.newChatItems()[1]!.title!()).toBe('Chat with Codex');
  expect(chats.projectChatItems('menu-project').map(item => item.label())).toEqual(['New CLIProxy chat in this project', 'New Codex chat in this project']);
  // A CLI engine needs no CLIProxy setup: the chat is created on that engine, in that project.
  chats.projectChatItems('menu-project')[1]!.run!();
  await vi.waitFor(() => expect(api.apiChatCreate).toHaveBeenCalledWith({ projectId: 'menu-project', engine: 'codex' }));
  expect(api.apiChatStatus).toHaveBeenCalledTimes(0);
});

it('lists an enabled but unavailable engine as a disabled item with its reason, and never a hidden or switched-off one', async () => {
  const api = apiMock({ apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'claude'], {
    codex: { enabled: true, detail: 'Codex is not signed in. Run "codex login" in a terminal.' },
    // The retired MarksCode is hidden even with its module on.
    markscode: { enabled: true, hidden: true, detail: 'MarksCode chats are read-only. New chats use OpenCode.' }
  }) })) });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => 'project-1', selectChat: vi.fn(), selectedChat: () => null });
  await vi.waitFor(() => expect(chats.newChatItems()).toHaveLength(3));
  const items = chats.newChatItems();
  expect(items.map(item => `${item.action}:${item.disabled === true}`)).toEqual(['new-chat-engine-cliproxy:false', 'new-chat-engine-codex:true', 'new-chat-engine-claude:false']);
  expect(items[1]!.detail!()).toBe('Codex is not signed in. Run "codex login" in a terminal.');
  expect(items[1]!.title!()).toBe(items[1]!.detail!());
  expect(items[2]!.detail).toBeUndefined();
  const project = chats.projectChatItems('p');
  expect(project.map(item => `${item.action}:${item.disabled === true}`)).toEqual(['new-chat-engine-cliproxy:false', 'new-chat-engine-codex:true', 'new-chat-engine-claude:false']);
  // In the real menu the reason is the item's second line and the item cannot be picked.
  const api2 = { ...api, cliStatus: async () => ({ ok: true as const, data: [] }), cliSessions: async () => ({ ok: true as const, data: [] }), listProjects: async () => ({ ok: true as const, data: [] }) } as any;
  createCliModulesUi(api2, { showTab: vi.fn(), openChatView: () => undefined, workspace: () => null, newChatItems: chats.newChatItems });
  await vi.waitFor(() => expect($('newChat').getAttribute('aria-haspopup')).toBe('menu'));
  $('newChat').click();
  const codex = await vi.waitFor(() => {
    const found = dom.window.document.querySelector<HTMLButtonElement>('[data-row-action="new-chat-engine-codex"]');
    expect(found).not.toBeNull();
    return found!;
  });
  expect(codex.disabled).toBe(true);
  expect(codex.querySelector('.row-menu-detail')?.textContent).toContain('not signed in');
  expect(dom.window.document.querySelector('[data-row-action="new-chat-engine-markscode"]')).toBeNull();
  codex.click();
  expect(api.apiChatCreate).not.toHaveBeenCalled();
});

it('offers nothing before the registry answers or when it fails', async () => {
  const api = apiMock({ apiChatEngines: vi.fn(async () => ({ ok: false as const, error: 'Window not authorized' })) });
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null });
  expect(chats.newChatItems()).toEqual([]);
  await vi.waitFor(() => expect(api.apiChatEngines).toHaveBeenCalled());
  await chats.refresh();
  expect(chats.newChatItems()).toEqual([]);
  expect(chats.projectChatItems('p')).toEqual([]);
});

it("names the chat's engine in the header and loads that engine's models", async () => {
  const api = apiMock({
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view({ model: 'gpt-6-codex' }), engine: 'codex', approval: 'ask', pending: null } })),
    apiChatModels: vi.fn(async () => ({ ok: true as const, data: { total: 1, models: [{ id: 'gpt-6-codex', ownedBy: 'openai', modality: 'chat', favorite: false, recent: false, availability: null }] } }))
  });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  chats.sync();
  await vi.waitFor(() => expect($('apiChatLabel').textContent).toBe('Codex · gpt-6-codex · direct'));
  await vi.waitFor(() => expect(api.apiChatModels).toHaveBeenCalledWith('', 0, 200, false, 'codex', 'direct'));
  await vi.waitFor(() => expect([...$<HTMLSelectElement>('apiChatComposerModel').options].map(option => option.value)).toEqual(['gpt-6-codex']));
  // Without a detected router there is nothing to choose.
  expect($('apiChatComposerRoute').hidden).toBe(true);
});

it('offers the route of a Codex or Claude Code chat when a router is detected, with each route\'s versioned models', async () => {
  let current: Record<string, unknown> = { ...view({ model: 'opus' }), engine: 'claude', approval: 'ask', pending: null, route: 'direct', routes: ['direct', 'router'] };
  const models: Record<string, unknown[]> = {
    direct: [{ id: 'opus', label: 'opus (claude-opus-5-5)', ownedBy: 'anthropic', modality: 'chat', favorite: false, recent: false, availability: null },
      { id: 'haiku', label: 'haiku (claude-haiku-5-5)', ownedBy: 'anthropic', modality: 'chat', favorite: false, recent: false, availability: null }],
    router: [{ id: 'Local/router-model', ownedBy: 'anthropic', modality: 'chat', favorite: false, recent: false, availability: null }]
  };
  const api = apiMock({
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: current })),
    apiChatSetChatSettings: vi.fn(async (_id: string, settings: { route?: string }) => {
      current = { ...current, ...settings, ...(settings.route === 'router' ? { model: 'Local/router-model' } : {}) };
      return { ok: true as const, data: current };
    }),
    apiChatModels: vi.fn(async (_q: string, _o: number, _l: number, _r: boolean, _engine: string, route: string) => ({ ok: true as const, data: { total: models[route]!.length, models: models[route] } }))
  });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  chats.sync();
  const select = $<HTMLSelectElement>('apiChatComposerRoute');
  await vi.waitFor(() => expect($('apiChatLabel').textContent).toBe('Claude Code · opus (claude-opus-5-5) · direct'));
  expect(select.hidden).toBe(false);
  expect([...select.options].map(option => [option.value, option.textContent])).toEqual([['direct', 'CLI account (direct)'], ['router', 'Via Claude Code Router']]);
  expect(select.value).toBe('direct');
  const group = $<HTMLSelectElement>('apiChatComposerModel').querySelector('optgroup')!;
  expect(group.label).toBe('CLI account (direct)');
  expect([...group.querySelectorAll('option')].map(option => option.textContent)).toEqual(['opus (claude-opus-5-5)', 'haiku (claude-haiku-5-5)']);

  select.value = 'router';
  select.dispatchEvent(new dom.window.Event('change'));
  await vi.waitFor(() => expect(api.apiChatSetChatSettings).toHaveBeenCalledWith('session-api', { route: 'router' }));
  await vi.waitFor(() => expect($('apiChatLabel').textContent).toBe('Claude Code · Local/router-model · via Claude Code Router'));
  expect(api.apiChatModels).toHaveBeenCalledWith('', 0, 200, false, 'claude', 'router');
  await vi.waitFor(() => expect($<HTMLSelectElement>('apiChatComposerModel').querySelector('optgroup')!.label).toBe('Via Claude Code Router'));

  // Between turns only.
  current = { ...current, running: true };
  chats.sync();
  await chats.refresh();
  api.onSessionChanged.mock.calls[0][0]({ sessionIds: ['session-api'] });
  await vi.waitFor(() => expect(select.disabled).toBe(true));
});

it('tells a router chat why its router cannot answer and offers only the move to direct', async () => {
  let current: Record<string, unknown> = { ...view({ model: 'gpt-6-codex' }), engine: 'codex', approval: 'ask', pending: null, route: 'router', routes: ['direct'], routeNotice: 'not_installed' };
  const api = apiMock({
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: current })),
    apiChatSetChatSettings: vi.fn(async (_id: string, settings: { route?: string }) => {
      current = { ...current, ...settings, routes: [], routeNotice: undefined };
      return { ok: true as const, data: current };
    }),
    apiChatModels: vi.fn(async () => ({ ok: true as const, data: { total: 0, models: [] } }))
  });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  chats.sync();
  const select = $<HTMLSelectElement>('apiChatComposerRoute');
  const notice = $('apiChatRouteNotice');
  await vi.waitFor(() => expect(notice.hidden).toBe(false));
  expect(notice.textContent).toBe('Claude Code Router is not installed. Install it from Settings > Modules. This Codex chat cannot answer until then; switch to "CLI account (direct)" to continue in a new Codex thread.');
  expect(select.hidden).toBe(false);
  expect(select.value).toBe('router');
  // The stored choice stays visible; switching to it again is not offered until the router answers.
  expect([...select.options].map(option => [option.value, option.disabled])).toEqual([['direct', false], ['router', false]]);
  select.value = 'direct';
  select.dispatchEvent(new dom.window.Event('change'));
  await vi.waitFor(() => expect(api.apiChatSetChatSettings).toHaveBeenCalledWith('session-api', { route: 'direct' }));
  await vi.waitFor(() => expect(notice.hidden).toBe(true));
  expect(select.hidden).toBe(true);
});

it('offers an OpenCode chat once main reports it available, and opens its live terminal through the shared seam', async () => {
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'opencode']) })),
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view({ model: 'anthropic/sonnet-5' }), engine: 'opencode', approval: 'ask', pending: null, running: true } })),
    apiChatTerminal: vi.fn(async () => ({ ok: true as const, data: { cliSessionId: 'cli-opencode-1' } }))
  });
  const openCliSession = vi.fn();
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => 'project-1', selectChat: vi.fn(), selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }), openCliSession });
  await vi.waitFor(() => expect(chats.newChatItems()).toHaveLength(2));
  expect(chats.newChatItems().map(item => `${item.action}=${item.label()}`)).toEqual(['new-chat-engine-cliproxy=CLIProxy', 'new-chat-engine-opencode=OpenCode']);
  expect(chats.projectChatItems('menu-project').map(item => item.label())).toEqual(['New CLIProxy chat in this project', 'New OpenCode chat in this project']);
  chats.sync();
  await vi.waitFor(() => expect($('apiChatLabel').textContent).toBe('OpenCode · anthropic/sonnet-5'));
  const button = $<HTMLButtonElement>('apiChatTerminal');
  await vi.waitFor(() => expect(button.hidden).toBe(false));
  // Live: the TUI attaches to the same server session, so it opens while a turn runs.
  expect(button.disabled).toBe(false);
  expect(button.title).toBe("Open this chat's OpenCode session in a terminal");
  button.click();
  await vi.waitFor(() => expect(openCliSession).toHaveBeenCalledWith('cli-opencode-1'));
  expect(api.apiChatTerminal).toHaveBeenCalledWith('session-api');
});

it("opens a Codex chat's live terminal even while it answers, and limits efforts to the model's own", async () => {
  const api = apiMock({
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view({ model: 'gpt-6-codex' }), engine: 'codex', approval: 'ask', pending: null, running: true } })),
    apiChatModels: vi.fn(async () => ({ ok: true as const, data: { total: 1, models: [{ id: 'gpt-6-codex', ownedBy: 'openai', modality: 'chat', favorite: false, recent: false, availability: null, efforts: ['low', 'medium'] }] } })),
    apiChatTerminal: vi.fn(async () => ({ ok: true as const, data: { cliSessionId: 'cli-codex-1' } }))
  });
  const openCliSession = vi.fn();
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }), openCliSession });
  chats.sync();
  await vi.waitFor(() => expect($('apiChatTerminal').hidden).toBe(false));
  expect($<HTMLButtonElement>('apiChatTerminal').disabled).toBe(false);
  expect($('apiChatTerminal').title).toBe("Open this chat's Codex session in a terminal");
  await vi.waitFor(() => expect([...$<HTMLSelectElement>('apiChatComposerEffort').options].filter(option => option.disabled).map(option => option.value)).toEqual(['high']));
  $('apiChatTerminal').click();
  await vi.waitFor(() => expect(openCliSession).toHaveBeenCalledWith('cli-codex-1'));
  expect(api.apiChatTerminal).toHaveBeenCalledWith('session-api');
});

it('waits for a running Claude Code turn before its hand-over terminal', async () => {
  const api = apiMock({
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view({ model: 'opus' }), engine: 'claude', approval: 'ask', pending: null, running: true } }))
  });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }), openCliSession: vi.fn() });
  chats.sync();
  await vi.waitFor(() => expect($('apiChatTerminal').hidden).toBe(false));
  expect($<HTMLButtonElement>('apiChatTerminal').disabled).toBe(true);
  expect($('apiChatTerminal').title).toBe('Continue this chat in a terminal. The app stops its own session first; your next message here resumes it.');
});

it('offers Claude Code once main reports it available, and opens a Claude chat in its hand-over terminal', async () => {
  const api = apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'claude']) })),
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view({ model: 'opus' }), engine: 'claude', approval: 'ask', pending: null } })),
    apiChatTerminal: vi.fn(async () => ({ ok: true as const, data: { cliSessionId: 'cli-claude-1' } }))
  });
  const openCliSession = vi.fn();
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, openCliSession, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  await vi.waitFor(() => expect(chats.newChatItems().map(item => item.action)).toEqual(['new-chat-engine-cliproxy', 'new-chat-engine-claude']));
  expect(chats.newChatItems()[1]!.label()).toBe('Claude Code');
  expect(chats.projectChatItems('p')[1]!.label()).toBe('New Claude Code chat in this project');
  chats.sync();
  await vi.waitFor(() => expect($('apiChatLabel').textContent).toBe('Claude Code · opus · direct'));
  await vi.waitFor(() => expect($('apiChatTerminal').hidden).toBe(false));
  $('apiChatTerminal').click();
  await vi.waitFor(() => expect(openCliSession).toHaveBeenCalledWith('cli-claude-1'));
  expect(api.apiChatTerminal).toHaveBeenCalledWith('session-api');
});

it('keeps the terminal button hidden for a CLIProxy chat', async () => {
  const api = apiMock({ apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view(), engine: 'cliproxy', approval: 'ask', pending: null } })) });
  const chats = createApiChatUi(api, { showTab: () => undefined, workspace: () => null, selectedChat: () => ({ id: 'session-api', conversationId: 'cosapi-1' }) });
  chats.sync();
  await vi.waitFor(() => expect($('apiChatLabel').textContent).toBe('CLIProxy · gpt-5'));
  expect($('apiChatTerminal').hidden).toBe(true);
});

it('shows each chat type icon in New chat, the project menu, the Terminals list and the chat header', async () => {
  const api = { ...apiMock({
    apiChatEngines: vi.fn(async () => ({ ok: true as const, data: engineList(['cliproxy', 'opencode', 'codex', 'claude']) })),
    apiChatChatSettings: vi.fn(async () => ({ ok: true as const, data: { ...view({ model: 'opus' }), engine: 'claude', approval: 'ask', pending: null } }))
  }),
  cliStatus: async () => ({ ok: true as const, data: [{ id: 'claude', name: 'Claude', enabled: true, detail: '', version: '1', running: false }] }),
  cliSessions: async () => ({ ok: true as const, data: [{ id: 'cli-1', module: 'claude', title: 'Build shell', projectId: null, updatedAt: 2 }] }),
  listProjects: async () => ({ ok: true as const, data: [] }) } as any;
  let selected: { id: string; conversationId: string | null; engine?: 'claude' } | null = { id: 'session-api', conversationId: 'cosapi-1', engine: 'claude' };
  let repaint = (): void => undefined;
  const chats = createApiChatUi(api, { showTab: vi.fn(), workspace: () => null, selectedChat: () => selected }, () => repaint());
  const cli = createCliModulesUi(api, { showTab: vi.fn(), openChatView: () => undefined, workspace: () => null, newChatItems: chats.newChatItems });
  repaint = cli.repaintNewChat;
  await vi.waitFor(() => expect(chats.newChatItems()).toHaveLength(4));
  expect(chats.newChatItems().map(item => item.icon)).toEqual(['i-plug', 'i-engine-opencode', 'i-engine-codex', 'i-engine-claude']);
  expect(chats.projectChatItems('p').map(item => item.icon)).toEqual(['i-plug', 'i-engine-opencode', 'i-engine-codex', 'i-engine-claude']);
  $('newChat').click();
  const chatgpt = await vi.waitFor(() => {
    const item = dom.window.document.querySelector<HTMLElement>('[data-row-action="new-chat-chatgpt"]');
    expect(item).not.toBeNull();
    return item!;
  });
  expect(chatgpt.querySelector('.cm-glyph-fox[aria-hidden="true"]')).not.toBeNull();
  expect(dom.window.document.querySelector('[data-row-action="new-chat-engine-claude"] .cm-glyph-spark')).not.toBeNull();
  // A terminal session in the sidebar: the terminal glyph before its title.
  const terminal = await vi.waitFor(() => {
    const row = dom.window.document.querySelector<HTMLElement>('.cli-module-chat');
    expect(row).not.toBeNull();
    return row!;
  });
  expect(terminal.querySelector('.ph-terminal-window[aria-hidden="true"]')).not.toBeNull();
  expect(terminal.textContent).toBe('Build shell');
  // The opened chat's header: its engine's icon beside the engine label, which stays the text.
  chats.sync();
  await vi.waitFor(() => expect($('apiChatLabel').textContent).toBe('Claude Code · opus · direct'));
  expect($('apiChatLabel').querySelector('.chat-type-icon')?.getAttribute('data-chat-type')).toBe('claude');
  expect(dom.window.document.querySelector<HTMLElement>('.chat-head-type')!.hidden).toBe(true);
  // A ChatGPT chat shows the fox before its title; a new chat shows none.
  selected = { id: 'session-native', conversationId: '6a1f0c2e-0000-4000-8000-000000000001' };
  chats.sync();
  const fox = dom.window.document.querySelector<HTMLElement>('.chat-head-type')!;
  expect(fox.hidden).toBe(false);
  expect(fox.classList.contains('cm-glyph-fox')).toBe(true);
  expect(fox.nextElementSibling?.id).toBe('chatTitle');
  selected = null;
  chats.sync();
  expect(fox.hidden).toBe(true);
});
