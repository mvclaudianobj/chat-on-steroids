import { askConfirm } from './ask-dialog.js';
import type { AppApi } from '../preload/index.js';
import type { AppState } from '../shared/types.js';
import { toast } from './dom.js';
import { t } from './i18n.js';

let busy = false;

/**
 * The way out when the saved keys can no longer be read (a keychain reset, a profile moved to
 * another computer): until this existed, every key save failed and nothing in the app could
 * change that. Starting fresh loses the other saved keys, so it is asked first; the old file is
 * kept, and main sets nothing aside when the file can be read after all.
 */
export function paintCredentialsNotice(
  state: AppState,
  api: Pick<AppApi, 'startFreshCredentials' | 'recoverPreservedCredentials'>,
  apply: (next: AppState) => void
): void {
  const notice = document.getElementById('credentialsUnreadable')!;
  const button = document.getElementById('credentialsStartFresh') as HTMLButtonElement;
  const preserved = document.getElementById('credentialsRecover')!;
  const recover = document.getElementById('credentialsRecoverButton') as HTMLButtonElement;
  const choice = document.getElementById('credentialsRecoverChoice') as HTMLSelectElement;
  preserved.hidden = !(state.preservedSecretCandidates?.length);
  const selected = choice.value;
  choice.replaceChildren(...(state.preservedSecretCandidates ?? []).map(name => {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    return option;
  }));
  if ((state.preservedSecretCandidates ?? []).includes(selected)) choice.value = selected;
  recover.disabled = busy;
  recover.onclick = async () => {
    if (busy || !choice.value) return;
    const name = choice.value;
    if (!await askConfirm(t('Confirm'), t('Recover saved keys from this preserved backup? The original file will be kept, and existing saved keys will never be replaced.'))) return;
    busy = true;
    recover.disabled = true;
    try {
      const reply = await api.recoverPreservedCredentials(name);
      if (!reply.ok) { toast(t(reply.error)); return; }
      apply(reply.data);
      toast(t('The preserved keys were recovered. The original backup remains unchanged.'));
    } catch {
      toast(t('Could not recover saved keys with the current operating-system key.'));
    } finally {
      busy = false;
      recover.disabled = false;
    }
  };
  notice.hidden = state.credentialsUnreadable !== true;
  button.disabled = busy;
  button.onclick = async () => {
    if (busy) return;
    if (!await askConfirm(t('Confirm'), t('Set the unreadable file aside and start with no saved keys? Your API keys and plugin secrets have to be entered again, and the browser extension may have to be connected again. The old file is kept as a backup.'))) return;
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
