import { afterEach, beforeEach, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { askConfirm, askFields } from '../src/renderer/ask-dialog.js';
import { installInAppDialog, chooseInAppConfirm } from './helpers/inapp-confirm.js';

const previous = {
  window: globalThis.window,
  document: globalThis.document,
  HTMLInputElement: globalThis.HTMLInputElement,
  HTMLSelectElement: globalThis.HTMLSelectElement,
  Option: globalThis.Option
};
let dom: JSDOM;
beforeEach(() => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
  installInAppDialog(dom);
  Object.assign(globalThis, { window: dom.window, document: dom.window.document,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement, Option: dom.window.Option });
});
afterEach(() => { Object.assign(globalThis, previous); dom.window.close(); });

it('uses the in-app modal, focuses Cancel safely, and returns true only after OK', async () => {
  const result = askConfirm('Confirm', 'First line\nSecond line');
  const dialog = dom.window.document.querySelector<HTMLDialogElement>('dialog.app-dialog')!;
  expect(dialog.open).toBe(true);
  expect(dialog.getAttribute('aria-labelledby')).toBe(dialog.querySelector('.app-dialog-head h2')?.id);
  expect(dialog.querySelector('.app-dialog-close')?.getAttribute('aria-label')).toBe('Close');
  expect(dialog.querySelector('p')?.textContent).toBe('First line\nSecond line');
  expect(dialog.querySelector('p')?.style.whiteSpace).toBe('pre-wrap');
  expect(dom.window.document.activeElement).toBe(dialog.querySelector('.app-dialog-actions button'));
  expect([...dialog.querySelectorAll('.app-dialog-actions button')].map(button => button.textContent)).toEqual(['Cancel', 'OK']);
  expect(await chooseInAppConfirm(dom, true)).toContain('Second line');
  expect(await result).toBe(true);
});

it('Cancel and Esc both decline without leaving a modal behind', async () => {
  const cancelled = askConfirm('Confirm', 'Cancel operation');
  await chooseInAppConfirm(dom, false);
  expect(await cancelled).toBe(false);
  const escaped = askConfirm('Confirm', 'Escape operation');
  const dialog = dom.window.document.querySelector<HTMLDialogElement>('dialog')!;
  const event = new dom.window.Event('cancel', { cancelable: true });
  dialog.dispatchEvent(event);
  dialog.close();
  expect(await escaped).toBe(false);
  expect(dom.window.document.querySelector('dialog')).toBeNull();
});

it('the shared header close button dismisses a confirmation as a cancellation', async () => {
  const result = askConfirm('Confirm', 'Close operation');
  dom.window.document.querySelector<HTMLButtonElement>('.app-dialog-close')!.click();
  expect(await result).toBe(false);
  expect(dom.window.document.querySelector('dialog.app-dialog')).toBeNull();
});

it('opens a password form immediately after confirming; typing and an empty optional password both work', async () => {
  const confirmed = askConfirm('Create master key', 'Prepare or synchronize the master key?');
  await chooseInAppConfirm(dom, true);
  expect(await confirmed).toBe(true);
  const filled = askFields('Create master key', [{ label: 'Optional master key passphrase', type: 'password', optional: true }]);
  const dialog = dom.window.document.querySelector<HTMLDialogElement>('dialog')!;
  const input = dialog.querySelector<HTMLInputElement>('input')!;
  expect(input.type).toBe('password');
  expect(dom.window.document.activeElement).toBe(input);
  const eye = dialog.querySelector<HTMLButtonElement>('.plugin-password-eye')!;
  expect(eye.type).toBe('button');
  expect(eye.getAttribute('aria-label')).toBe('Show password');
  expect(eye.getAttribute('aria-pressed')).toBe('false');
  input.value = 'synthetic-passphrase';
  eye.click();
  expect(input.type).toBe('text');
  expect(input.value).toBe('synthetic-passphrase');
  expect(eye.getAttribute('aria-label')).toBe('Hide password');
  expect(eye.getAttribute('aria-pressed')).toBe('true');
  eye.click();
  expect(input.type).toBe('password');
  expect(eye.getAttribute('aria-pressed')).toBe('false');
  dialog.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  expect(await filled).toEqual(['synthetic-passphrase']);
  const empty = askFields('Create master key', [{ label: 'Optional master key passphrase', type: 'password', optional: true }]);
  dom.window.document.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  expect(await empty).toEqual(['']);
});

it('conceals an exposed password on close and Cancel never returns the secret', async () => {
  const result = askFields('SSH password', [{ label: 'Server password', type: 'password' }]);
  const dialog = dom.window.document.querySelector<HTMLDialogElement>('dialog')!;
  const input = dialog.querySelector<HTMLInputElement>('input')!;
  input.value = 'synthetic-secret';
  dialog.querySelector<HTMLButtonElement>('.plugin-password-eye')!.click();
  expect(input.type).toBe('text');
  dialog.querySelector<HTMLButtonElement>('.app-dialog-actions button.btn')!.click();
  expect(input.type).toBe('password');
  expect(await result).toBeNull();
});
