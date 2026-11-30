import { t } from './i18n.js';

let nextDialogId = 0;

export interface UiDialogFrame {
  dialog: HTMLDialogElement;
  body: HTMLDivElement;
  actions: HTMLElement;
}

/** Build the shared native modal frame used by renderer forms and confirmations. */
export function createUiDialog(title: string, className = ''): UiDialogFrame {
  const id = `ui-dialog-title-${++nextDialogId}`;
  const dialog = document.createElement('dialog');
  dialog.className = ['app-dialog', className].filter(Boolean).join(' ');
  dialog.setAttribute('aria-labelledby', id);

  const head = document.createElement('header');
  head.className = 'app-dialog-head';
  const heading = document.createElement('h2');
  heading.id = id;
  heading.textContent = title;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn app-dialog-close';
  close.setAttribute('aria-label', t('Close'));
  close.textContent = '×';
  close.addEventListener('click', () => dialog.close());
  head.append(heading, close);

  const body = document.createElement('div');
  body.className = 'app-dialog-body';
  const actions = document.createElement('footer');
  actions.className = 'app-dialog-actions';
  dialog.append(head, body, actions);
  return { dialog, body, actions };
}
