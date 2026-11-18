/** Consistent in-document presentation for requests that need a user decision. */
export function createDecisionModal(id: string, label: string): HTMLDialogElement {
  const dialog = document.createElement('dialog');
  dialog.id = id;
  dialog.className = 'plugin-dialog decision-modal';
  dialog.setAttribute('aria-label', label);
  document.body.append(dialog);
  return dialog;
}

/** Cancel/Escape dismisses the surface, not the pending authorization itself. */
export function presentDecisionModal(dialog: HTMLDialogElement, pending: boolean, options: { blocking?: boolean } = {}): void {
  if (!pending) {
    if (dialog.open) dialog.close();
    return;
  }
  const blocking = options.blocking !== false;
  dialog.classList.toggle('is-passive', !blocking);
  if (!dialog.open) {
    if (blocking) dialog.showModal();
    else dialog.show();
    if (blocking) dialog.querySelector<HTMLButtonElement>('button')?.focus();
  }
}
