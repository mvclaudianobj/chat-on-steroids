import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, expect, it, vi } from 'vitest';
import { companySnapshotSchema, emptyCompany } from '../src/shared/company.js';

let dom: JSDOM | null = null;
afterEach(() => { dom?.window.close(); dom = null; vi.unstubAllGlobals(); vi.resetModules(); });

async function mount() {
  dom = new JSDOM(readFileSync('src/renderer/index.html', 'utf8'), { url: 'https://company.test/' });
  const w = dom.window;
  for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'HTMLButtonElement', 'HTMLDialogElement', 'MutationObserver', 'localStorage'] as const)
    vi.stubGlobal(name, name === 'window' ? w : name === 'localStorage' ? w.localStorage : w[name]);
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new w.Event('close')); };
  const snapshot = companySnapshotSchema.parse(emptyCompany());
  const company = vi.fn(async () => ({ ok: true as const, data: snapshot }));
  const api = { company, companyObserve: async () => ({ ok: false as const, error: 'none' }),
    onCompanyChanged: () => () => undefined, onSwarmChanged: () => () => undefined,
    onSessionChanged: () => () => undefined, archiveFinishedWorkers: vi.fn(),
    companyApprovalDecisionSummary: async () => ({ ok: true, data: { auto: 0, ceo: 0, held: 0, recent: [] } }),
    companyApprovalNoticeStatus: async () => ({ ok: true, data: { quietUntil: 0, distinctDuringCooldown: 0 } }),
    companyBlanketStatus: async () => ({ ok: true, data: { targets: [], grants: [], waitingWithGrant: 0, reasons: {} } }),
    companyLocalGrants: async () => ({ ok: false, error: 'none' }) };
  const { initCompanyUi } = await import('../src/renderer/company-ui.js');
  await initCompanyUi(api as never).refresh();
  return { w, company };
}

it('keeps five accessible settings panels and routes existing actions to their original owners', async () => {
  const { w, company } = await mount();
  w.document.getElementById('companySettings')!.click();
  const dialog = w.document.getElementById('companyDialog') as HTMLDialogElement;
  const tabs = [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const panels = [...dialog.querySelectorAll<HTMLElement>('[role="tabpanel"]')];
  expect(tabs).toHaveLength(5);
  expect(panels).toHaveLength(5);
  expect(tabs.map(tab => tab.textContent)).toEqual(['Team', 'Links', 'Approvals', 'Operation', 'Audit']);
  expect(dialog.querySelector('[role="tablist"]')?.getAttribute('aria-label')).toBe('Company settings');
  for (let index = 0; index < tabs.length; index++) {
    expect(tabs[index]!.getAttribute('aria-controls')).toBe(panels[index]!.id);
    expect(panels[index]!.getAttribute('aria-labelledby')).toBe(tabs[index]!.id);
    expect(panels[index]!.hidden).toBe(index !== 0);
  }
  expect(panels[0]!.querySelector('#companyRoleSettings')).not.toBeNull();
  const aliasSection = panels[0]!.querySelector('#companyDisplayAliases')!;
  expect([...aliasSection.querySelectorAll('h3,h4')].map(heading => heading.textContent)).toEqual([
    'Employee aliases', 'Role aliases'
  ]);
  tabs[1]!.click();
  expect(panels[1]!.querySelector('#companyChatBindings')).not.toBeNull();
  expect(panels[1]!.hidden).toBe(false);
  expect(panels[0]!.hidden).toBe(true);
  tabs[2]!.click();
  expect([...dialog.querySelectorAll<HTMLButtonElement>('#companyDialogActions button')].find(button => button.textContent === 'Save settings')?.hidden).toBe(true);
  expect(panels[2]!.querySelector('#companyCooHost')).not.toBeNull();
  expect(panels[2]!.querySelector('#companyLocalGrants')).not.toBeNull();
  tabs[4]!.click();
  expect(panels[4]!.textContent).toContain('Delegation audit');
  tabs[0]!.click();
  expect([...dialog.querySelectorAll<HTMLButtonElement>('#companyDialogActions button')].find(button => button.textContent === 'Save settings')?.hidden).toBe(false);
  [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Save settings')!.click();
  await vi.waitFor(() => expect(company).toHaveBeenCalledWith({ action: 'configure', payload: { name: snapshotName(), seatCount: 5 } }));
  await vi.waitFor(() => expect(dialog.open).toBe(false));
  expect(w.document.activeElement?.id).toBe('companySettings');
});

function snapshotName() { return companySnapshotSchema.parse(emptyCompany()).company.name; }

it('supports arrow/Home/End, remembers the chosen panel and does not install tabs on other dialogs', async () => {
  const { w } = await mount();
  const opener = w.document.getElementById('companySettings')!;
  opener.click();
  const dialog = w.document.getElementById('companyDialog') as HTMLDialogElement;
  const tabs = [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const press = (target: HTMLButtonElement, key: string) => target.dispatchEvent(new w.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  press(tabs[0]!, 'ArrowRight');
  expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
  expect(w.document.activeElement).toBe(tabs[1]);
  press(tabs[1]!, 'End');
  expect(tabs[4]!.getAttribute('aria-selected')).toBe('true');
  press(tabs[4]!, 'Home');
  expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
  press(tabs[0]!, 'ArrowLeft');
  expect(w.localStorage.getItem('company:settings-tab')).toBe('Audit');
  const escape = new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  expect(dialog.dispatchEvent(escape)).toBe(true);
  dialog.close(); // Simulate the browser's native cancel close in jsdom.
  expect(w.document.activeElement).toBe(opener);
  opener.click();
  expect(dialog.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe('Audit');
  w.document.getElementById('companyClose')!.click();
  w.document.getElementById('companyNewRequest')!.click();
  expect(dialog.querySelector('[role="tablist"]')).toBeNull();
  expect(dialog.classList.contains('company-dialog-settings')).toBe(false);
});


it('uses the shared accessible modal frame and keeps settings actions outside its scrolling body', async () => {
  const { w } = await mount();
  w.document.getElementById('companySettings')!.click();
  const dialog = w.document.getElementById('companyDialog') as HTMLDialogElement;
  expect(dialog.classList.contains('app-dialog')).toBe(true);
  expect(dialog.getAttribute('aria-labelledby')).toBe('companyDialogTitle');
  expect(dialog.querySelector('header.app-dialog-head #companyDialogTitle')).not.toBeNull();
  expect(dialog.querySelector('#companyClose.app-dialog-close')?.getAttribute('aria-label')).toBe('Close');
  expect(dialog.querySelector('div.app-dialog-body #companyRoleSettings')).not.toBeNull();
  expect(dialog.querySelector('footer.app-dialog-actions #companyDialogActions')).toBeNull(); // footer itself carries id
  expect(dialog.querySelector('footer#companyDialogActions.app-dialog-actions')).not.toBeNull();
  expect(dialog.querySelector('.app-dialog-body #companyDialogActions')).toBeNull();
  w.document.getElementById('companyClose')!.click();
  expect(dialog.open).toBe(false);
  expect(w.document.activeElement?.id).toBe('companySettings');
});
