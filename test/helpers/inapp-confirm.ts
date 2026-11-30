import { expect, vi } from 'vitest';
import type { JSDOM } from 'jsdom';

/** jsdom has no native modal state. Preserve close/cancel/focus semantics for tests. */
export function installInAppDialog(dom: JSDOM): void {
  const proto = dom.window.HTMLDialogElement.prototype;
  proto.showModal = function () { this.open = true; this.setAttribute('open', ''); };
  proto.close = function () {
    this.open = false;
    this.removeAttribute('open');
    this.dispatchEvent(new dom.window.Event('close'));
  };
}

export async function chooseInAppConfirm(dom: JSDOM, accepted: boolean): Promise<string> {
  const dialog = await vi.waitFor(() => {
    const found = [...dom.window.document.querySelectorAll<HTMLDialogElement>('dialog.app-dialog')]
      .find(node => node.querySelectorAll('.app-dialog-actions button').length === 2);
    expect(found).not.toBeNull();
    return found!;
  });
  const message = dialog.querySelector('p')?.textContent ?? '';
  const buttons = dialog.querySelectorAll<HTMLButtonElement>('.app-dialog-actions button');
  expect(buttons).toHaveLength(2);
  buttons[accepted ? 1 : 0]!.click();
  await vi.waitFor(() => expect(dialog.isConnected).toBe(false));
  return message;
}

/** Test-only confirmation adapter: jsdom has no modal focus/top layer. */
export function autoAnswerInAppDialog(dom: JSDOM): void {
  installInAppDialog(dom);
  const base = dom.window.HTMLDialogElement.prototype.showModal;
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    base.call(this);
    const accepted = dom.window.confirm(this.querySelector('p')?.textContent ?? '');
    const buttons = this.querySelectorAll<HTMLButtonElement>('.app-dialog-actions button').length
      ? this.querySelectorAll<HTMLButtonElement>('.app-dialog-actions button')
      : this.querySelectorAll<HTMLButtonElement>('button');
    queueMicrotask(() => buttons[accepted ? 1 : 0]?.click());
  };
}
