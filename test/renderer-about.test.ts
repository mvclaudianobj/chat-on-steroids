import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AppState } from '../src/shared/types.js';

let dom: JSDOM;
beforeEach(() => {
  vi.resetModules();
  dom = new JSDOM(readFileSync('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
  for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'MutationObserver'] as const)
    vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
});
afterEach(() => { vi.unstubAllGlobals(); dom.window.close(); });

const state = (patch: Partial<AppState> = {}): AppState => ({
  appInfo: { version: '2.1.51.8', commit: '39cf1c04', arch: 'x64' }, bundledTunnelVersion: '0.4.1',
  platform: { family: 'linux', name: 'Linux', desktopAutomation: true }, bridge: { extensionVersion: '2.1.51.8' }, ...patch
} as unknown as AppState);

it('shows the app version in the sidebar footer and the versions in Settings > About', async () => {
  const { paintAbout } = await import('../src/renderer/about-ui.js');
  const doc = dom.window.document;
  const text = paintAbout(state());
  expect(doc.getElementById('sidebarVersion')!.textContent).toBe('v2.1.51.8');
  expect(doc.getElementById('sidebarVersion')!.hidden).toBe(false);
  expect(doc.getElementById('sidebarVersion')!.closest('aside')).not.toBeNull();
  expect(doc.getElementById('aboutApp')!.textContent).toBe('2.1.51.8');
  expect(doc.getElementById('aboutExtension')!.textContent).toBe('2.1.51.8');
  expect(doc.getElementById('aboutTunnel')!.textContent).toBe('0.4.1');
  expect(doc.getElementById('aboutBuild')!.textContent).toBe('39cf1c04');
  expect(doc.getElementById('aboutBuildRow')!.hidden).toBe(false);
  expect(text).toContain('Platform: Linux x64');
});

it('omits the build row without a hash, and says when the extension is not connected', async () => {
  const { paintAbout } = await import('../src/renderer/about-ui.js');
  const doc = dom.window.document;
  const text = paintAbout(state({ appInfo: { version: '2.1.51.8', commit: null, arch: 'x64' }, bridge: { extensionVersion: null } as never }));
  expect(doc.getElementById('aboutBuildRow')!.hidden).toBe(true);
  expect(doc.getElementById('aboutExtension')!.textContent).toBe('Not connected');
  expect(text).not.toContain('Build:');
});

it('hides the footer version when the state has none, and translates the labels', async () => {
  const { paintAbout } = await import('../src/renderer/about-ui.js');
  const { setLanguage } = await import('../src/renderer/i18n.js');
  const doc = dom.window.document;
  paintAbout({ platform: { family: 'linux', name: 'Linux', desktopAutomation: true } } as unknown as AppState);
  expect(doc.getElementById('sidebarVersion')!.hidden).toBe(true);
  setLanguage('pt-BR');
  paintAbout(state({ bridge: { extensionVersion: null } as never }));
  expect(doc.getElementById('aboutExtension')!.textContent).not.toBe('Not connected');
  expect(doc.getElementById('sidebarVersion')!.title).toBe('Versão do Chat Marks');
});

it('copies the support text with the Copy button', async () => {
  const { paintAbout, initAboutCopy } = await import('../src/renderer/about-ui.js');
  const doc = dom.window.document;
  let text = paintAbout(state());
  const copy = vi.fn(async () => true); const done = vi.fn();
  initAboutCopy(copy, () => text, done);
  (doc.getElementById('aboutCopy') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(done).toHaveBeenCalled());
  expect(copy).toHaveBeenCalledWith(text);
});

it('styles the footer version with tokens both themes define, and has all 12 translations', () => {
  const css = readFileSync('src/renderer/styles.css', 'utf8');
  expect(/\.sidebar-version \{[^}]*var\(--faint\)/.test(css)).toBe(true);
  expect(css).toMatch(/:root\s*\{[^}]*--faint:/);
  expect(css).toMatch(/:root\[data-theme='dark'\]\s*\{[^}]*--faint:/);
  for (const lang of ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW']) {
    const table = JSON.parse(readFileSync(`src/renderer/locales/${lang}.json`, 'utf8')) as Record<string, string>;
    for (const key of ['About', 'App version', 'Extension version', 'Bundled tunnel client', 'Build', 'Support information', 'Chat Marks version', 'Unknown', 'Support information copied'])
      expect(table[key], `${lang}: ${key}`).toBeTruthy();
  }
});
