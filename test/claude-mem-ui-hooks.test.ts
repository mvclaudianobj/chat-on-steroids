import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

vi.mock('../src/renderer/i18n.js', () => ({ t: (value: string) => value, onLanguageChange: vi.fn() }));
const { mountClaudeMemUi } = await import('../src/renderer/claude-mem-ui.js');

afterEach(() => { delete (globalThis as { document?: Document }).document; });

describe('claude-mem CLI hook settings UI', () => {
  it('keeps cross-slot history opt-in and labels returned history explicitly', async () => {
    const dom = new JSDOM('<div id="brainDynamicMemory"></div>');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
    const searchPayloads: unknown[] = [];
    const api = { brain: vi.fn(async (action: string, payload?: unknown) => {
      if (action === 'claudeMem.status') return { ok: true, data: { state: 'idle', done: 5, total: 5, archivedDone: 2, archivedTotal: 3, historySessions: 2, excludedSessions: 1, imported: 8, skipped: 2 } };
      if (action === 'claudeMem.runtime') return { ok: true, data: { state: 'healthy', enabled: true, searchAvailable: true,
        cliHooks: { claude: 'not-connected', codex: 'not-connected', opencode: 'not-connected' } } };
      if (action === 'claudeMem.observer.status') return { ok: true, data: { provider: 'chatmarks', consented: false, hasKey: false } };
      if (action === 'settings.get') return { ok: true, data: { claudeMemObserver: { provider: 'chatmarks', model: '' } } };
      if (action === 'claudeMem.search') { searchPayloads.push(payload); return { ok: true, data: [{ id: 'history-1', namespace: 'history', content: 'Legacy cross-slot fact.' }] }; }
      return { ok: false, error: 'unexpected action' };
    }) };
    const ui = mountClaudeMemUi(api as never);
    await ui.refresh();
    expect(dom.window.document.body.textContent).toContain('Eligible sessions: 4');
    expect(dom.window.document.body.textContent).toContain('Legacy sessions stored in shared history: 2');
    expect(dom.window.document.body.textContent).toContain('Import progress includes exclusions already resolved');
    expect(dom.window.document.body.textContent).toContain('Archived session import: 2 / 3');
    expect(dom.window.document.body.textContent).toContain('Archived import counts excluded sessions as resolved');
    const optIn = Array.from(dom.window.document.querySelectorAll('label.setting-row'))
      .find(row => row.textContent?.includes('Include legacy history across slots'))!.querySelector('input') as HTMLInputElement;
    expect(optIn.checked).toBe(false);
    const slot = dom.window.document.querySelector('form select') as HTMLSelectElement;
    slot.value = '2';
    slot.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    const query = dom.window.document.querySelector('input[type="search"]') as HTMLInputElement;
    query.value = 'legacy';
    dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(searchPayloads.some(payload => (payload as { includeHistory?: boolean }).includeHistory === false)).toBe(true));
    optIn.checked = true;
    dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(searchPayloads.some(payload => (payload as { includeHistory?: boolean }).includeHistory === true)).toBe(true));
    expect(dom.window.document.querySelector('.brain-memory-row')?.textContent).toContain('Legacy history');
    dom.window.close();
  });

  it('shows per-CLI status and lets OpenCode be selected when disconnected', async () => {
    const dom = new JSDOM('<div id="brainDynamicMemory"></div>');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
    const api = { brain: vi.fn(async (action: string) => {
      if (action === 'claudeMem.status') return { ok: true, data: { state: 'idle', done: 0, total: 0, excludedSessions: 0, imported: 0, skipped: 0 } };
      if (action === 'claudeMem.runtime') return { ok: true, data: { state: 'healthy', enabled: true, searchAvailable: true,
        cliHooks: { claude: 'connected', codex: 'not-connected', opencode: 'not-connected' } } };
      if (action === 'claudeMem.observer.status') return { ok: true, data: { provider: 'chatmarks', consented: false, hasKey: false } };
      if (action === 'settings.get') return { ok: true, data: { claudeMemObserver: { provider: 'chatmarks', model: '' } } };
      return { ok: false, error: 'unexpected action' };
    }) };
    const ui = mountClaudeMemUi(api as never);
    await ui.refresh();
    const rows = Array.from(dom.window.document.querySelectorAll('label.setting-row'));
    const opencode = rows.find(row => row.textContent?.includes('OpenCode'))!;
    expect(opencode.textContent).toContain('Not connected');
    expect((opencode.querySelector('input') as HTMLInputElement).disabled).toBe(false);
    expect(dom.window.document.body.textContent).not.toContain('OpenCode support is unavailable in this build');
    const claude = rows.find(row => row.textContent?.includes('Claude Code'))!;
    expect(claude.textContent).toContain('Connected');
    dom.window.close();
  });

  it('enables and saves a changed model for the already consented observer', async () => {
    const dom = new JSDOM('<div id="brainDynamicMemory"></div>');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
    let storedModel = 'gemini-2.0-flash';
    const api = { brain: vi.fn(async (action: string, payload?: unknown) => {
      if (action === 'claudeMem.status') return { ok: true, data: { state: 'idle', done: 0, total: 0, excludedSessions: 0, imported: 0, skipped: 0 } };
      if (action === 'claudeMem.runtime') return { ok: true, data: { state: 'healthy', enabled: true, searchAvailable: true,
        cliHooks: { claude: 'not-connected', codex: 'not-connected', opencode: 'not-connected' } } };
      if (action === 'claudeMem.observer.status') return { ok: true, data: { provider: 'gemini', consented: true, hasKey: true } };
      if (action === 'settings.get') return { ok: true, data: { claudeMemObserver: { provider: 'gemini', model: storedModel } } };
      if (action === 'claudeMem.observer.configure') {
        const configuration = payload as { provider: string; model: string };
        storedModel = configuration.model;
        return { ok: true, data: { cancelled: false } };
      }
      return { ok: false, error: 'unexpected action' };
    }) };
    const ui = mountClaudeMemUi(api as never);
    await ui.refresh();
    const model = dom.window.document.querySelector('input[maxlength="160"]') as HTMLInputElement;
    const configure = Array.from(dom.window.document.querySelectorAll('button')).find(button => button.textContent === 'Provider consent recorded')!;
    expect(configure.disabled).toBe(true);

    model.value = 'gemini-2.5-flash';
    model.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(configure.disabled).toBe(false);
    configure.click();
    await vi.waitFor(() => expect(api.brain).toHaveBeenCalledWith('claudeMem.observer.configure', {
      provider: 'gemini', model: 'gemini-2.5-flash'
    }));
    await vi.waitFor(() => expect(configure.disabled).toBe(true));
    dom.window.close();
  });
});
