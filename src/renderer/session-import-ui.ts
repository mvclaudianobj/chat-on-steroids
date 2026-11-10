/** Session import is an explicit two-sided choice. Source history never becomes instructions. */
import type { AppApi } from '../preload/index.js';
import type { SessionImportDatabase, SessionImportPage, SessionImportPreview, SessionImportTarget, SessionImportOutcome } from '../shared/session-import.js';
import { askConfirm } from './ask-dialog.js';
import { t } from './i18n.js';

type Reply<T> = {ok: true; data: T} | {ok: false; error: string};
async function request<T>(api: AppApi, action: string, fields: Record<string, unknown> = {}): Promise<T> {
  const reply = await api.sessionImport(action, fields) as Reply<T>;
  if (!reply.ok) throw new Error(reply.error);
  return reply.data;
}
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = ''): HTMLElementTagNameMap[K] => {
  const created = document.createElement(tag);
  if (className) created.className = className;
  return created;
};
function labeled<T extends HTMLElement>(label: string, control: T): HTMLElement {
  const field = node('label', 'session-import-field');
  const heading = node('span'); heading.textContent = t(label);
  field.append(heading, control);
  return field;
}
function control(label: string, handler: () => void, kind = 'btn'): HTMLButtonElement {
  const button = node('button', kind); button.type = 'button'; button.textContent = t(label);
  button.addEventListener('click', handler);
  return button;
}

export function initSessionImportUi(api: AppApi, selectedChatId: () => string | null): void {
  document.getElementById('chatSessionImport')?.addEventListener('click', () => void show());
  async function show(): Promise<void> {
    const dialog = node('dialog', 'plugin-dialog session-import-dialog');
    dialog.setAttribute('aria-label', t('Import session'));
    const heading = node('h2'); heading.textContent = t('Import session');
    const description = node('p'); description.textContent = t('Review an old MarksCode/OpenCode session and choose the Chat Marks chat that will receive its briefing.');
    const source = node('select');
    const query = node('input'); query.type = 'search'; query.placeholder = t('Filter title, path or ID'); query.maxLength = 200;
    const sourceControls = node('div', 'session-import-controls');
    const list = node('div', 'session-import-list');
    const listStatus = node('span');
    const previous = control('Previous page', () => { page = Math.max(0, page - 1); void listSessions(); });
    const next = control('Next page', () => { page++; void listSessions(); });
    sourceControls.append(previous, listStatus, next);
    const target = node('select');
    const targetFilter = node('input'); targetFilter.type = 'search'; targetFilter.placeholder = t('Find destination chat'); targetFilter.maxLength = 120;
    const preview = node('pre', 'session-import-preview'); preview.setAttribute('role', 'status');
    const result = node('p'); result.setAttribute('role', 'status'); result.setAttribute('aria-live', 'polite');
    const actions = node('div', 'session-import-actions');
    const close = control('Close', () => dialog.close());
    const refresh = control('Refresh sources', () => void refreshSources());
    const search = control('Search', () => { page = 0; void listSessions(); });
    const inspect = control('Preview briefing', () => void makePreview());
    const send = control('Import into chat', () => void deliver(), 'btn btn-solid');
    const nativeExport = control('Export to OpenCode', () => void exportOpenCode());
    const filters = node('div', 'session-import-filters');
    filters.append(labeled('Select source database', source), labeled('Search sessions', query), search);
    const destination = node('div', 'session-import-filters');
    destination.append(labeled('Search destinations', targetFilter), labeled('Choose destination chat', target));
    actions.append(refresh, inspect, send, nativeExport, close);
    dialog.append(heading, description, filters, list, sourceControls, destination, preview, result, actions);
    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.showModal();

    let page = 0;
    let selected: string | null = null;
    let selectionLabel = '';
    let currentPreview: SessionImportPreview | null = null;
    let sources: SessionImportDatabase[] = [];
    let targets: SessionImportTarget[] = [];
    let epoch = 0;
    let busy = false;
    const enable = (): void => {
      inspect.disabled = busy || !selected;
      send.disabled = busy || !currentPreview || !target.value;
      nativeExport.disabled = busy || !currentPreview;
      previous.disabled = busy || page <= 0;
      close.disabled = busy;
    };
    const fail = (error: unknown): void => { result.textContent = error instanceof Error ? error.message : t('Session import unavailable'); };
    const resetPreview = (): void => { currentPreview = null; preview.textContent = ''; result.textContent = ''; enable(); };

    const paintTargets = (): void => {
      const previousValue = target.value || selectedChatId();
      const filter = targetFilter.value.toLocaleLowerCase();
      target.replaceChildren();
      for (const entry of targets) {
        if (filter && !`${entry.title} ${entry.id} ${entry.engine}`.toLocaleLowerCase().includes(filter)) continue;
        const item = node('option'); item.value = entry.id;
        item.textContent = `${entry.title} · ${entry.engine} (${entry.id.slice(0, 8)})`;
        target.append(item);
      }
      if (previousValue && [...target.options].some(option => option.value === previousValue)) target.value = previousValue;
      enable();
    };
    targetFilter.addEventListener('input', paintTargets);
    target.addEventListener('change', enable);

    async function refreshSources(): Promise<void> {
      const own = ++epoch;
      try {
        const [found, available] = await Promise.all([
          request<SessionImportDatabase[]>(api, 'databases'), request<SessionImportTarget[]>(api, 'targets')
        ]);
        if (own !== epoch || !dialog.open) return;
        const keep = source.value;
        sources = found; targets = available;
        source.replaceChildren();
        for (const db of sources) {
          const option = node('option'); option.value = db.id;
          option.textContent = `${db.folder}/${db.name} · ${db.count} ${t('sessions')}`;
          source.append(option);
        }
        if (keep && sources.some(db => db.id === keep)) source.value = keep;
        paintTargets();
        page = 0; selected = null; resetPreview();
        await listSessions();
      } catch (error) { if (own === epoch) fail(error); }
    }
    source.addEventListener('change', () => { page = 0; selected = null; resetPreview(); void listSessions(); });
    query.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); page = 0; void listSessions(); } });

    async function listSessions(): Promise<void> {
      const own = ++epoch;
      list.replaceChildren();
      if (!source.value) { listStatus.textContent = t('No source databases found'); return; }
      listStatus.textContent = t('Loading sessions…');
      try {
        const response = await request<SessionImportPage>(api, 'sessions', { sourceId: source.value, query: query.value, page });
        if (own !== epoch || !dialog.open) return;
        page = response.page;
        listStatus.textContent = `${response.total} ${t('sessions')} · ${t('Page')} ${page + 1}`;
        for (const row of response.sessions) {
          const button = node('button', 'btn session-import-row'); button.type = 'button';
          button.textContent = `${row.title}  ·  ${row.directory}  ·  ${row.id.slice(0, 28)}`;
          button.setAttribute('aria-pressed', String(selected === row.id));
          button.addEventListener('click', () => {
            selected = row.id; selectionLabel = row.title; resetPreview();
            list.querySelectorAll('button').forEach(item => item.setAttribute('aria-pressed', String(item === button)));
            enable();
          });
          list.append(button);
        }
        if (!response.sessions.length) list.textContent = t('No sessions match the filter');
        next.disabled = busy || (page + 1) * response.pageSize >= response.total;
        previous.disabled = busy || page === 0;
        enable();
        next.disabled = busy || (page + 1) * response.pageSize >= response.total;
      } catch (error) { if (own === epoch) fail(error); }
    }

    async function makePreview(): Promise<void> {
      if (!source.value || !selected) return;
      busy = true; enable(); result.textContent = t('Preparing redacted briefing…');
      try {
        currentPreview = await request<SessionImportPreview>(api, 'preview', { sourceId: source.value, sessionId: selected });
        preview.textContent = currentPreview.briefing;
        result.textContent = `${t('Preview ready')}: ${currentPreview.chars} ${t('characters')}`;
      } catch (error) { resetPreview(); fail(error); }
      finally { busy = false; enable(); }
    }
    async function perform(action: 'send' | 'exportOpenCode'): Promise<void> {
      const item = currentPreview;
      if (!item || busy || !source.value || !selected || item.sessionId !== selected || item.sourceId !== source.value) return;
      const dest = targets.find(row => row.id === target.value);
      if (action === 'send' && !dest) { result.textContent = t('Select a destination chat'); return; }
      const what = action === 'send' ? `${t('Import into chat')}: ${dest!.title}` : t('Export to OpenCode');
      // The confirmation itself is asynchronous. Own the action before showing it,
      // so two rapid clicks cannot allocate independent request IDs and send twice.
      busy = true; enable();
      try {
        if (!await askConfirm(t('Confirm'), `${what}\n${selectionLabel}\n${t('The original database will remain read-only.')}`)) return;
        result.textContent = t('Submitting session import…');
        const details = action === 'send' ? { targetSessionId: dest!.id, targetConversationId: dest!.conversationId } : {};
        const outcome = await request<SessionImportOutcome>(api, action, {
          sourceId: item.sourceId, sessionId: item.sessionId, digest: item.digest,
          ...details, requestId: crypto.randomUUID(), confirmed: true
        });
        result.textContent = outcome.status === 'queued' ? t('Import accepted into the chat queue; delivery is not yet confirmed.')
          : outcome.status === 'started' ? (action === 'send' ? t('The CLI turn started; completion is not yet confirmed.') : t('Export committed to the OpenCode database.'))
          : outcome.status === 'already-imported' ? t('The OpenCode session is already present.')
          : t('Import status is uncertain. Check the chat history before trying again.');
        currentPreview = null; // No accidental repeat after a successful or ambiguous transport.
      } catch (error) { currentPreview = null; fail(error); }
      finally { busy = false; enable(); }
    }
    async function deliver(): Promise<void> { await perform('send'); }
    async function exportOpenCode(): Promise<void> { await perform('exportOpenCode'); }
    await refreshSources();
  }
}
