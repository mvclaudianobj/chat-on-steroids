import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SESSION_IMPORT_ACTIONS } from '../src/shared/session-import.js';
import { listImportCandidates } from '../src/main/session-import/candidates.js';
import { clearSelectedImportFolders } from '../src/main/session-import/selected-sources.js';
import { initSessionImportUi } from '../src/renderer/session-import-ui.js';
import type { AppApi } from '../src/preload/index.js';

vi.mock('../src/renderer/i18n.js', () => ({ t: (text: string) => text }));

let dom: JSDOM | null = null;
let home = '';
afterEach(() => {
  dom?.window.close(); dom = null;
  clearSelectedImportFolders();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (home) rmSync(home, { recursive: true, force: true });
  home = '';
});

function screen(handler: (action: string, fields: Record<string, unknown>) => Promise<unknown>): Document {
  dom = new JSDOM('<button id="chatSessionImport">Import session</button>', { url: 'https://local.test/' });
  const win = dom.window;
  vi.stubGlobal('window', win); vi.stubGlobal('document', win.document);
  Object.defineProperty(win.HTMLDialogElement.prototype, 'showModal', {
    configurable: true, value() { this.setAttribute('open', ''); }
  });
  Object.defineProperty(win.HTMLDialogElement.prototype, 'close', {
    configurable: true, value() { this.removeAttribute('open'); this.dispatchEvent(new win.Event('close')); }
  });
  initSessionImportUi({ sessionImport: handler } as unknown as AppApi, () => null);
  win.document.getElementById('chatSessionImport')!.click();
  return win.document;
}
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0));
}
const reply = (data: unknown) => ({ ok: true, data });

describe('session import candidate discovery through the renderer contract', () => {
  it('keeps the two candidate actions in the preload and main contracts', () => {
    const preload = readFileSync(new URL('../src/preload/index.ts', import.meta.url), 'utf8');
    expect(preload).toContain("import { SESSION_IMPORT_ACTIONS } from '../shared/session-import-actions.js'");
    expect(preload).toContain('SESSION_IMPORT_ACTIONS as readonly string[]');
    expect(SESSION_IMPORT_ACTIONS).toContain('candidates');
    expect(SESSION_IMPORT_ACTIONS).toContain('authorizeCandidate');
  });

  it('shows real known directories from a simulated home without source authorization', async () => {
    home = mkdtempSync(path.join(tmpdir(), 'marks-import-home-'));
    for (const folder of ['.codex/sessions', '.claude/projects', '.local/share/markscode', '.local/share/opencode', '.openclaw'])
      mkdirSync(path.join(home, folder), { recursive: true });
    vi.stubEnv('HOME', home); vi.stubEnv('XDG_DATA_HOME', path.join(home, '.local/share'));
    const invoked: string[] = [];
    const doc = screen(async (action) => {
      invoked.push(action);
      if (action === 'candidates') return reply(listImportCandidates());
      if (action === 'databases' || action === 'targets') return reply([]);
      return { ok: false, error: 'unexpected action' };
    });
    await settle();
    const candidatePanel = doc.querySelectorAll<HTMLElement>('.session-import-list')[0]!;
    for (const folder of ['.codex/sessions', '.claude/projects', '.local/share/markscode', '.local/share/opencode', '.openclaw'])
      expect(candidatePanel.textContent).toContain(path.join(home, folder));
    expect(candidatePanel.textContent).toContain('Not authorized');
    expect(candidatePanel.querySelectorAll('button')).toHaveLength(5);
    expect(doc.body.textContent).toContain('No authorized sources');
    expect(invoked).toEqual(expect.arrayContaining(['candidates', 'databases', 'targets']));
  });

  it('shows a helpful empty state and a working folder chooser', async () => {
    home = mkdtempSync(path.join(tmpdir(), 'marks-import-empty-'));
    vi.stubEnv('HOME', home); vi.stubEnv('XDG_DATA_HOME', path.join(home, 'absent'));
    const called: string[] = [];
    const doc = screen(async action => {
      called.push(action);
      if (action === 'candidates') return reply(listImportCandidates());
      if (action === 'databases' || action === 'targets') return reply([]);
      if (action === 'selectFolder') return reply(null);
      return { ok: false, error: 'unexpected' };
    });
    await settle();
    expect(doc.body.textContent).toContain('No known source locations found — add a folder');
    expect(doc.body.textContent).toContain('No authorized sources — authorize a location below');
    const browse = [...doc.querySelectorAll('button')].find(button => button.textContent === 'Add folder…')!;
    browse.click(); await settle();
    expect(called).toContain('selectFolder');
  });

  it('shows a large known database size before consent and a session count after consent', async () => {
    home = mkdtempSync(path.join(tmpdir(), 'marks-import-large-ui-'));
    const root = path.join(home, '.local', 'share', 'markscode');
    mkdirSync(root, { recursive: true });
    const file = path.join(root, 'markscode.db');
    writeFileSync(file, 'fixture');
    vi.stubEnv('HOME', home); vi.stubEnv('XDG_DATA_HOME', path.join(home, '.local', 'share'));
    const candidates = listImportCandidates().map(row => ({ ...row, databaseSize: 11_730_907_136,
      authorized: row.path === root }));
    const doc = screen(async action => {
      if (action === 'candidates') return reply(candidates);
      if (action === 'databases') return reply([{ id: 'a'.repeat(24), path: file, name: 'markscode.db',
        folder: 'markscode', size: 11_730_907_136, count: 5777 }]);
      return reply([]);
    });
    await settle();
    expect(doc.body.textContent).toContain('markscode.db');
    expect(doc.body.textContent).toMatch(/10[.,]9 GiB/);
    expect(doc.body.textContent).toContain('5777 sessions');
  });

  it('displays rejected sources with a reason instead of omitting them from the panel', async () => {
    home = mkdtempSync(path.join(tmpdir(), 'marks-import-rejected-ui-'));
    mkdirSync(path.join(home, '.local', 'share', 'markscode'), { recursive: true });
    vi.stubEnv('HOME', home); vi.stubEnv('XDG_DATA_HOME', path.join(home, '.local', 'share'));
    const doc = screen(async action => {
      if (action === 'candidates') return reply(listImportCandidates());
      if (action === 'databases') return reply([{ id: 'b'.repeat(24), name: 'unknown.db',
        folder: 'custom', path: '/tmp/custom/unknown.db', size: 129 * 1073741824,
        count: 0, error: 'Database too large (128 GiB limit)' }]);
      return reply([]);
    });
    await settle();
    expect(doc.body.textContent).toContain('Source rejected');
    expect(doc.body.textContent).toContain('Database too large (128 GiB limit)');
    expect(doc.querySelector('select')?.options.length).toBe(0);
  });

  it('shows the failure reason while preserving any successfully discovered candidates', async () => {
    home = mkdtempSync(path.join(tmpdir(), 'marks-import-failure-'));
    mkdirSync(path.join(home, '.codex', 'sessions'), { recursive: true });
    vi.stubEnv('HOME', home); vi.stubEnv('XDG_DATA_HOME', path.join(home, 'absent'));
    const doc = screen(async action => {
      if (action === 'candidates') return reply(listImportCandidates());
      if (action === 'databases') return { ok: false, error: 'Database discovery blocked by policy' };
      return reply([]);
    });
    await settle();
    expect(doc.body.textContent).toContain(path.join(home, '.codex', 'sessions'));
    expect(doc.body.textContent).toContain('Database discovery blocked by policy');
  });

  it('sends only a candidate id when the authorization button is pressed', async () => {
    home = mkdtempSync(path.join(tmpdir(), 'marks-import-approval-'));
    mkdirSync(path.join(home, '.codex', 'sessions'), { recursive: true });
    vi.stubEnv('HOME', home); vi.stubEnv('XDG_DATA_HOME', path.join(home, 'absent'));
    const requests: Array<{ action: string; fields: Record<string, unknown> }> = [];
    const doc = screen(async (action, fields) => {
      requests.push({ action, fields });
      if (action === 'candidates') return reply(listImportCandidates());
      if (action === 'authorizeCandidate') return reply(null); // Native dialog cancelled.
      return reply([]);
    });
    await settle();
    const candidate = listImportCandidates()[0]!;
    const button = [...doc.querySelectorAll('button')].find(item => item.textContent === 'Authorize this source')!;
    button.click(); await settle();
    expect(requests).toContainEqual({ action: 'authorizeCandidate', fields: { candidateId: candidate.id } });
    expect(requests.find(item => item.action === 'authorizeCandidate')?.fields).not.toHaveProperty('path');
  });

  it('shows a candidate error instead of an empty panel', async () => {
    const doc = screen(async action => {
      if (action === 'candidates') return { ok: false, error: 'Unknown session import action' };
      return reply([]);
    });
    await settle();
    expect(doc.body.textContent).toContain('Unknown session import action');
    expect(doc.body.textContent).toContain('No authorized sources — authorize a location below');
  });
});
