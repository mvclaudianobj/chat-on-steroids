/** Native Brain dynamic-memory status and resumable backfill controls. Worker activation
 * and the explicit provider/hook consent are owned by the module integration layer. */
import type { AppApi } from '../preload/index.js';
import { onLanguageChange, t } from './i18n.js';

type State = { state: 'unavailable' | 'idle' | 'running' | 'done' | 'error'; done: number; total: number; archivedDone: number; archivedTotal: number; historySessions: number; excludedSessions: number; imported: number; skipped: number; viewerUrl?: string };
type CliHook = 'claude' | 'codex' | 'opencode';
type Runtime = { state: 'disabled' | 'unsupported' | 'starting' | 'healthy' | 'failed' | 'stopped'; enabled: boolean; cliHooks: Record<CliHook, 'connected' | 'not-connected' | 'partially-connected' | 'changed' | 'unsupported'>; searchAvailable: boolean };
type HookTarget = { id: string; cli: CliHook; file: string; status: 'ready' | 'missing' | 'unsafe'; change: string; reason?: string };
type SearchHit = { id: string; namespace: `slot:${1 | 2 | 3}` | 'history'; content: string; title?: string; score?: number };
type Observer = { provider: 'chatmarks' | 'gemini' | 'openrouter' | 'anthropic'; consented: boolean; hasKey: boolean };
type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
export function mountClaudeMemUi(api: Pick<AppApi, 'brain'>): { refresh: () => Promise<void> } {
  const root = document.getElementById('brainDynamicMemory');
  if (!root) return { refresh: async () => undefined };
  const header = document.createElement('header'); header.className = 'settings-section-head';
  const heading = document.createElement('div');
  const title = document.createElement('h2'); const help = document.createElement('p');
  heading.append(title, help); header.append(heading);
  const surface = document.createElement('div'); surface.className = 'settings-surface brain-dynamic';
  const enableRow = document.createElement('label'); enableRow.className = 'setting';
  const enableLabel = document.createElement('span');
  const enable = document.createElement('input'); enable.type = 'checkbox';
  enableRow.append(enableLabel, enable);
  const activationCard = document.createElement('aside'); activationCard.className = 'settings-callout';
  activationCard.setAttribute('role', 'note');
  const activationTitle = document.createElement('strong');
  const activationText = document.createElement('p');
  activationCard.append(activationTitle, activationText);
  const observerTitle = document.createElement('h3');
  const observerRow = document.createElement('label'); observerRow.className = 'setting-row';
  const observerLabel = document.createElement('span');
  const observer = document.createElement('select');
  for (const [value, label] of [['chatmarks', 'Observer ChatMarks'], ['gemini', 'Observer Gemini'], ['openrouter', 'Observer OpenRouter'], ['anthropic', 'Observer Anthropic']] as const) {
    const option = document.createElement('option'); option.value = value; option.textContent = t(label); observer.append(option);
  }
  observerRow.append(observerLabel, observer);
  const observerModel = document.createElement('input'); observerModel.type = 'text'; observerModel.maxLength = 160; observerModel.autocomplete = 'off';
  const observerModelLabel = document.createElement('label');
  observerModelLabel.append(document.createTextNode(`${t('Model (optional)')} `), observerModel);
  const observerNotice = document.createElement('p'); observerNotice.setAttribute('role', 'note');
  const observerStatus = document.createElement('p'); observerStatus.setAttribute('role', 'status'); observerStatus.setAttribute('aria-live', 'polite');
  const configureObserver = document.createElement('button'); configureObserver.type = 'button'; configureObserver.className = 'btn';
  const observerKey = document.createElement('input'); observerKey.type = 'password'; observerKey.maxLength = 16384; observerKey.autocomplete = 'new-password';
  const observerPassword = document.createElement('input'); observerPassword.type = 'password'; observerPassword.maxLength = 1024; observerPassword.autocomplete = 'current-password';
  const keyRow = document.createElement('label'); keyRow.append(document.createTextNode(`${t('Provider key')} `), observerKey);
  const passwordRow = document.createElement('label'); passwordRow.append(document.createTextNode(`${t('Vault master password')} `), observerPassword);
  const saveObserverKey = document.createElement('button'); saveObserverKey.type = 'button'; saveObserverKey.className = 'btn';
  const state = document.createElement('p'); state.setAttribute('role', 'status'); state.setAttribute('aria-live', 'polite');
  const description = document.createElement('p');
  const archivedProgress = document.createElement('p'); archivedProgress.setAttribute('role', 'status'); archivedProgress.setAttribute('aria-live', 'polite');
  const searchCapability = document.createElement('p'); searchCapability.setAttribute('role', 'note');
  const importCoverage = document.createElement('p'); importCoverage.setAttribute('role', 'status');
  const sources = document.createElement('p');
  const viewer = document.createElement('a'); viewer.target = '_blank'; viewer.rel = 'noopener noreferrer';
  const searchTitle = document.createElement('h3');
  const searchForm = document.createElement('form'); searchForm.className = 'brain-search';
  const slotLabel = document.createElement('label'); slotLabel.textContent = t('Select slot');
  const slot = document.createElement('select'); slot.required = true;
  const noSlot = document.createElement('option'); noSlot.value = ''; noSlot.textContent = t('Select slot'); slot.append(noSlot);
  for (const number of [1, 2, 3] as const) {
    const option = document.createElement('option'); option.value = String(number); option.textContent = t(`Slot ${number}`); slot.append(option);
  }
  slotLabel.append(slot);
  const includeHistory = document.createElement('input'); includeHistory.type = 'checkbox';
  const includeHistoryLabel = document.createElement('label'); includeHistoryLabel.className = 'setting-row';
  includeHistoryLabel.append(includeHistory, document.createTextNode(t('Include legacy history across slots')));
  const searchInput = document.createElement('input'); searchInput.type = 'search'; searchInput.maxLength = 1000;
  searchInput.autocomplete = 'off'; searchInput.spellcheck = false; searchInput.placeholder = t('Search saved memories…');
  const searchButton = document.createElement('button'); searchButton.type = 'submit'; searchButton.className = 'btn';
  const searchStatus = document.createElement('p'); searchStatus.setAttribute('role', 'status'); searchStatus.setAttribute('aria-live', 'polite');
  const searchResults = document.createElement('div'); searchResults.className = 'brain-results'; searchResults.setAttribute('role', 'region');
  const hooksTitle = document.createElement('h3'); hooksTitle.textContent = t('External CLI integrations');
  const hooksList = document.createElement('div'); hooksList.className = 'brain-actions';
  const hookInputs = new Map<CliHook, HTMLInputElement>();
  const hookStates = new Map<CliHook, HTMLSpanElement>();
  for (const cli of ['claude', 'codex', 'opencode'] as const) {
    const row = document.createElement('label'); row.className = 'setting-row';
    const name = document.createElement('span'); name.textContent = cli === 'opencode' ? 'OpenCode' : cli === 'claude' ? 'Claude Code' : 'Codex';
    const status = document.createElement('span'); status.setAttribute('aria-live', 'polite');
    const input = document.createElement('input'); input.type = 'checkbox'; input.value = cli; input.disabled = true;
    hookInputs.set(cli, input); hookStates.set(cli, status);
    row.append(name, status, input); hooksList.append(row);
  }
  const hooksActions = document.createElement('div'); hooksActions.className = 'brain-actions';
  const applyHooks = document.createElement('button'); applyHooks.type = 'button'; applyHooks.className = 'btn';
  const undoHooks = document.createElement('button'); undoHooks.type = 'button'; undoHooks.className = 'btn';
  const hooksStatus = document.createElement('p'); hooksStatus.setAttribute('role', 'status'); hooksStatus.setAttribute('aria-live', 'polite');
  const hooksNote = document.createElement('p');
  const hooksPreview = document.createElement('div'); hooksPreview.className = 'brain-results';
  hooksActions.append(applyHooks, undoHooks);
  const progress = document.createElement('progress'); progress.max = 1; progress.value = 0;
  const actions = document.createElement('div'); actions.className = 'brain-actions';
  const run = document.createElement('button'); run.type = 'button'; run.className = 'btn';
  const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn';
  actions.append(run, cancel);
  searchTitle.textContent = t('Search dynamic memory');
  searchButton.textContent = t('Search');
  searchForm.append(slotLabel, includeHistoryLabel, searchInput, searchButton);
  surface.append(activationCard, enableRow, observerTitle, observerRow, observerModelLabel, observerNotice, configureObserver, keyRow, passwordRow, saveObserverKey, observerStatus,
    state, description, archivedProgress, searchCapability, sources, importCoverage, progress, actions, viewer, hooksTitle, hooksList, hooksNote, hooksActions, hooksStatus, hooksPreview, searchTitle, searchForm, searchStatus, searchResults);
  root.append(header, surface);
  let current: State | null = null;
  let runtime: Runtime | null = null;
  let observerState: Observer | null = null;
  let savedObserverModel = '';
  let busy = false;
  let progressRefresh: ReturnType<typeof setTimeout> | null = null;
  function paint(): void {
    title.textContent = t('Dynamic memory (claude-mem)');
    help.textContent = t('Local worker, source status and resumable Chat Marks history import.');
    enableLabel.textContent = t('Enable local claude-mem worker');
    enable.checked = runtime?.enabled ?? false;
    enable.disabled = !runtime || runtime.state === 'starting';
    activationTitle.textContent = t('First-run activation');
    activationText.textContent = enable.checked ? t('The local memory worker is enabled. A saved Off choice is preserved; Chat Marks remains the default observer and makes no third-party provider calls.')
      : t('The local memory worker is off. Fresh settings enable it by default; an existing saved Off choice is preserved. Turn it on here when ready.');
    observerTitle.textContent = t('Memory observer provider');
    observerLabel.textContent = t('Provider');
    for (const option of Array.from(observer.options)) option.textContent = t(`Observer ${option.value === 'chatmarks' ? 'ChatMarks' : option.value === 'gemini' ? 'Gemini' : option.value === 'openrouter' ? 'OpenRouter' : 'Anthropic'}`);
    observer.value = observerState?.provider ?? 'chatmarks';
    observer.disabled = runtime?.state === 'starting';
    observerModel.value = observerModel.value || '';
    observerModel.placeholder = t('Use provider default model');
    const external = observer.value !== 'chatmarks';
    observerNotice.textContent = t('External providers receive new memory observation text and may charge for usage. Private blocks and detected credentials are removed first. Anthropic option uses an API key only; no CLI sign-in or trial is used.');
    configureObserver.textContent = observerState?.provider === observer.value && observerState?.consented ? t('Provider consent recorded') : t('Select and consent to provider');
    const currentProviderConsented = observerState?.provider === observer.value && (observer.value === 'chatmarks' || observerState.consented);
    configureObserver.disabled = currentProviderConsented && observerModel.value.trim() === savedObserverModel;
    observerKey.hidden = !external; observerPassword.hidden = !external; keyRow.hidden = !external; passwordRow.hidden = !external;
    saveObserverKey.textContent = t('Save provider key in vault');
    saveObserverKey.hidden = !external;
    saveObserverKey.disabled = !external || !observerState?.consented || observerState.provider !== observer.value;
    observerStatus.textContent = !external ? t('Chat Marks observer selected; no external key is used.')
      : observerState?.provider !== observer.value || !observerState.consented ? t('Consent is required before this provider can receive data.')
      : observerState.hasKey ? t('Provider key is stored in the protected vault.') : t('Save a provider key to activate this observer.');
    run.textContent = t('Import next batch'); cancel.textContent = t('Stop import');
    sources.textContent = `${t('Chat Marks conversations')}: ${current?.state === 'unavailable' || !current ? t('Not connected') : t('Connected')}`;
    const url = current?.viewerUrl;
    const validUrl = url && /^http:\/\/127\.0\.0\.1:(?!8701\b)[0-9]{4,5}\/[a-zA-Z0-9/_-]*$/.test(url);
    viewer.hidden = !validUrl; if (validUrl) viewer.href = url; else viewer.removeAttribute('href');
    viewer.textContent = t('Open local memory viewer');
    searchTitle.textContent = t('Search dynamic memory');
    slotLabel.firstChild!.textContent = t('Select slot');
    noSlot.textContent = t('Select slot');
    for (const option of Array.from(slot.options).slice(1)) option.textContent = t(`Slot ${option.value}`);
    searchInput.placeholder = t('Search saved memories…');
    searchButton.textContent = t('Search');
    includeHistoryLabel.lastChild!.textContent = t('Include legacy history across slots');
    searchButton.disabled = runtime?.state !== 'healthy' || !slot.value;
    if (runtime?.state !== 'healthy') searchStatus.textContent = t('Worker is not connected');
    const unavailable = !current || current.state === 'unavailable';
    state.textContent = runtime?.state === 'healthy' ? t('Connected')
      : runtime?.state === 'starting' ? t('Connecting...')
      : runtime?.state === 'disabled' ? t('Disabled') : t('Worker is not connected');
    description.textContent = `${t('Local worker, source status and resumable Chat Marks history import.')} ${t('No online memory sync is performed here.')}`;
    searchCapability.textContent = t('Chroma and uv are not installed. Memory search uses FTS5 keyword matching only; semantic search is unavailable.');
    importCoverage.textContent = !current || current.state === 'unavailable' ? t('Import exclusions and progress are unavailable until the local worker connects.')
      : `${t('Eligible sessions')}: ${Math.max(0, current.total - current.excludedSessions)} · ${t('Legacy sessions stored in shared history')}: ${current.historySessions ?? 0} · ${t('Excluded sessions with malformed identity or invalid slot')}: ${current.excludedSessions} · ${t('Messages with attachments or automated origin, truncated messages, malformed private tags, and credential-bearing messages are skipped; private block contents are stripped.')}: ${current.skipped} ${t('Skipped messages')}`;
    for (const cli of ['claude', 'codex', 'opencode'] as const) {
      const hookState = runtime?.cliHooks[cli] ?? 'not-connected';
      const label = hookState === 'connected' ? t('Connected') : hookState === 'partially-connected' ? t('Partially connected')
        : hookState === 'changed' ? t('Configuration changed') : hookState === 'unsupported' ? t('Unsupported') : t('Not connected');
      hookStates.get(cli)!.textContent = label;
      const input = hookInputs.get(cli)!;
      input.disabled = runtime?.state !== 'healthy' || hookState === 'unsupported' || hookState === 'connected';
      if (hookState === 'connected' || hookState === 'unsupported') input.checked = false;
    }
    hooksNote.hidden = true;
    hooksTitle.textContent = t('External CLI integrations');
    applyHooks.textContent = t('Configure selected CLIs');
    undoHooks.textContent = t('Undo CLI integration');
    applyHooks.disabled = runtime?.state !== 'healthy' || !Array.from(hookInputs.values()).some(input => input.checked && !input.disabled);
    undoHooks.disabled = !runtime || !(['claude', 'codex', 'opencode'] as const).some(cli => runtime?.cliHooks[cli] === 'connected' || runtime?.cliHooks[cli] === 'partially-connected' || runtime?.cliHooks[cli] === 'changed');
    if (!unavailable && current) description.textContent += ` · ${t('Import progress')}: ${current.done} / ${current.total} · ${t('Import progress includes exclusions already resolved')} · ${current.imported} ${t('messages imported')}`;
    archivedProgress.textContent = unavailable || !current ? ''
      : `${t('Archived session import')}: ${current.archivedDone ?? 0} / ${current.archivedTotal ?? 0} · ${t('Archived import counts excluded sessions as resolved')}`;
    progress.max = Math.max(1, current?.total ?? 1); progress.value = Math.min(progress.max, current?.done ?? 0);
    run.disabled = runtime?.state !== 'healthy' || unavailable || busy || current?.state === 'running' || current?.state === 'done';
    cancel.disabled = runtime?.state !== 'healthy' || unavailable || (!busy && current?.state !== 'running');
    if (current?.state === 'running' && progressRefresh === null) {
      progressRefresh = setTimeout(() => { progressRefresh = null; void refresh(); }, 1_500);
    } else if (current?.state !== 'running' && progressRefresh !== null) {
      clearTimeout(progressRefresh); progressRefresh = null;
    }
  }
  async function refresh(): Promise<void> {
    try {
      const [importReply, runtimeReply, observerReply, settingsReply] = await Promise.all([
        api.brain('claudeMem.status', {}) as Promise<Reply<State>>,
        api.brain('claudeMem.runtime', {}) as Promise<Reply<Runtime>>,
        api.brain('claudeMem.observer.status', {}) as Promise<Reply<Observer>>,
        api.brain('settings.get', {}) as Promise<Reply<{ claudeMemObserver: { provider: Observer['provider']; model: string } }>>
      ]);
      current = importReply.ok ? importReply.data : null;
      runtime = runtimeReply.ok ? runtimeReply.data : null;
      observerState = observerReply.ok ? observerReply.data : null;
      if (settingsReply.ok) {
        savedObserverModel = settingsReply.data.claudeMemObserver.model;
        observerModel.value = savedObserverModel;
      }
    } catch { current = null; runtime = null; }
    paint();
  }
  run.addEventListener('click', () => void (async () => {
    if (busy || current?.state === 'unavailable') return;
    busy = true; paint();
    try { const reply = await api.brain('claudeMem.batch', { limit: 64 }) as Reply<State>;
      if (reply.ok) current = reply.data; else current = current ? { ...current, state: 'error' } : null; }
    catch { current = current ? { ...current, state: 'error' } : null; }
    finally { busy = false; paint(); }
  })());
  enable.addEventListener('change', () => void (async () => {
    enable.disabled = true;
    try {
      const reply = await api.brain('settings.set', { claudeMemEnabled: enable.checked }) as Reply<unknown>;
      if (!reply.ok) throw new Error(reply.error);
      await refresh();
    } catch {
      enable.checked = runtime?.enabled ?? false;
      enable.disabled = !runtime || runtime.state === 'starting';
    }
  })());
  observer.addEventListener('change', () => { configureObserver.disabled = false; saveObserverKey.disabled = true; });
  observerModel.addEventListener('input', () => {
    const currentProviderConsented = observerState?.provider === observer.value && (observer.value === 'chatmarks' || observerState.consented);
    configureObserver.disabled = currentProviderConsented && observerModel.value.trim() === savedObserverModel;
  });
  configureObserver.addEventListener('click', () => void (async () => {
    configureObserver.disabled = true;
    try {
      const reply = await api.brain('claudeMem.observer.configure', { provider: observer.value, model: observerModel.value.trim() }) as Reply<{ cancelled?: boolean }>;
      if (!reply.ok) throw new Error(reply.error);
      if (reply.data.cancelled) observer.value = observerState?.provider ?? 'chatmarks';
      await refresh();
    } catch { observer.value = observerState?.provider ?? 'chatmarks'; paint(); }
  })());
  saveObserverKey.addEventListener('click', () => void (async () => {
    if (!observerKey.value || !observerPassword.value) return;
    saveObserverKey.disabled = true;
    try {
      const reply = await api.brain('claudeMem.observer.setKey', { provider: observer.value, value: observerKey.value, password: observerPassword.value }) as Reply<unknown>;
      if (!reply.ok) throw new Error(reply.error);
      observerKey.value = ''; observerPassword.value = ''; observerStatus.textContent = t('Provider key is stored in the protected vault.');
      await refresh();
    } catch (error) { observerStatus.textContent = (error as Error).message; }
    finally { paint(); }
  })());
  cancel.addEventListener('click', () => { void api.brain('claudeMem.cancel', {}); });
  for (const input of hookInputs.values()) input.addEventListener('change', () => { applyHooks.disabled = runtime?.state !== 'healthy' || !Array.from(hookInputs.values()).some(candidate => candidate.checked && !candidate.disabled); });
  applyHooks.addEventListener('click', () => void (async () => {
    const selected = Array.from(hookInputs.entries()).filter(([, input]) => input.checked && !input.disabled).map(([cli]) => cli);
    if (!selected.length) return;
    applyHooks.disabled = true; hooksPreview.replaceChildren(); hooksStatus.textContent = t('Reviewing CLI configuration changes…');
    try {
      const plan = await api.brain('claudeMem.hooks.plan', { selected }) as Reply<{ targets: HookTarget[]; unsupported: Array<{ cli: CliHook; reason: string }> }>;
      if (!plan.ok) throw new Error(plan.error);
      for (const target of plan.data.targets) {
        const row = document.createElement('p');
        row.textContent = `${target.file} — ${target.change}${target.status === 'unsafe' ? ` (${target.reason ?? t('Unsafe')})` : target.status === 'missing' ? ` (${t('will be created')})` : ''}`;
        hooksPreview.append(row);
      }
      if (!plan.data.targets.length) throw new Error(t('No safe configuration targets were found.'));
      // The one authoritative confirmation is a native dialog in the main process.
      const applied = await api.brain('claudeMem.hooks.apply', { selected }) as Reply<{ applied: string[]; skipped: Array<{ id: string; reason: string }>; cancelled?: boolean }>;
      if (!applied.ok) throw new Error(applied.error);
      hooksStatus.textContent = applied.data.cancelled ? t('Configuration was not changed.') : `${t('Configured CLI hooks')}: ${applied.data.applied.length}`;
      await refresh();
    } catch (error) { hooksStatus.textContent = (error as Error).message; }
    finally { applyHooks.disabled = runtime?.state !== 'healthy' || !Array.from(hookInputs.values()).some(input => input.checked && !input.disabled); }
  })());
  undoHooks.addEventListener('click', () => void (async () => {
    undoHooks.disabled = true; hooksStatus.textContent = t('Undoing CLI integration…');
    try {
      const reply = await api.brain('claudeMem.hooks.undo', {}) as Reply<{ restored: string[]; skipped: Array<{ id: string; reason: string }>; cancelled?: boolean }>;
      if (!reply.ok) throw new Error(reply.error);
      hooksStatus.textContent = reply.data.cancelled ? t('Undo was cancelled.') : `${t('Restored')}: ${reply.data.restored.length} · ${t('Preserved changed files')}: ${reply.data.skipped.length}`;
      await refresh();
    } catch (error) { hooksStatus.textContent = (error as Error).message; }
    finally { undoHooks.disabled = !runtime || !(['claude', 'codex', 'opencode'] as const).some(cli => runtime?.cliHooks[cli] === 'connected' || runtime?.cliHooks[cli] === 'partially-connected' || runtime?.cliHooks[cli] === 'changed'); }
  })());
  slot.addEventListener('change', () => { searchButton.disabled = runtime?.state !== 'healthy' || !slot.value; });
  searchForm.addEventListener('submit', event => {
    event.preventDefault();
    void (async () => {
      const query = searchInput.value.trim();
      const selectedSlot = Number(slot.value);
      if (!query) { searchStatus.textContent = t('Enter a search term.'); return; }
      if (selectedSlot !== 1 && selectedSlot !== 2 && selectedSlot !== 3) { searchStatus.textContent = t('Select slot'); return; }
      searchButton.disabled = true; searchStatus.textContent = t('Searching…'); searchResults.replaceChildren();
      try {
        const reply = await api.brain('claudeMem.search', { slot: selectedSlot, query, limit: 8, includeHistory: includeHistory.checked }) as Reply<SearchHit[]>;
        if (!reply.ok) throw new Error(reply.error);
        if (!reply.data.length) searchStatus.textContent = t('No memories found.');
        else {
          searchStatus.textContent = t('Search complete.');
          for (const hit of reply.data) {
            const row = document.createElement('article'); row.className = 'brain-memory-row';
            const body = document.createElement('span');
            const title = document.createElement('strong'); title.textContent = hit.title || (hit.namespace === 'history' ? t('Legacy history') : t(`Slot ${selectedSlot}`));
            const content = document.createElement('small'); content.textContent = hit.content;
            body.append(title, content); row.append(body); searchResults.append(row);
          }
        }
      } catch (error) { searchStatus.textContent = (error as Error).message; }
      finally { searchButton.disabled = runtime?.state !== 'healthy' || !slot.value; }
    })();
  });
  onLanguageChange(paint);
  paint(); void refresh();
  return { refresh };
}
