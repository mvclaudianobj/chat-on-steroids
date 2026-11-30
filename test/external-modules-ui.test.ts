import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { createExternalModulesUi } from '../src/renderer/external-modules-ui.js';

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const doms: JSDOM[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(globalThis, { window: originalWindow, document: originalDocument });
  for (const dom of doms.splice(0)) dom.window.close();
});

function mount(api: any) {
  const dom = new JSDOM('<main id="modules"></main>', { url: 'http://localhost' });
  doms.push(dom);
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  const parent = dom.window.document.getElementById('modules')!;
  const ui = createExternalModulesUi(api, parent);
  const badges = () => [...parent.querySelectorAll<HTMLElement>('.modules-status')];
  return { dom, ui, badges, parent };
}

describe('external modules state boundary', () => {
  it('treats a successful but malformed status reply as unavailable rather than throwing', async () => {
    const { ui, badges } = mount({ modulesStatus: vi.fn(async () => ({ ok: true, data: null })) });
    await expect(ui.refresh()).resolves.toBeUndefined();
    expect(badges().map(badge => badge.dataset.state)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(badges().every(badge => badge.textContent === 'Status unavailable')).toBe(true);
  });

  it('keeps unavailable status on a rejected refresh, without an unhandled promise rejection', async () => {
    const { ui, badges } = mount({ modulesStatus: vi.fn(async () => { throw new Error('IPC unavailable'); }) });
    await expect(ui.refresh()).resolves.toBeUndefined();
    expect(badges().map(badge => badge.dataset.state)).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('does not replace valid status with malformed results of an action', async () => {
    const ready = { id: 'twindesk', installed: true, supported: true, detail: 'Available' };
    const { ui, parent, badges } = mount({
      modulesStatus: vi.fn(async () => ({ ok: true, data: [ready] })),
      moduleAction: vi.fn(async () => ({ ok: true, data: null }))
    });
    await ui.refresh();
    parent.querySelector<HTMLButtonElement>('[data-module="twindesk"] [data-action="install"]')!.click();
    await vi.waitFor(() => expect(parent.querySelector<HTMLElement>('[data-module="twindesk"] [role="alert"]')?.hidden).toBe(false));
    expect(badges()[1]?.dataset.state).toBe('stopped');
    expect(parent.querySelector<HTMLElement>('[data-module="twindesk"] [role="alert"]')?.textContent).toMatch(/unavailable/i);
  });
});

describe('VoiceStudio in-app confirmations', () => {
  function setup() {
    const state = { id: 'voice-studio', installed: true, supported: true, consoleAvailable: true, running: false };
    const api = {
      modulesStatus: vi.fn(async () => ({ ok: true, data: [state] })),
      moduleAction: vi.fn(async () => ({ ok: true, data: [state] }))
    };
    const mounted = mount(api);
    const proto = mounted.dom.window.HTMLDialogElement.prototype;
    proto.showModal = function () { this.open = true; this.setAttribute('open', ''); };
    proto.close = function () { this.open = false; this.removeAttribute('open'); this.dispatchEvent(new mounted.dom.window.Event('close')); };
    const nativeConfirm = vi.spyOn(mounted.dom.window, 'confirm').mockImplementation(() => { throw new Error('native confirm used'); });
    const button = (action: string) => mounted.parent.querySelector<HTMLButtonElement>(`[data-module="voice-studio"] [data-action="${action}"]`)!;
    const modal = () => mounted.dom.window.document.querySelector<HTMLDialogElement>('dialog.app-dialog');
    return { ...mounted, api, button, modal, nativeConfirm };
  }

  it.each(['install', 'update', 'uninstall'])('cancels %s without calling IPC or native confirmation', async action => {
    const ctx = setup();
    await ctx.ui.refresh();
    ctx.button(action).click();
    await vi.waitFor(() => expect(ctx.modal()).not.toBeNull());
    const dialog = ctx.modal()!;
    const buttons = dialog.querySelectorAll<HTMLButtonElement>('.app-dialog-actions button');
    expect(buttons).toHaveLength(2);
    expect(buttons[1]!.classList.contains('pet-delete-confirm')).toBe(action === 'uninstall');
    expect(dialog.querySelector('p')?.textContent).toMatch(action === 'uninstall' ? /voice profiles will be preserved/i : /AGPL-3.0/i);
    expect(ctx.dom.window.document.activeElement).toBe(buttons[0]);
    buttons[0]!.click();
    await vi.waitFor(() => expect(ctx.modal()).toBeNull());
    expect(ctx.api.moduleAction).not.toHaveBeenCalled();
    expect(ctx.nativeConfirm).not.toHaveBeenCalled();
  });

  it.each(['install', 'update', 'uninstall'])('runs %s exactly once on confirmation', async action => {
    const ctx = setup();
    await ctx.ui.refresh();
    ctx.button(action).click();
    await vi.waitFor(() => expect(ctx.modal()).not.toBeNull());
    ctx.modal()!.querySelectorAll<HTMLButtonElement>('.app-dialog-actions button')[1]!.click();
    await vi.waitFor(() => expect(ctx.api.moduleAction).toHaveBeenCalledWith('voice-studio', action));
    expect(ctx.api.moduleAction).toHaveBeenCalledTimes(1);
    expect(ctx.nativeConfirm).not.toHaveBeenCalled();
  });

  it('Escape closes the modal and prevents uninstall', async () => {
    const ctx = setup();
    await ctx.ui.refresh();
    ctx.button('uninstall').click();
    await vi.waitFor(() => expect(ctx.modal()).not.toBeNull());
    ctx.modal()!.close(); // jsdom simulation of the browser Escape cancel close
    await vi.waitFor(() => expect(ctx.modal()).toBeNull());
    expect(ctx.api.moduleAction).not.toHaveBeenCalled();
  });

  it('has all VoiceStudio confirmation translations in twelve locales', async () => {
    const fs = await import('node:fs');
    for (const lang of ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW']) {
      const catalog = JSON.parse(fs.readFileSync(new URL(`../src/renderer/locales/${lang}.json`, import.meta.url), 'utf8'));
      for (const key of ['Confirm VoiceStudio installation', 'Confirm VoiceStudio update', 'Confirm VoiceStudio removal', 'VoiceStudio is licensed under AGPL-3.0. Installing or updating may download large dependencies.', 'Uninstall VoiceStudio? Saved voice profiles will be preserved.']) {
        expect(catalog[key], `${lang}: ${key}`).toBeTruthy();
      }
    }
  });
});
