import { askConfirm } from './ask-dialog.js';
import type { AppApi } from '../preload/index.js';
import type { AppState } from '../shared/types.js';
import { toast } from './dom.js';
import { t } from './i18n.js';

let busy = false;
const DISMISSED_BACKUPS_KEY = 'cos.credentials.preserved-notice-dismissed.v1';

/** The stamp is a filename timestamp, not a date inferred from the local machine clock. */
function backupCaption(name: string, showSeconds = false): string {
  const match = /^secrets\.unreadable-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})\.bin$/.exec(name);
  if (!match) return t('Preserved credential backup');
  const [, year, month, day, hour, minute, second, millisecond] = match;
  const d = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute)));
  if (d.getUTCFullYear() !== Number(year) || d.getUTCMonth() + 1 !== Number(month) ||
      d.getUTCDate() !== Number(day) || d.getUTCHours() !== Number(hour) || d.getUTCMinutes() !== Number(minute))
    return t('Preserved credential backup');
  return `${day}/${month} ${hour}:${minute}${showSeconds ? `:${second}.${millisecond}` : ''}`;
}

function readDismissedBackups(): string[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(DISMISSED_BACKUPS_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((item): item is string =>
      typeof item === 'string' && /^secrets\.unreadable-\d{8}-\d{6}-\d{3}\.bin$/.test(item)).slice(-100) : [];
  } catch { return []; }
}

function dismissBackups(names: string[]): void {
  try {
    const previous = readDismissedBackups();
    const all = [...new Set([...previous, ...names])];
    window.localStorage.setItem(DISMISSED_BACKUPS_KEY, JSON.stringify(all.slice(-100)));
  } catch { /* Storage unavailable: never touch backup files; display may return on restart. */ }
}

/**
 * The way out when the saved keys can no longer be read (a keychain reset, a profile moved to
 * another computer): until this existed, every key save failed and nothing in the app could
 * change that. Starting fresh loses the other saved keys, so it is asked first; the old file is
 * kept, and main sets nothing aside when the file can be read after all.
 */
export function paintCredentialsNotice(
  state: AppState,
  api: Pick<AppApi, 'startFreshCredentials' | 'recoverPreservedCredentials' | 'retryStoredCredentials'>,
  apply: (next: AppState) => void
): void {
  const notice = document.getElementById('credentialsUnreadable')!;
  const button = document.getElementById('credentialsStartFresh') as HTMLButtonElement;
  const retry = document.getElementById('credentialsRetry') as HTMLButtonElement;
  const description = document.getElementById('credentialsNoticeText')!;
  const preserved = document.getElementById('credentialsRecover')!;
  const recover = document.getElementById('credentialsRecoverButton') as HTMLButtonElement;
  const choice = document.getElementById('credentialsRecoverChoice') as HTMLSelectElement;
  const details = document.getElementById('credentialsRecoverDetails')!;
  const detailsButton = document.getElementById('credentialsRecoverDetailsButton') as HTMLButtonElement;
  const dismiss = document.getElementById('credentialsRecoverDismiss') as HTMLButtonElement;
  const summary = document.getElementById('credentialsRecoverSummary')!;
  const candidates = state.preservedSecretCandidates ?? [];
  const dismissed = new Set(readDismissedBackups());
  const pendingCandidates = candidates.filter(name => !dismissed.has(name));
  const showPreserved = pendingCandidates.length > 0;
  preserved.hidden = !showPreserved;
  if (!showPreserved) details.hidden = true;
  detailsButton.setAttribute('aria-expanded', String(showPreserved && !details.hidden));
  summary.textContent = t('Preserved credential backups are available');
  recover.textContent = t('Recover…');
  detailsButton.textContent = t('Details');
  dismiss.textContent = t('Dismiss');
  detailsButton.onclick = () => {
    details.hidden = !details.hidden;
    detailsButton.setAttribute('aria-expanded', String(!details.hidden));
    if (!details.hidden) choice.focus();
  };
  dismiss.onclick = () => {
    dismissBackups(candidates);
    preserved.hidden = true;
    details.hidden = true;
    detailsButton.setAttribute('aria-expanded', 'false');
  };
  const selected = choice.value;
  const minuteCounts = new Map<string, number>();
  for (const name of pendingCandidates) {
    const caption = backupCaption(name);
    minuteCounts.set(caption, (minuteCounts.get(caption) ?? 0) + 1);
  }
  choice.replaceChildren(...pendingCandidates.map(name => {
    const option = document.createElement('option');
    option.value = name;
    const caption = backupCaption(name);
    option.textContent = backupCaption(name, (minuteCounts.get(caption) ?? 0) > 1);
    option.title = name;
    return option;
  }));
  // A hidden, previously selected backup may have been recovered or dismissed.
  // Always fall back to the newest still-pending backup, not a stale option.
  if (pendingCandidates.includes(selected)) choice.value = selected;
  else if (pendingCandidates.length) choice.value = [...pendingCandidates].sort().at(-1)!;
  choice.title = choice.value;
  choice.setAttribute('aria-label', t('Preserved credential backup'));
  document.getElementById('credentialsRecoverChoiceLabel')!.textContent = t('Preserved credential backup');
  choice.onchange = () => { choice.title = choice.value; };
  recover.disabled = busy;
  recover.onclick = async () => {
    if (busy || !choice.value || !pendingCandidates.includes(choice.value)) return;
    const name = choice.value;
    const when = choice.selectedOptions[0]?.textContent ?? backupCaption(name);
    if (!await askConfirm(t('Confirm'), `${t('Preserved credential backup')}: ${when}\n\n${t('Recover saved keys from this preserved backup? The original backup will be kept. Existing entries are imported only when missing; replacing any existing entry requires a separate confirmation.')}`)) return;
    busy = true;
    recover.disabled = true;
    try {
      const reply = await api.recoverPreservedCredentials(name);
      if (!reply.ok) { toast(t(reply.error)); return; }
      // Recovery applies to ONE encrypted file. Other preserved files can hold
      // different keys and must remain visible until explicitly dismissed.
      dismissBackups([name]);
      apply(reply.data);
      const stillPending = (reply.data.preservedSecretCandidates ?? candidates)
        .some(candidate => !readDismissedBackups().includes(candidate));
      preserved.hidden = !stillPending;
      if (!stillPending) details.hidden = true;
      toast(t('The preserved keys were recovered. The original backup remains unchanged.'));
    } catch {
      toast(t('Could not recover saved keys with the current operating-system key.'));
    } finally {
      busy = false;
      recover.disabled = false;
    }
  };
  const pending = state.credentialsKeyringPending === true;
  notice.hidden = state.credentialsUnreadable !== true && !pending;
  description.textContent = pending
    ? t('The system keyring is not ready yet. The encrypted credential file is intact. Chat Marks will retry automatically; you can also try again now.')
    : t('The saved credentials could not be read. The encrypted file is intact. Try again before considering a fresh start; recovery may still be possible.');
  retry.disabled = busy;
  retry.onclick = async () => {
    if (busy) return;
    busy = true;
    retry.disabled = button.disabled = true;
    try {
      const reply = await api.retryStoredCredentials();
      if (!reply.ok) { toast(t(reply.error)); return; }
      apply(reply.data);
      if (!reply.data.credentialsKeyringPending && !reply.data.credentialsUnreadable)
        toast(t('The saved credentials are available again. Nothing was replaced.'));
      else toast(t('The system keyring is still unavailable. The encrypted file remains intact.'));
    } catch {
      toast(t('The encrypted file remains intact. Try again after unlocking the system keyring.'));
    } finally {
      busy = false;
      retry.disabled = button.disabled = false;
    }
  };
  button.disabled = busy;
  button.onclick = async () => {
    if (busy) return;
    if (!await askConfirm(t('Confirm'), t('Starting fresh stops using every saved API key, SMTP credential and other secret. The encrypted original will be preserved for later recovery. Try again first if the system keyring is starting. Continue?'), t('Continue'), { danger: true })) return;
    if (!await askConfirm(t('Start fresh'), t('Confirm again: start without the currently saved credentials? They will stop being used, but the preserved original can be recovered later.'), t('Start fresh'), { danger: true })) return;
    busy = true;
    button.disabled = true;
    try {
      const reply = await api.startFreshCredentials();
      if (!reply.ok) { toast(t(reply.error)); return; }
      apply(reply.data.state);
      toast(reply.data.setAside
        ? t('Started fresh. Enter your keys again.')
        : t('The saved keys can be read again. Nothing was changed.'));
    } catch {
      toast(t('Could not start fresh.'));
    } finally {
      busy = false;
      button.disabled = false;
    }
  };
}
