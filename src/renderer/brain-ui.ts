import { createDecisionModal, presentDecisionModal } from './decision-modal.js';
import { askConfirm } from './ask-dialog.js';
/** Chat Marks H1a: local-only memory administration and explicit composer recall. */
import type { AppApi } from '../preload/index.js';
import type { BrainMemory, BrainProviderId, BrainProviderStatus, BrainRecallItem, BrainRecallResult, BrainSettings } from '../shared/brain.js';
import { onLanguageChange, t, ui } from './i18n.js';
import { toast } from './dom.js';

type Reply = { ok: true; data: unknown } | { ok: false; error: string };
type AutoHealthCode = 'saved' | 'deduplicated' | 'no-source' | 'no-fact' | 'limit-or-repeat' |
  'approval-denied' | 'revoked' | 'unknown-engine' | 'failed';
type BrainStatus = { available: boolean; count: number; bytes: number; claudeMemSavedPending?: number | null; chatgptRefresh?: string | null;
  autoCaptureHealth?: { at: number; code: AutoHealthCode } | null };
const brain = (api: AppApi, action: string, payload?: unknown): Promise<Reply> => api.brain(action, payload) as Promise<Reply>;
async function request<T>(api: AppApi, action: string, payload?: unknown): Promise<T> {
  const reply = await brain(api, action, payload);
  if (!reply.ok) throw new Error(reply.error);
  return reply.data as T;
}
const element = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const button = (caption: string, onClick: () => void): HTMLButtonElement => {
  const node = document.createElement('button');
  node.className = 'btn'; node.type = 'button'; node.textContent = t(caption);
  node.addEventListener('click', onClick); return node;
};
const plain = (text: string): HTMLElement => { const node = document.createElement('p'); node.textContent = text; return node; };

function bindStaticText(root: HTMLElement): void {
  const walker = document.createTreeWalker(root, 4 /* SHOW_TEXT; also works in jsdom */);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const original = node.textContent ?? '';
    const source = original.trim();
    if (!source) continue;
    const prefix = original.slice(0, original.indexOf(source));
    const suffix = original.slice(original.indexOf(source) + source.length);
    ui(node, 'textContent', () => `${prefix}${t(source)}${suffix}`);
  }
  for (const node of root.querySelectorAll<HTMLElement>('[placeholder],[aria-label]')) {
    for (const attr of ['placeholder', 'aria-label'] as const) {
      const value = node.getAttribute(attr);
      if (value) ui(node, attr, () => t(value));
    }
  }
}

export function initBrainUi(api: AppApi): { refresh: () => Promise<void> } {
  const root = element('brainSettings');
  bindStaticText(root);
  const approvalBanner = createDecisionModal('brainApprovalDialog', t('Pending memory saves'));
  approvalBanner.classList.add('brain-approval-banner');
  approvalBanner.hidden = true;
  const results = element('brainResults');
  const editor = element<HTMLFormElement>('brainEditor');
  const fields = {
    id: element<HTMLInputElement>('brainMemoryId'),
    title: element<HTMLInputElement>('brainMemoryTitle'),
    content: element<HTMLTextAreaElement>('brainMemoryContent'),
    type: element<HTMLSelectElement>('brainMemoryType'),
    mode: element<HTMLSelectElement>('brainMemoryMode'),
    tags: element<HTMLInputElement>('brainMemoryTags')
  };
  const input = element<HTMLInputElement>('brainQuery');
  let selected: string | null = null;
  let selectedAuto = false;
  let autoUndoId: string | null = null;
  let generation = 0;
  const healthCaptions: Record<AutoHealthCode, string> = {
    saved: 'Saved locally', deduplicated: 'Already saved', 'no-source': 'Source question unavailable',
    'no-fact': 'No eligible fact', 'limit-or-repeat': 'Already attempted or daily limit reached',
    'approval-denied': 'Approval denied or expired', revoked: 'Capture authorization changed',
    'unknown-engine': 'Chat engine unavailable', failed: 'Capture failed'
  };
  function paintAutoHealth(health: BrainStatus['autoCaptureHealth']): void {
    const label = t('Last automatic capture');
    if (!health || !Number.isFinite(health.at)) {
      element('brainAutoCaptureStatus').textContent = `${label}: ${t('Not attempted yet')}`;
      return;
    }
    const when = new Date(health.at).toLocaleString();
    element('brainAutoCaptureStatus').textContent = `${label}: ${when} · ${t(healthCaptions[health.code] ?? 'Capture failed')}`;
  }

  function clearEditor(): void {
    selected = null;
    selectedAuto = false;
    fields.id.value = fields.title.value = fields.content.value = fields.tags.value = '';
    fields.type.value = 'semantic'; fields.mode.value = 'long_term';
    element('brainEditorTitle').textContent = t('New memory');
    element('brainDelete').hidden = true;
    element('brainEditorStatus').textContent = '';
  }
  function edit(memory: BrainMemory): void {
    selected = memory.id; fields.id.value = memory.id;
    selectedAuto = memory.provenance.source === 'chat' && memory.tags.includes('auto');
    fields.title.value = memory.title ?? ''; fields.content.value = memory.content;
    fields.type.value = memory.type; fields.mode.value = memory.mode;
    fields.tags.value = memory.tags.join(', ');
    element('brainEditorTitle').textContent = t('Edit memory');
    element('brainDelete').hidden = false;
    fields.content.focus();
  }
  function paintRows(rows: BrainMemory[]): void {
    results.replaceChildren();
    if (!rows.length) { results.append(plain(t('No memories found.'))); return; }
    for (const memory of rows) {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'brain-memory-row';
      row.setAttribute('aria-pressed', String(selected === memory.id));
      const body = document.createElement('span');
      const title = document.createElement('strong'); title.textContent = memory.title || memory.content.slice(0, 90);
      const description = document.createElement('small'); description.textContent = memory.content;
      body.append(title, description); row.append(body);
      row.addEventListener('click', () => { edit(memory); paintRows(rows); });
      results.append(row);
    }
  }
  async function search(): Promise<void> {
    const epoch = ++generation;
    try {
      const text = input.value.trim();
      const memories = text ? await request<BrainMemory[]>(api, 'memories.search', { query: text, limit: 100 }) : await request<BrainMemory[]>(api, 'memories.list');
      if (epoch === generation) paintRows(memories);
    } catch (error) {
      if (epoch === generation) results.replaceChildren(plain((error as Error).message));
    }
  }
  async function paintAutoSaved(): Promise<void> {
    const host = element('brainAutoSavedList');
    try {
      const items = await request<BrainMemory[]>(api, 'memories.autoList');
      host.replaceChildren();
      if (!items.length) { host.append(plain(t('No automatically saved memories.'))); return; }
      for (const memory of items) {
        const line = document.createElement('div'); line.className = 'brain-memory-row';
        const content = plain(memory.content);
        const controls = document.createElement('div'); controls.className = 'brain-actions';
        controls.append(button('Edit', () => { edit(memory); void search(); }), button('Remove', () => {
          void (async () => {
            if (!await askConfirm(t('Confirm'), t('Delete this memory?'))) return;
            try {
              if (!await request<boolean>(api, 'memories.autoDelete', { id: memory.id })) return;
              autoUndoId = memory.id;
              element('brainAutoUndo').hidden = false;
              if (selected === memory.id) clearEditor();
              await Promise.all([paintAutoSaved(), search(), refreshStatus()]);
            } catch (error) { toast((error as Error).message); }
          })();
        }));
        line.append(content, controls); host.append(line);
      }
    } catch (error) { host.replaceChildren(plain((error as Error).message)); }
  }
  async function refresh(): Promise<void> {
    try {
      const [status, sources] = await Promise.all([
        request<BrainStatus>(api, 'status'),
        request<BrainProviderStatus[]>(api, 'sources')
      ]);
      element('brainStatus').textContent = status.available ? t('Local memory available') : t('Local memory unavailable');
      element('brainCount').textContent = `${t('Memories')}: ${status.count}${status.claudeMemSavedPending ? ` · ${t('Pending in claude-mem: {0}', [String(status.claudeMemSavedPending)])}` : ''}`;
      element('brainSize').textContent = `${t('Storage')}: ${Math.round(status.bytes / 1024)} KiB`;
      paintAutoHealth(status.autoCaptureHealth);
      paintSources(sources);
      paintRefreshWarning(status.chatgptRefresh ?? null);
    } catch { element('brainStatus').textContent = t('Local memory unavailable'); }
    try {
      const settings = await request<BrainSettings>(api, 'settings.get');
      element<HTMLInputElement>('brainChatgptTools').checked = settings.chatgptTools;
      element<HTMLInputElement>('brainApiChatTools').checked = settings.apiChatTools;
      element<HTMLInputElement>('brainAskBeforeSave').checked = settings.askBeforeSaving;
      element<HTMLInputElement>('brainAutoCapture').checked = settings.autoCapture;
      element<HTMLInputElement>('brainAutoCaptureAskBefore').checked = settings.autoCaptureAskBefore;
      element<HTMLInputElement>('brainRemoteRecall').checked = settings.remoteRecall;
      element<HTMLInputElement>('brainRemoteSync').checked = settings.remoteSync;
      providers.paint(settings);
      element<HTMLInputElement>('brainEngineTools').checked = settings.enginesEnabled;
      element<HTMLInputElement>('brainAutoInject').checked = settings.autoInject;
    } catch { /* No setting is silently changed when its saved file cannot be read. */ }
    await Promise.all([search(), paintPending(), paintAutoSaved()]);
  }
  function paintSources(sources: BrainProviderStatus[]): void {
    element('brainSources').replaceChildren(...sources.map(source => plain(`${source.label}: ${providerStateText(source)}${source.count !== undefined ? ` · ${t('Memories')}: ${source.count}` : ''}`)));
    providers.statuses(sources);
  }
  function paintRefreshWarning(state: string | null): void {
    const warning = element('brainRefreshWarning');
    // `current` means ChatGPT confirmed the Core declaration that includes the memory tools.
    warning.hidden = !state || state === 'current';
    warning.textContent = state === 'unpublished' ? t('The Core plugin is not connected, so ChatGPT cannot use the memory tools yet.')
      : t('ChatGPT has not refreshed the Core plugin yet, so it cannot use the memory tools. Refresh the Core plugin in ChatGPT, then start a new chat.');
  }
  const providers = providerPanel(api, () => void refresh());
  async function paintPending(): Promise<void> {
    const host = element('brainPending');
    host.replaceChildren();
    approvalBanner.replaceChildren();
    try {
      const pending = await request<Array<{ id: string; chat: string; content: string }>>(api, 'pending.list');
      element('brainApprovalsSection').classList.toggle('has-pending', pending.length > 0);
      if (!pending.length) {
        presentDecisionModal(approvalBanner, false, { blocking: false });
        approvalBanner.hidden = true;
        host.append(plain(t('No pending memory approvals.')));
        return;
      }
      const heading = document.createElement('strong'); heading.textContent = t('Approve saving a memory?');
      approvalBanner.append(heading);
      for (const entry of pending) {
        const line = document.createElement('div'); line.className = 'brain-pending-row';
        const description = plain(entry.content);
        const actions = document.createElement('div');
        const decide = async (accepted: boolean): Promise<void> => {
          try { await request(api, 'pending.decide', { id: entry.id, accepted }); await paintPending(); }
          catch (error) { toast((error as Error).message); }
        };
        actions.append(button('Approve', () => void decide(true)), button('Deny', () => void decide(false)));
        line.append(description, actions); host.append(line);
        const bannerLine = line.cloneNode(true) as HTMLElement;
        const bannerActions = bannerLine.querySelector('div')!;
        bannerActions.replaceChildren(button('Approve', () => void decide(true)), button('Deny', () => void decide(false)));
        approvalBanner.append(bannerLine);
      }
      approvalBanner.hidden = false;
      presentDecisionModal(approvalBanner, true, { blocking: false });
    } catch {
      presentDecisionModal(approvalBanner, false, { blocking: false });
      approvalBanner.hidden = true;
      host.append(plain(t('Could not load pending memory approvals.')));
    }
  }
  api.onBrainApprovalsChanged(() => { void paintPending(); });
  api.onBrainAutoSaved(() => {
    toast(t('Memory saved'));
    void Promise.all([paintAutoSaved(), search(), refreshStatus()]);
  });
  root.querySelector('#brainRefresh')?.addEventListener('click', () => void refresh());
  root.querySelector('#brainPendingRefresh')?.addEventListener('click', () => void paintPending());
  root.querySelector('#brainDoctorRun')?.addEventListener('click', async () => {
    try {
      element('brainDoctor').textContent = t('Checking…');
      const doctor = await request<{ available: boolean; quickCheck: boolean; fts: boolean; providers?: BrainProviderStatus[]; chatgptRefresh?: string | null }>(api, 'doctor');
      const lines = [`${t('Database')}: ${doctor.available ? 'OK' : t('Unavailable')}  ·  SQLite: ${doctor.quickCheck ? 'OK' : 'FAIL'}  ·  FTS5: ${doctor.fts ? 'OK' : 'FAIL'}`];
      for (const provider of (doctor.providers ?? []).filter(row => row.id !== 'local'))
        lines.push(`${provider.label}: ${providerStateText(provider)}${provider.detail ? ` (${provider.detail})` : ''}`);
      element('brainDoctor').replaceChildren(...lines.map(plain));
      if (doctor.providers) paintSources(doctor.providers);
      paintRefreshWarning(doctor.chatgptRefresh ?? null);
    } catch { element('brainDoctor').textContent = t('Diagnosis unavailable'); }
  });
  root.querySelector('#brainSearchForm')?.addEventListener('submit', event => { event.preventDefault(); void search(); });
  root.querySelector('#brainClear')?.addEventListener('click', () => { input.value = ''; void search(); });
  root.querySelector('#brainNew')?.addEventListener('click', clearEditor);
  editor.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      const memory = {
        content: fields.content.value, title: fields.title.value || undefined,
        type: fields.type.value, mode: fields.mode.value,
        tags: fields.tags.value.split(',').map(tag => tag.trim()).filter(Boolean).slice(0, 12)
      };
      const saved = await request<BrainMemory>(api, selected ? 'memories.update' : 'memories.save', selected ? { ...memory, id: selected } : memory);
      edit(saved); element('brainEditorStatus').textContent = t('Memory saved');
      await search(); await refreshStatus(); await paintAutoSaved();
    } catch (error) { element('brainEditorStatus').textContent = (error as Error).message; }
  });
  async function refreshStatus(): Promise<void> {
    try {
      const status = await request<BrainStatus>(api, 'status');
      element('brainCount').textContent = `${t('Memories')}: ${status.count}`;
      paintAutoHealth(status.autoCaptureHealth);
    } catch { /* existing status remains visible */ }
  }
  root.querySelector('#brainDelete')?.addEventListener('click', async () => {
    if (!selected || !await askConfirm(t('Confirm'), t('Delete this memory?'))) return;
    try {
      const id = selected;
      const auto = selectedAuto;
      const removed = await request<boolean>(api, auto ? 'memories.autoDelete' : 'memories.delete', { id });
      if (!removed) return;
      if (auto) { autoUndoId = id; element('brainAutoUndo').hidden = false; }
      clearEditor(); await Promise.all([search(), paintAutoSaved(), refreshStatus()]);
    }
    catch (error) { toast((error as Error).message); }
  });
  root.querySelector('#brainAutoUndo')?.addEventListener('click', async () => {
    if (!autoUndoId) return;
    try {
      const restored = await request<BrainMemory | null>(api, 'memories.autoUndo', { id: autoUndoId });
      if (!restored) { toast(t('Could not undo removal.')); return; }
      autoUndoId = null; element('brainAutoUndo').hidden = true;
      await Promise.all([paintAutoSaved(), search(), refreshStatus()]);
      toast(t('Memory restored'));
    } catch (error) { toast((error as Error).message); }
  });
  root.querySelector('#brainExport')?.addEventListener('click', async () => {
    try { const done = await request<boolean>(api, 'memories.export'); if (done) toast(t('Memory export saved')); }
    catch (error) { toast((error as Error).message); }
  });
  for (const [id, key] of [ ['brainChatgptTools', 'chatgptTools'], ['brainApiChatTools', 'apiChatTools'], ['brainAskBeforeSave', 'askBeforeSaving'], ['brainAutoCapture', 'autoCapture'], ['brainAutoCaptureAskBefore', 'autoCaptureAskBefore'], ['brainRemoteRecall', 'remoteRecall'], ['brainRemoteSync', 'remoteSync'], ['brainEngineTools', 'enginesEnabled'], ['brainAutoInject', 'autoInject'] ] as const) {
    const control = element<HTMLInputElement>(id);
    control.addEventListener('change', async () => {
      try { await request(api, 'settings.set', { [key]: control.checked });
        if (key === 'chatgptTools' || key === 'autoCapture') void refresh(); }
      catch (error) { control.checked = !control.checked; toast((error as Error).message); }
    });
  }
  onLanguageChange(() => { void search(); void refreshStatus(); });
  void refresh();
  return { refresh };
}

const SOURCE_LABELS: Record<BrainRecallItem['source'] | 'claudeMem', string> = { local: 'Local', aiMemory: 'ai-memory', openviking: 'OpenViking', marksApi: 'Marks API', claudeMem: 'claude-mem' };
function providerStateText(status: BrainProviderStatus): string {
  const labels: Record<BrainProviderStatus['state'], string> = { ok: 'OK', disabled: 'Off', stopped: 'Stopped', 'needs-key': 'Needs key', insecure: 'Insecure HTTP refused', unauthorized: 'Credential rejected', error: 'Error' };
  return t(labels[status.state]);
}

/** /recall is a user-selected, unsent draft operation; remote sources only with remote recall on. */
export function openBrainRecall(api: AppApi, draft: HTMLTextAreaElement, initialQuery = ''): void {
  const dialog = document.createElement('dialog'); dialog.className = 'brain-recall-dialog';
  const title = document.createElement('h2'); title.textContent = t('Recall memories');
  const description = plain(t('Choose which memories to insert as background context into the message. Nothing is sent automatically.'));
  const form = document.createElement('form'); form.method = 'dialog';
  const query = document.createElement('input'); query.type = 'search'; query.placeholder = t('Search saved memories…'); query.maxLength = 400;
  query.value = initialQuery.slice(0, 400);
  const find = button('Search', () => void search());
  form.addEventListener('submit', event => { event.preventDefault(); void search(); });
  form.append(query, find);
  const results = document.createElement('div'); results.className = 'brain-recall-results';
  const hint = plain(''); hint.className = 'brain-recall-hint'; hint.setAttribute('role', 'status');
  const actions = document.createElement('div'); actions.className = 'brain-recall-actions';
  const cancel = button('Cancel', () => dialog.close());
  const checked = () => [...results.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')];
  const insert = button('Insert into message', () => {
    const selected = checked().map(box => box.dataset.text ?? '').filter(Boolean);
    if (!selected.length) { updateInsert(); return; }
    const block = `<memory-context>\n${selected.join('\n\n').replaceAll('</memory-context>', '&lt;/memory-context&gt;')}\n</memory-context>`;
    draft.value = draft.value.trim() ? `${block}\n\n${draft.value}` : block;
    draft.dispatchEvent(new Event('input', { bubbles: true })); draft.focus(); dialog.close();
  });
  insert.dataset.action = 'insert';
  /** Never a silent button: disabled with a reason until at least one memory is chosen. */
  function updateInsert(): void {
    const count = checked().length;
    const any = results.querySelector('input[type="checkbox"]') !== null;
    insert.disabled = count === 0;
    hint.textContent = count === 0 && any ? t('Select at least one memory to insert.') : '';
  }
  results.addEventListener('change', updateInsert);
  actions.append(cancel, insert); dialog.append(title, description, form, results, hint, actions); document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  let epoch = 0;
  async function search(): Promise<void> {
    const mine = ++epoch;
    insert.disabled = true; hint.textContent = '';
    results.replaceChildren(plain(t('Searching local memories…')));
    try {
      const text = query.value.trim();
      let items: BrainRecallItem[]; let errors: BrainRecallResult['errors'] = [];
      if (text) ({ items, errors } = await request<BrainRecallResult>(api, 'recall', { query: text, limit: 12 }));
      else items = (await request<BrainMemory[]>(api, 'memories.list')).slice(0, 12).map(memory => ({ source: 'local', id: memory.id, content: memory.content, ...(memory.title ? { title: memory.title } : {}), contentHash: memory.contentHash }));
      if (mine !== epoch) return;
      results.replaceChildren();
      for (const item of items.slice(0, 12)) {
        const label = document.createElement('label'), box = document.createElement('input'); box.type = 'checkbox';
        const source = SOURCE_LABELS[item.source];
        box.dataset.text = `[${source}] ${item.title ? `${item.title}: ` : ''}${item.content}`;
        const badge = document.createElement('span'); badge.className = 'brain-recall-source'; badge.textContent = item.source === 'local' ? t('Local') : source;
        const body = document.createElement('span'); body.textContent = item.title ? `${item.title}: ${item.content}` : item.content;
        label.append(box, badge, body); results.append(label);
      }
      // One result is the obvious choice; preselect it so Insert works at once.
      const boxes = results.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
      if (boxes.length === 1) boxes[0]!.checked = true;
      if (!items.length) results.append(plain(text ? t('No memories found.') : t('No memories yet: use /remember or the Brain page.')));
      if (errors.length) results.append(plain(t('Some sources were unavailable: {0}', [errors.map(row => `${SOURCE_LABELS[row.source]} (${row.error})`).join(', ')])));
      updateInsert();
    } catch (error) { if (mine === epoch) { results.replaceChildren(plain((error as Error).message)); updateInsert(); } }
  }
  updateInsert();
  dialog.showModal(); query.focus(); void search();
}

/** Brain page provider cards: enable, URL, auth, vault key, MarksCode import and a live test. */
function providerPanel(api: AppApi, changed: () => void): { paint: (settings: BrainSettings) => void; statuses: (rows: BrainProviderStatus[]) => void } {
  const host = element('brainProviders');
  const stateNodes = new Map<string, HTMLElement>();
  const keyNodes = new Map<string, HTMLElement>();
  const keyInputs = new Map<string, HTMLInputElement>();
  let painted = false;
  const save = async (id: BrainProviderId, patch: Record<string, unknown>): Promise<boolean> => {
    try { await request(api, 'settings.set', { providers: { [id]: patch } }); changed(); return true; }
    catch (error) { toast((error as Error).message); return false; }
  };
  const checkbox = (caption: string, value: boolean, onChange: (value: boolean, box: HTMLInputElement) => void): HTMLLabelElement => {
    const label = document.createElement('label'); label.className = 'brain-provider-row';
    const box = document.createElement('input'); box.type = 'checkbox'; box.checked = value;
    box.addEventListener('change', () => onChange(box.checked, box));
    const text = document.createElement('span'); text.textContent = t(caption);
    label.append(box, text); return label;
  };
  const field = (caption: string, value: string, type: string, onChange?: (value: string) => void): { row: HTMLLabelElement; input: HTMLInputElement } => {
    const row = document.createElement('label'); row.className = 'brain-provider-row';
    const text = document.createElement('span'); text.textContent = t(caption);
    const input = document.createElement('input'); input.type = type; input.value = value; input.maxLength = type === 'password' ? 16384 : 300;
    input.autocomplete = 'off'; input.spellcheck = false;
    if (onChange) input.addEventListener('change', () => onChange(input.value.trim()));
    row.append(text, input); return { row, input };
  };
  function card(id: BrainProviderId, settings: BrainSettings): HTMLElement {
    const config = settings.providers[id] as Record<string, any>;
    const node = document.createElement('div'); node.className = 'brain-provider'; node.dataset.provider = id;
    const head = document.createElement('div'); head.className = 'brain-provider-head';
    const name = document.createElement('strong'); name.textContent = SOURCE_LABELS[id];
    const state = document.createElement('span'); state.className = 'brain-provider-state'; state.dataset.state = config.enabled ? 'unknown' : 'disabled';
    state.textContent = config.enabled ? '' : t('Off'); stateNodes.set(id, state);
    head.append(name, state);
    node.append(head, checkbox('Enabled', config.enabled, (value, box) => void save(id, { enabled: value }).then(done => { if (!done) box.checked = !value; })));
    node.append(field('Server URL', config.url, 'url', value => void save(id, { url: value })).row);
    if (id === 'aiMemory') node.append(field('Project (optional)', config.project, 'text', value => void save(id, { project: value })).row);
    if (id === 'marksApi') {
      const warning = plain(t('This server only speaks plain HTTP: queries, memories and credentials cross the network unencrypted.'));
      warning.className = 'brain-warning'; warning.hidden = !String(config.url).startsWith('http:');
      node.append(warning, checkbox('Allow insecure HTTP', config.insecureHttp, value => void save(id, { insecureHttp: value })));
      const row = document.createElement('label'); row.className = 'brain-provider-row';
      const text = document.createElement('span'); text.textContent = t('Authentication');
      const select = document.createElement('select');
      for (const [value, caption] of [['apiKey', 'API key'], ['markspanel', 'Markspanel session'], ['both', 'API key and Markspanel session']] as const) {
        const option = document.createElement('option'); option.value = value; option.textContent = t(caption); select.append(option);
      }
      select.value = config.auth;
      select.addEventListener('change', () => void save(id, { auth: select.value }));
      row.append(text, select); node.append(row);
    }
    if (id === 'openviking') node.append(plain(t('Without a key, OpenViking must run in trusted mode on this computer. Start it with: openviking-server --config ~/.openviking/ov.conf')));
    const key = document.createElement('p'); key.className = 'brain-provider-state'; keyNodes.set(id, key);
    const password = field('Vault master password', '', 'password');
    const value = field('Key or token', '', 'password');
    keyInputs.set(id, value.input);
    const actions = document.createElement('div'); actions.className = 'brain-provider-row';
    const run = async (action: string, payload: Record<string, unknown>, done: string): Promise<void> => {
      if (!password.input.value) { toast(t('Enter the vault master password first.')); password.input.focus(); return; }
      try { await request(api, action, { id, password: password.input.value, ...payload }); toast(t(done)); password.input.value = value.input.value = ''; changed(); }
      catch (error) { toast((error as Error).message); }
    };
    actions.append(button('Save key to vault', () => { if (!value.input.value.trim()) { value.input.focus(); return; } void run('providers.setKey', { value: value.input.value }, 'Key saved in the vault'); }));
    if (id !== 'openviking') actions.append(button('Import from MarksCode', () => void run('providers.importMarksCode', {}, 'Key saved in the vault')));
    actions.append(button('Test connection', async () => {
      state.textContent = t('Checking…');
      try { const row = await request<BrainProviderStatus | undefined>(api, 'providers.test', { id }); if (row) paintState(row); }
      catch (error) { state.textContent = (error as Error).message; }
    }));
    node.append(key, password.row, value.row, actions);
    return node;
  }
  function paintState(row: BrainProviderStatus): void {
    const state = stateNodes.get(row.id); const key = keyNodes.get(row.id);
    if (state) { state.dataset.state = row.state; state.textContent = `${providerStateText(row)}${row.detail ? ` · ${row.detail}` : ''}`; }
    if (key) key.textContent = t(row.hasKey === undefined ? 'Credential status unavailable' : row.hasKey ? 'Key in vault' : 'No key');
    const input = keyInputs.get(row.id);
    if (input) {
      input.placeholder = row.hasKey ? '••••••••' : '';
      input.setAttribute('aria-description', t(row.hasKey === undefined ? 'Credential status unavailable' : row.hasKey ? 'Key in vault' : 'No key'));
    }
  }
  return {
    paint(settings) {
      // Repaint only once per page load so typing in a field is never replaced underneath.
      if (painted && host.childElementCount) return;
      painted = true;
      host.replaceChildren(...(['aiMemory', 'openviking', 'marksApi'] as const).map(id => card(id, settings)));
    },
    statuses(rows) { for (const row of rows) if (row.id !== 'local') paintState(row); }
  };
}

type SavedReply = { synced?: Array<{ source: BrainRecallItem['source'] | 'claudeMem'; ok: boolean; pending?: boolean; error?: string }> };
function toastSaved(saved: SavedReply | null): void {
  const synced = (saved?.synced ?? []).filter(row => row.ok).map(row => SOURCE_LABELS[row.source]);
  const claude = saved?.synced?.find(row => row.source === 'claudeMem');
  toast(claude?.pending ? t('Memory saved; pending in claude-mem')
    : claude?.error ? t('Memory saved locally; claude-mem needs a chat slot')
      : synced.length ? t('Memory saved and synced to {0}', [synced.join(', ')]) : t('Memory saved'));
}

/**
 * `/remember <text>` (or text selected or left in the composer) saves exactly that text. In a chat
 * it is saved through `chat.save`, so main gives it the chat's provenance and project scope.
 */
export async function rememberBrainSelection(api: AppApi, draft: HTMLTextAreaElement, options: { clearOnSave?: boolean; sessionId?: string | null } = {}): Promise<boolean> {
  const start = draft.selectionStart ?? 0, end = draft.selectionEnd ?? 0;
  const text = (end > start ? draft.value.slice(start, end) : draft.value).trim();
  if (!text) { toast(t('Open a chat to remember its conversation, or type /remember followed by the text to save.')); return false; }
  try {
    const content = text.slice(0, 4000);
    const saved = options.sessionId
      ? await request<SavedReply>(api, 'chat.save', { sessionId: options.sessionId, content })
      : await request<SavedReply>(api, 'memories.save', { content });
    toastSaved(saved);
    // A typed `/remember <text>` leaves nothing behind that could be sent by mistake.
    if (options.clearOnSave && draft.value.trim() === text) { draft.value = ''; draft.dispatchEvent(new Event('input', { bubbles: true })); }
    return true;
  }
  catch (error) { toast((error as Error).message); return false; }
}

/** The model-free fallback: the chat's newest finished answer, bounded and redacted in main, as one memory. */
export async function rememberLatestAnswer(api: AppApi, sessionId: string): Promise<boolean> {
  try {
    const saved = await request<SavedReply | null>(api, 'chat.saveLatestAnswer', { sessionId });
    if (!saved) { toast(t('This chat has no finished answer to remember yet.')); return false; }
    toastSaved(saved);
    return true;
  } catch (error) { toast((error as Error).message); return false; }
}

/** What `/remember` asks the chat's model to do; sent as an ordinary message in the user's language. */
export const rememberChatInstruction = (): string => t('Review our conversation so far and save what is worth keeping with the memory_save tool: decisions, facts, preferences and open next steps. Save one memory per distinct item, each with a clear title and a few tags. Skip small talk, and never save passwords, keys or other secrets. I will approve each memory before it is saved.');

type ChatTools = { available: boolean; reason?: 'chatgpt-off' | 'chatgpt-refresh' | 'api-off' | 'engines-off' | 'engine-unsupported' | 'read-only' };
function missingToolsText(reason: ChatTools['reason']): string {
  switch (reason) {
    case 'chatgpt-off': return t('This chat cannot save memories yet. Turn on “ChatGPT memory tools” on the Brain page.');
    case 'chatgpt-refresh': return t('ChatGPT has not refreshed the Core plugin with the memory tools yet. Refresh the Core plugin in ChatGPT, then use /remember again.');
    case 'api-off': return t('This chat cannot save memories yet. Turn on “API chat memory tools” on the Brain page.');
    case 'engines-off': return t('This chat cannot save memories yet. Turn on “Agent engine memory tools” on the Brain page; it applies to new engine processes.');
    case 'read-only': return t('Saving memories needs the Edit permission. Turn off read-only mode or allow editing in Settings.');
    default: return t('Memory tools are not available for this chat here. You can save its last answer instead.');
  }
}

/**
 * `/remember` with nothing to save in a chat: asks the chat's own model to save the conversation's
 * durable knowledge through `memory_save`, whose approval card shows each memory first. When the
 * chat's model has no memory tools, nothing is sent: the toast names the switch to turn on.
 */
export async function rememberChatContext(api: AppApi, chat: { sessionId: string; send: (text: string) => Promise<boolean>; openBrain: () => void }): Promise<'sent' | 'unavailable' | 'failed'> {
  let tools: ChatTools;
  try { tools = await request<ChatTools>(api, 'chat.tools', { sessionId: chat.sessionId }); }
  catch (error) { toast((error as Error).message); return 'failed'; }
  if (!tools.available) {
    toast(missingToolsText(tools.reason), [
      { label: t('Open Brain'), run: chat.openBrain },
      { label: t('Save last answer'), run: () => { void rememberLatestAnswer(api, chat.sessionId); } }
    ]);
    return 'unavailable';
  }
  return await chat.send(rememberChatInstruction()) ? 'sent' : 'failed';
}
