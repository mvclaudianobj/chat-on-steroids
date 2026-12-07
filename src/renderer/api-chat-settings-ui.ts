import { askConfirm } from './ask-dialog.js';
/**
 * Settings for Chat Marks API chats, inside the CLIProxyAPI module card. The key field only
 * writes: the main process answers whether a key is stored or needed, never the key.
 */
import type { AppApi } from '../preload/index.js';
import type { ApiChatModel, ApiChatStatus } from '../shared/api-chat.js';
import { t, ui } from './i18n.js';
import { marksAiError } from './marksai-errors.js';

export function createApiChatSettingsUi(api: AppApi, after: HTMLElement): { refresh(): Promise<void> } {
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}): HTMLElementTagNameMap[K] =>
    Object.assign(document.createElement(tag), props);
  const button = (id: string, text: () => string): HTMLButtonElement => {
    const node = el('button', { type: 'button', className: 'btn' });
    node.id = id;
    ui(node, 'textContent', text);
    return node;
  };
  const label = (text: () => string, control: HTMLElement): HTMLLabelElement => {
    const wrap = el('label', { className: 'setting api-chat-field' });
    const name = el('span', { className: 'setting-text' });
    const bold = el('b');
    ui(bold, 'textContent', text);
    name.append(bold);
    wrap.append(name, control);
    return wrap;
  };

  const surface = el('div', { className: 'settings-surface pane api-chat-settings' });
  surface.id = 'apiChatSettings';
  surface.dataset.agentsPage = 'models';
  const head = el('div', { className: 'setting-text' });
  const title = el('b');
  ui(title, 'textContent', () => t('API chat providers'));
  const hint = el('em');
  ui(hint, 'textContent', () => t("Use account models in Chat Marks chats, with this app's local tools."));
  const detection = el('span', { className: 'modules-detail' });
  detection.id = 'apiChatDetection';
  detection.setAttribute('role', 'status');
  head.append(title, hint, detection);

  const provider = el('select', { className: 'btn' });
  provider.id = 'apiChatDefaultProvider';
  for (const [value, labelText] of [['cliproxy', 'CLIProxy'], ['marksai', 'MarksAI']] as const) {
    const option = el('option', { value });
    ui(option, 'textContent', () => labelText);
    provider.append(option);
  }
  const marksAiConnect = button('apiChatMarksAiConnect', () => t('Connect MarksAI account'));
  const marksAiRevoke = button('apiChatMarksAiRevoke', () => t('Disconnect MarksAI'));
  const marksAiState = el('span', { className: 'modules-detail' });
  marksAiState.id = 'apiChatMarksAiState';
  marksAiState.setAttribute('role', 'status');
  const marksAiActions = el('span', { className: 'api-chat-key' });
  marksAiActions.append(marksAiConnect, marksAiRevoke, marksAiState);

  const endpoint = el('input', { type: 'url', spellcheck: false, autocomplete: 'off' });
  endpoint.id = 'apiChatEndpoint';
  endpoint.setAttribute('translate', 'no');
  const key = el('input', { type: 'password', autocomplete: 'off', spellcheck: false });
  key.id = 'apiChatKey';
  const saveKey = button('apiChatSaveKey', () => t('Save key'));
  const removeKey = button('apiChatRemoveKey', () => t('Remove saved key'));
  const keyState = el('span', { className: 'modules-detail' });
  keyState.id = 'apiChatKeyState';
  keyState.setAttribute('role', 'status');
  key.setAttribute('aria-describedby', 'apiChatKeyState');
  const keyRow = el('span', { className: 'api-chat-key' });
  keyRow.append(key, saveKey, removeKey, keyState);
  const keyNeeded = el('p', { className: 'modules-error api-chat-key-needed', hidden: true });
  keyNeeded.id = 'apiChatKeyNeeded';
  ui(keyNeeded, 'textContent', () => t('CLIProxy asked for an API key. Paste it above to use its models.'));

  const search = el('input', { type: 'search', spellcheck: false, autocomplete: 'off' });
  search.id = 'apiChatModelSearch';
  ui(search, 'placeholder', () => t('Search models'));
  const model = el('select', { className: 'btn' });
  model.id = 'apiChatModel';
  model.setAttribute('translate', 'no');
  const favorite = el('button', { type: 'button', className: 'btn' });
  favorite.id = 'apiChatFavorite';
  const reload = button('apiChatReload', () => t('Refresh list'));
  const modelRow = el('span', { className: 'api-chat-model' });
  modelRow.append(search, model, favorite, reload);
  const effort = el('select', { className: 'btn' });
  effort.id = 'apiChatEffort';
  for (const [value, text] of [['', () => t('Default')], ['low', () => t('Low')], ['medium', () => t('Medium')], ['high', () => t('High')]] as const) {
    const option = el('option', { value });
    ui(option, 'textContent', text);
    effort.append(option);
  }
  const test = button('apiChatTest', () => t('Test connection'));
  const result = el('p', { className: 'modules-detail' });
  result.id = 'apiChatResult';
  result.setAttribute('role', 'status');

  surface.append(head,
    label(() => t('Default API provider'), provider),
    label(() => t('MarksAI account'), marksAiActions),
    label(() => t('API address'), endpoint),
    label(() => t('API key'), keyRow),
    keyNeeded,
    label(() => t('Default model'), modelRow),
    label(() => t('Reasoning'), effort),
    test, result);
  after.after(surface);

  let status: ApiChatStatus | null = null;
  let models: ApiChatModel[] = [];
  let listError = '';
  const say = (text: string, error = false): void => {
    result.textContent = text;
    result.classList.toggle('modules-error', error);
  };
  const paintStatus = (): void => {
    const presence = status?.keyPresence ?? (status?.hasKey ? 'saved' : 'absent');
    key.placeholder = presence === 'saved' ? '••••••••' : '';
    removeKey.disabled = presence !== 'saved';
    ui(keyState, 'textContent', () => presence === 'saved' ? t('A key is saved') : presence === 'unavailable' ? t('Secure credential storage is unavailable.') : t('No key saved'));
    keyNeeded.hidden = !status?.keyRequired;
    provider.value = status?.defaultProvider ?? 'marksai';
    marksAiConnect.disabled = !!status?.marksAi?.connected;
    marksAiRevoke.disabled = !status?.marksAi?.connected;
    const marksAi = status?.marksAi;
    marksAiState.textContent = !marksAi?.connected ? t('Not connected') : marksAi.hostId && marksAi.plan && marksAi.dailyLimitUsd !== null
      ? t('Host {0} · {1} plan · ${2}/day per installation', [marksAi.hostId, marksAi.plan, marksAi.dailyLimitUsd])
      : marksAi.hostId && marksAi.plan === 'full' && marksAi.dailyLimitUsd === null
        ? t('Host {0} · full plan · no daily limit per installation', [marksAi.hostId])
        : t('Connected to MarksAI');
    const detected = status?.defaultProvider === 'marksai' ? (models.length ? true : listError ? false : null) : status?.detected ?? null;
    ui(detection, 'textContent', () => !status || detected === null ? ''
      : detected ? t('Found at {0} · {1} chat models', [status.defaultProvider === 'marksai' ? 'MarksAI' : status.endpoint, models.length])
        : listError || t('Nothing answered at {0}', [status.defaultProvider === 'marksai' ? 'MarksAI' : status.endpoint]));
    detection.classList.toggle('modules-error', detected === false);
    const selected = models.find(item => item.id === status?.model);
    favorite.disabled = !status?.model;
    ui(favorite, 'textContent', () => selected?.favorite ? t('Remove from favorites') : t('Add to favorites'));
  };
  /** ✓ answered on its last real request, ⚠ failed; nothing until a request proves either. */
  const mark = (item: ApiChatModel): string => item.availability ? (item.availability.ok ? ' ✓' : ' ⚠') : '';
  const paintModels = (): void => {
    const needle = search.value.trim().toLowerCase();
    const selected = status?.model ?? '';
    const visible = models.filter(item => !needle || item.id.toLowerCase().includes(needle) || (item.ownedBy ?? '').toLowerCase().includes(needle) || item.id === selected);
    const groups = new Map<string, HTMLOptGroupElement>();
    const group = (name: string): HTMLOptGroupElement => {
      let found = groups.get(name);
      if (!found) groups.set(name, found = el('optgroup', { label: name }));
      return found;
    };
    for (const item of visible) {
      const option = el('option', { value: item.id, textContent: `${item.favorite ? '★ ' : ''}${item.id}${mark(item)}` });
      if (item.availability && !item.availability.ok && item.availability.error) option.title = item.availability.error;
      group(item.favorite ? t('Favorites') : item.recent ? t('Recent') : item.ownedBy ?? t('Other')).append(option);
    }
    const children: HTMLElement[] = [...groups.values()];
    if (selected && !visible.some(item => item.id === selected)) children.unshift(el('option', { value: selected, textContent: selected }));
    if (!selected) children.unshift(el('option', { value: '', textContent: '—' }));
    model.replaceChildren(...children);
    model.value = selected;
    paintStatus();
  };
  const accept = (reply: Awaited<ReturnType<AppApi['apiChatStatus']>>): boolean => {
    if (!reply?.ok) { if (reply) say(marksAiError(reply.error), true); return false; }
    if (!reply.data || typeof reply.data.endpoint !== 'string') return false;
    status = reply.data;
    if (document.activeElement !== endpoint) endpoint.value = status.endpoint;
    effort.value = status.effort ?? '';
    paintModels();
    return true;
  };
  const loadModels = async (refresh = false): Promise<void> => {
    const selectedEngine = status?.defaultProvider === 'marksai' ? 'marksai' : 'cliproxy';
    if (selectedEngine === 'marksai' && !status?.marksAi.connected) {
      models = [];
      listError = '';
      paintModels();
      return;
    }
    const reply = await api.apiChatModels('', 0, 200, refresh, selectedEngine);
    listError = reply?.ok === false ? (selectedEngine === 'marksai' ? marksAiError(reply.error) : reply.error) : '';
    if (reply?.ok && Array.isArray(reply.data?.models)) models = reply.data.models;
    else if (reply?.ok === false) models = [];
    // Detection is learned from that answer; read it back with the rest of the status.
    accept(await api.apiChatStatus());
  };
  const save = async (settings: Parameters<AppApi['apiChatSetSettings']>[0]): Promise<void> => {
    say('');
    if (accept(await api.apiChatSetSettings(settings)) && 'endpoint' in settings) await loadModels(true);
  };

  endpoint.addEventListener('change', () => void save({ endpoint: endpoint.value }));
  provider.addEventListener('change', () => void (async () => {
    models = [];
    await save({ defaultProvider: provider.value as ApiChatStatus['defaultProvider'], model: null, effort: null });
    await loadModels(true);
  })());
  model.addEventListener('change', () => void save({ model: model.value || null }));
  effort.addEventListener('change', () => void save({ effort: (effort.value || null) as ApiChatStatus['effort'] }));
  search.addEventListener('input', paintModels);
  reload.addEventListener('click', () => void loadModels(true));
  favorite.addEventListener('click', async () => {
    if (!status?.model) return;
    if (accept(await api.apiChatToggleFavorite(status.model))) await loadModels();
  });
  saveKey.addEventListener('click', async () => {
    const value = key.value;
    if (!value.trim()) return;
    key.value = '';
    say('');
    if (accept(await api.apiChatSetKey(value))) await loadModels(true);
  });
  removeKey.addEventListener('click', async () => {
    if (status?.keyPresence !== 'saved' || !await askConfirm(t('Confirm'), t('Remove the saved API key?'))) return;
    key.value = '';
    say('');
    if (accept(await api.apiChatSetKey(''))) await loadModels(true);
  });
  key.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); saveKey.click(); } });
  test.addEventListener('click', async () => {
    test.disabled = true;
    say(t('Testing…'));
    try {
      const reply = await api.apiChatTest(undefined, status?.defaultProvider === 'marksai' ? 'marksai' : 'cliproxy');
      if (reply.ok) say(t('{0} answered.', [reply.data.model])); else say(marksAiError(reply.error), true);
      await loadModels();
      if (status?.keyRequired) key.focus();
    } finally {
      test.disabled = false;
    }
  });
  marksAiConnect.addEventListener('click', async () => {
    marksAiConnect.disabled = true;
    say(t('Connecting to MarksAI…'));
    try {
      const reply = await api.apiChatMarksAiConnect();
      if (accept(reply)) { say(t('MarksAI account connected.')); await loadModels(true); }
      else marksAiConnect.disabled = false;
    } catch (error) {
      say(marksAiError(error instanceof Error ? error.message : String(error)), true);
      marksAiConnect.disabled = false;
    }
  });
  marksAiRevoke.addEventListener('click', async () => {
    if (!status?.marksAi.connected || !await askConfirm(t('Confirm'), t('Disconnect this MarksAI installation? Its local key will be removed immediately.'))) return;
    marksAiRevoke.disabled = true;
    say('');
    try {
      const reply = await api.apiChatMarksAiRevoke();
      if (reply.ok && accept({ ok: true, data: reply.data.status })) say(reply.data.queued ? t('MarksAI revocation was queued for retry.') : t('MarksAI installation disconnected.'));
      else if (!reply.ok) say(reply.error, true);
    } catch (error) {
      const refreshed = await api.apiChatStatus().catch(() => null);
      if (refreshed) accept(refreshed);
      say(marksAiError(error instanceof Error ? error.message : String(error)), true);
    } finally { paintStatus(); }
  });

  return {
    async refresh() {
      try {
        if (accept(await api.apiChatStatus())) await loadModels();
      } catch (error) {
        say(error instanceof Error ? error.message : String(error), true);
      }
    }
  };
}
