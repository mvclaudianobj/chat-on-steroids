/** Explicit CEO-only Company work-chat binding from a chat's own menu. */
import type { AppApi } from '../preload/index.js';
import { t } from './i18n.js';
import { el, toast } from './dom.js';

type LinkView = import('../main/company-chat-link-menu.js').CompanyChatLinkView;

export async function openCompanyChatLinkDialog(api: Pick<AppApi, 'companyChatLinkView' | 'companyChatLinkSet'>,
  sessionId: string, returnFocus: () => HTMLElement | null): Promise<void> {
  document.querySelector('.company-chat-link-dialog')?.remove();
  const initial = await api.companyChatLinkView(sessionId);
  if (!initial.ok) { toast(initial.error); return; }
  let view: LinkView = initial.data;
  if (!view.eligible) {
    toast(t(view.unavailableReason === 'ended-without-conversation'
      ? 'This chat has ended without a linked conversation. Send a message to reopen it before linking.'
      : 'This chat cannot be linked to a Company seat or role.'));
    return;
  }

  const box = document.createElement('dialog');
  box.className = 'file-entry-dialog company-chat-link-dialog';
  const form = document.createElement('form');
  form.className = 'file-entry-dialog-form';
  form.noValidate = true;
  const title = el('h2', '', () => t('Link chat to seat & role…'));
  title.id = 'companyChatLinkDialogTitle';
  box.setAttribute('aria-labelledby', title.id);
  const help = el('p', 'company-dialog-hint', () => t('Choose a Company seat or management role for this chat. Existing chats are never deleted.'));
  const label = el('label', 'file-entry-dialog-field');
  label.append(el('span', '', () => t('Company seat or role')));
  const selected = document.createElement('select');
  selected.className = 'file-entry-dialog-input';
  label.append(selected);
  const description = el('p', 'company-dialog-hint');
  description.setAttribute('aria-live', 'polite');
  const candidate = el('p', 'company-dialog-hint');
  const current = el('p', 'company-dialog-hint');
  const warning = el('p', 'company-dialog-hint');
  warning.setAttribute('role', 'status');
  const problem = el('p', 'company-error');
  problem.setAttribute('role', 'alert');
  const actions = el('div', 'file-entry-dialog-actions');
  const cancel = el('button', 'btn', () => t('Cancel')) as HTMLButtonElement;
  cancel.type = 'button';
  const unlink = el('button', 'btn', () => t('Unlink chat')) as HTMLButtonElement;
  unlink.type = 'button';
  const confirm = el('button', 'btn btn-solid', () => t('Link chat')) as HTMLButtonElement;
  confirm.type = 'submit';
  actions.append(cancel, unlink, confirm);
  form.append(title, help, label, candidate, current, description, warning, problem, actions);
  box.append(form);
  document.body.append(box);
  let saving = false;
  let confirmReplacementFor: string | null = null;
  let settled = false;

  const render = (): void => {
    const priorSelection = selected.value;
    selected.replaceChildren();
    for (const principal of view.principals) {
      const option = document.createElement('option');
      option.value = principal.id;
      option.textContent = `${principal.label} (${principal.id})`;
      selected.append(option);
    }
    if (view.principals.some(row => row.id === priorSelection)) selected.value = priorSelection;
    const principal = view.principals.find(row => row.id === selected.value);
    const occupant = principal?.occupantSessionId;
    candidate.textContent = `${t('Chat to link')}: ${view.selectedTitle ?? t('Unnamed chat')} (${view.sessionId}) · ${principal ? `${principal.label} (${principal.id})` : t('None')}`;
    current.textContent = `${t('Current links for this chat')}: ${view.currentPrincipals.length ? view.currentPrincipals.join(', ') : t('None')}`;
    description.textContent = !principal ? t('No Company seat or role is available.') : occupant
      ? `${t('Currently linked chat')}: ${principal.label} · ${principal.occupantTitle ?? t('Unnamed chat')} (${occupant})`
      : t('No chat linked to this seat or role.');
    const occupiedByOther = !!occupant && occupant !== sessionId;
    warning.textContent = occupiedByOther ? t('This seat or role is already linked. Replacing the link will not delete the previous chat.') : '';
    confirm.textContent = t(occupiedByOther && confirmReplacementFor === principal?.id ? 'Confirm replacement' : 'Link chat');
    unlink.disabled = saving || !principal || !view.currentPrincipals.includes(principal.id);
    confirm.disabled = saving || !principal || occupant === sessionId;
    selected.disabled = saving;
  };

  const close = (): void => {
    if (settled) return;
    settled = true;
    if (box.open && typeof box.close === 'function') box.close();
    box.remove();
    returnFocus()?.focus({ preventScroll: true });
  };
  cancel.addEventListener('click', close);
  box.addEventListener('cancel', event => { event.preventDefault(); if (!saving) close(); });
  selected.addEventListener('change', () => { confirmReplacementFor = null; problem.textContent = ''; render(); });

  async function apply(mode: 'link' | 'unlink'): Promise<void> {
    if (saving || settled) return;
    const principal = view.principals.find(row => row.id === selected.value);
    if (!principal) return;
    if (mode === 'link' && principal.occupantSessionId && principal.occupantSessionId !== sessionId && confirmReplacementFor !== principal.id) {
      confirmReplacementFor = principal.id;
      warning.textContent = t('Confirm replacing the existing chat link. The old chat stays in history.');
      render();
      confirm.focus();
      return;
    }
    saving = true; problem.textContent = ''; render();
    const reply = await api.companyChatLinkSet(sessionId, principal.id, mode);
    saving = false;
    if (!reply.ok) {
      problem.textContent = reply.error;
      render();
      return;
    }
    view = reply.data;
    confirmReplacementFor = null;
    render();
    toast(t(mode === 'link' ? 'Company chat link saved' : 'Company chat link removed'));
  }
  unlink.addEventListener('click', () => void apply('unlink'));
  form.addEventListener('submit', event => { event.preventDefault(); void apply('link'); });
  render();
  if (typeof box.showModal === 'function') box.showModal();
  else box.setAttribute('open', '');
  selected.focus();
}
