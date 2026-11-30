import { afterEach, beforeEach, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { initSettingsNavGroups } from '../src/renderer/settings-nav-groups.js';

let dom: JSDOM;
const originals = { window: globalThis.window, document: globalThis.document,
  HTMLElement: globalThis.HTMLElement, localStorage: globalThis.localStorage };
const group = (id: string, child: string) => `<div class="tabs-group" data-settings-group="${id}" data-group-label="${id}">
  <button type="button" class="tabs-group-toggle" aria-expanded="true"><span class="tabs-group-label">${id}</span></button>
  <div class="tabs-group-items">${child}</div></div>`;
beforeEach(() => {
  dom = new JSDOM(`<nav id="tabs">${group('overview', '<button data-tab="home">Home</button>')}${group('modules', '<button data-tab="modules">Modules</button><button data-module-page="module-cli-proxy">CLI</button>')}${group('agents', '<button data-tab="agents-goal">Goal</button>')}${group('insight', '<button data-tab="activity">Activity</button>')}</nav>`, { url: 'http://localhost' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document,
    HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage });
});
afterEach(() => { Object.assign(globalThis, originals); dom.window.close(); });

it('persists collapsed state and restores the same state across navigation instances', () => {
  const nav = document.getElementById('tabs')!;
  initSettingsNavGroups(nav);
  const button = nav.querySelector<HTMLButtonElement>('[data-settings-group="modules"] .tabs-group-toggle')!;
  button.click();
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(nav.querySelector<HTMLElement>('[data-settings-group="modules"] .tabs-group-items')!.hidden).toBe(true);
  expect(nav.querySelector<HTMLElement>('[data-settings-group="overview"] .tabs-group-items')!.hidden).toBe(false);
  const other = nav.cloneNode(true) as HTMLElement;
  initSettingsNavGroups(other);
  expect(other.querySelector('[data-settings-group="modules"] .tabs-group-toggle')!.getAttribute('aria-expanded')).toBe('false');
});
it('opens an active page group automatically without overwriting the remembered choice', () => {
  const nav = document.getElementById('tabs')!;
  const reveal = initSettingsNavGroups(nav);
  const button = nav.querySelector<HTMLButtonElement>('[data-settings-group="modules"] .tabs-group-toggle')!;
  button.click();
  reveal('module-cli-proxy');
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(JSON.parse(localStorage.getItem('chatmarks.settings.nav-groups.v1')!).modules).toBe(false);
  reveal('agents-goal');
  expect(nav.querySelector('[data-settings-group="agents"] .tabs-group-toggle')!.getAttribute('aria-expanded')).toBe('true');
});
it('supports arrow keys and Home/End without focusing hidden items', () => {
  const nav = document.getElementById('tabs')!;
  initSettingsNavGroups(nav);
  const first = nav.querySelector<HTMLButtonElement>('.tabs-group-toggle')!;
  first.focus();
  first.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
  expect(first.getAttribute('aria-expanded')).toBe('false');
  first.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(nav.querySelector('[data-settings-group="modules"] .tabs-group-toggle'));
  (document.activeElement as HTMLElement).dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
  expect(document.activeElement).toBe(nav.querySelector('[data-tab="activity"]'));
});
it('tolerates corrupt local storage without failing navigation', () => {
  localStorage.setItem('chatmarks.settings.nav-groups.v1', '{invalid');
  expect(() => initSettingsNavGroups(document.getElementById('tabs')!)).not.toThrow();
});

it('keeps Overview and Insight distinguishable in all 12 translated locales', async () => {
  const { readFile } = await import('node:fs/promises');
  const path = await import('node:path');
  const locales = ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'];
  for (const locale of locales) {
    const file = path.join(process.cwd(), 'src/renderer/locales', `${locale}.json`);
    const catalog = JSON.parse(await readFile(file, 'utf8')) as Record<string, string>;
    const overview = (catalog.Overview ?? '').trim();
    const insight = (catalog.Insight ?? '').trim();
    expect(overview, `${locale} Overview label`).toBeTruthy();
    expect(insight, `${locale} Insight label`).toBeTruthy();
    expect(overview.toLocaleLowerCase(locale), `${locale}: Overview and Insight must not collide`)
      .not.toBe(insight.toLocaleLowerCase(locale));
  }
});
