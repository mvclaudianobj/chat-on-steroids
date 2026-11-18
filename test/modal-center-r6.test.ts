import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { initMarksVaultUi } from '../src/renderer/marks-vault.js';
import { initRemoteHostsUi } from '../src/renderer/remote-hosts.js';

const doms: JSDOM[] = [];
afterEach(() => { vi.unstubAllGlobals(); for (const dom of doms.splice(0)) dom.window.close(); });
function fixture(html: string) {
  const dom = new JSDOM(`<main>${html}</main>`, { url: 'http://localhost' });
  doms.push(dom); vi.stubGlobal('document', dom.window.document); vi.stubGlobal('window', dom.window);
  const proto = dom.window.HTMLDialogElement.prototype;
  proto.showModal = function () { this.open = true; this.setAttribute('open', ''); };
  proto.show = function () { this.open = true; this.setAttribute('open', ''); };
  proto.close = function () { this.open = false; this.removeAttribute('open'); this.dispatchEvent(new dom.window.Event('close')); };
  return dom;
}
const wait = (fn: () => boolean) => vi.waitFor(() => expect(fn()).toBe(true));

describe('REVIEW-MODAL R6', () => {
  it.each(['once', 'deny'])('makes Cofre %s actionable inside the top-layer modal', async choice => {
    const ids = ['vaultMaster','vaultGpgPassword','vaultNewPassword','vaultName','vaultValue','vaultStatus','vaultEntries','vaultPending',
      'vaultOrigin','vaultHeader','vaultGpgPassword','vaultNewPassword','vaultCreate','vaultRecover','vaultSave','vaultRemove','vaultImport',
      'vaultImportGpg','vaultExport','vaultChangePassword','vaultReveal','vaultPendingRefresh'];
    const dom = fixture(`<div id="marksVault">${[...new Set(ids)].map(id => `<input id="${id}" />`).join('')}</div>`);
    const pending = [{ id:'fake-request', chat:'fake-chat', name:'synthetic', operation:'read' }];
    const calls: Array<[string, unknown]> = [];
    const api = {
      vault: vi.fn(async (action: string, payload?: unknown) => {
        calls.push([action,payload]);
        if (action==='pending') return {ok:true,data:pending};
        if (action==='decide') { pending.splice(0); return {ok:true}; }
        if (action==='status') return {ok:true,data:{created:true,ready:true,count:0}};
        if (action==='list') return {ok:true,data:[]};
        return {ok:true};
      }),
      onVaultPendingChanged: vi.fn()
    };
    initMarksVaultUi(api as never);
    const modal = () => dom.window.document.querySelector<HTMLDialogElement>('#marksVaultApprovalBanner')!;
    await wait(() => modal().open && modal().querySelectorAll('button').length === 3);
    expect(dom.window.document.querySelector('#vaultPending button')).toBeNull();
    const buttons = [...modal().querySelectorAll('button')];
    expect(buttons.map(b => b.textContent)).toEqual(['Deny','Allow once','Allow for this chat until app exits']);
    buttons[choice === 'deny' ? 0 : 1]!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles:true }));
    await wait(() => calls.some(([action,payload]) => action==='decide' && (payload as { choice:string }).choice===choice));
    await wait(() => !modal().open);
    expect(pending).toHaveLength(0);
  });
  it('keeps remote approval closed on passive refresh and reopens only on explicit review', async () => {
    const ids = ['remoteMessage','remoteRows','remotePreviewRows','remotePending','remoteTerminalMount','remoteName','remoteType',
      'remoteAddress','remotePort','remoteUser','remotePassword','remoteSave','remoteNew','remoteFormTitle','remoteTrashRows','remoteUnlock','remotePreview','remoteImport','remoteTerminalClose'];
    const dom = fixture(`<div id="remoteHosts">${ids.map(id => id === 'remotePending'
      ? '<div id="remotePending"></div>' : `<input id="${id}" />`).join('')}</div>`);
    let changed: (() => void) | undefined;
    const calls: Array<[string, unknown]> = [];
    const api = {
      remoteHosts: vi.fn(async (action: string, payload?: unknown) => {
        calls.push([action,payload]);
        return {ok:true,data:action==='pending'?[{id:'req',chat:'fake',host:'localhost',command:'echo test'}]:[]};
      }),
      onRemoteCredentialNeeded: vi.fn(() => () => {}), onRemoteMasterKeyNeeded: vi.fn(() => () => {}),
      onRemoteApprovalsChanged: vi.fn(cb => {changed=cb;return () => {};})
    };
    initRemoteHostsUi(api as never);
    const modal = () => dom.window.document.querySelector<HTMLDialogElement>('#remoteApprovalBanner')!;
    const review = () => dom.window.document.querySelector<HTMLButtonElement>('#remotePending button');
    await wait(() => Boolean(review()));
    expect(modal().open).toBe(false);
    review()!.click();
    await wait(() => modal().open && modal().querySelectorAll('button').length===3);
    modal().close();
    expect(modal().open).toBe(false);
    changed!();
    await wait(() => calls.filter(([action])=>action==='pending').length>=2);
    expect(modal().open).toBe(false);
    review()!.click();
    await wait(() => modal().open);
    expect(modal().querySelectorAll('button')).toHaveLength(3);
    expect(modal().querySelectorAll('.pane')).toHaveLength(1);
    expect(calls.filter(([action])=>action==='pending').length).toBeGreaterThanOrEqual(2);
  });
});
