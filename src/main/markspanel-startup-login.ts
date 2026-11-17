import { dialog } from 'electron';
import { logWarn } from './logger.js';
import { mainText } from './main-texts.js';
import {
  markspanelLoginStorageFailure,
  requireMarkspanelLogin,
  type MarkspanelLoginOptions
} from './markspanel-auth.js';
import { recoverPreservedCredentialsWithConsent } from './credential-recovery.js';
import {
  preservedSecretCandidates,
  preservedSecretMetadata,
  preserveRecoveryDismissal,
  pendingPreservedSecretCandidates,
  retryStoredSecrets,
  setAsideUnreadableSecrets,
  storedSecretsKeyringPending,
  storedSecretsUnreadable
} from './secrets.js';

const WAIT_BEFORE_RETRY_MS = 5_000;
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function formatBackupSize(size: number | null): string {
  if (size === null) return mainText('Size unavailable');
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

async function showRecoveryFailure(names: string[], options: MarkspanelLoginOptions): Promise<void> {
  const metadata = await preservedSecretMetadata(names).catch(() => names.map(name => ({ name, modifiedAt: null, size: null })));
  const detail = metadata.map(item => {
    const modified = item.modifiedAt === null
      ? mainText('Date unavailable')
      : new Date(item.modifiedAt).toLocaleString();
    return `${item.name}\n  ${mainText('Modified')}: ${modified}\n  ${mainText('Size')}: ${formatBackupSize(item.size)}`;
  }).join('\n\n');
  const { response } = await dialog.showMessageBox({
    type: 'info', title: mainText('Recover saved keys?'),
    message: mainText('The selected credential backup could not be recovered. Its encrypted original remains unchanged.'),
    detail: detail || mainText('No preserved credential backup is available yet.'),
    buttons: [mainText('Close'), mainText("Don't ask again about this backup")],
    defaultId: 0, cancelId: 0, noLink: true
  });
  if (response === 1 && !options.isQuitting?.()) {
    await preserveRecoveryDismissal(names);
  }
}

/**
 * Startup stays fail-closed, but a keyring failure is never a silent app quit.
 * Every destructive/recovery branch is entered only after a native human choice.
 */
export async function requireMarkspanelLoginWithRecovery(options: MarkspanelLoginOptions): Promise<boolean> {
  let skipPostLoginRecovery = false;
  for (;;) {
    if (await requireMarkspanelLogin(options)) {
      // A successful login may have moved an unreadable secrets.bin aside before
      // writing the new session. Recover those backups now, after fresh login is
      // durably saved, so the API key and Vault K are merged back into that store.
      const pendingBackups = skipPostLoginRecovery
        ? []
        : await pendingPreservedSecretCandidates().catch(() => [] as string[]);
      if (pendingBackups.length && !options.isQuitting?.()) {
        try {
          await recoverPreservedCredentialsWithConsent({
            names: pendingBackups,
            isCurrent: () => !options.isQuitting?.()
          });
        } catch (error) {
          if (error instanceof Error && error.message === 'Credential recovery cancelled') return true;
          logWarn('Preserved credential backups remain available; startup recovery was not completed');
          if (!options.isQuitting?.()) {
            await showRecoveryFailure(pendingBackups, options);
          }
        }
      }
      return true;
    }
    if (options.isQuitting?.()) return false;

    const pending = storedSecretsKeyringPending();
    const unreadable = storedSecretsUnreadable();
    if (!markspanelLoginStorageFailure() && !pending && !unreadable) return false;

    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: mainText('Saved credentials need attention'),
      message: mainText('The saved credentials could not be opened, so the workspace remains locked.'),
      detail: pending
        ? mainText('The system keyring is still starting. Wait and retry, recover saved keys, or start fresh while keeping the encrypted original.')
        : mainText('The encrypted credentials remain protected. You can retry, recover a preserved backup, or start fresh while keeping the encrypted original.'),
      buttons: [
        mainText('Wait for keyring and retry'),
        mainText('Recover saved keys…'),
        mainText('Start fresh and keep backup'),
        mainText('Exit without opening workspace')
      ],
      defaultId: 0,
      cancelId: 3,
      noLink: true
    });
    if (options.isQuitting?.() || response === 3 || response < 0 || response > 3) return false;

    if (response === 0) {
      await wait(WAIT_BEFORE_RETRY_MS);
      if (options.isQuitting?.()) return false;
      await retryStoredSecrets().catch(() => false);
      continue;
    }

    if (response === 1) {
      // This startup already presented the recovery flow; do not immediately
      // present it again after the person finishes the subsequent login.
      skipPostLoginRecovery = true;
      let candidates = await preservedSecretCandidates().catch(() => [] as string[]);
      if (storedSecretsUnreadable() || storedSecretsKeyringPending()) {
        try {
          const moved = await setAsideUnreadableSecrets();
          if (moved) candidates = await preservedSecretCandidates();
        } catch {
          await dialog.showMessageBox({
            type: 'warning', title: mainText('Recover saved keys?'),
            message: mainText('The system keyring may still be starting. The encrypted file was not changed.'),
            buttons: [mainText('Close')], noLink: true
          });
          continue;
        }
      }
      if (!candidates.length) {
        await dialog.showMessageBox({
          type: 'info', title: mainText('Recover saved keys?'),
          message: mainText('No preserved credential backup is available yet.'),
          buttons: [mainText('Close')], noLink: true
        });
        continue;
      }
      try {
        await recoverPreservedCredentialsWithConsent({ names: candidates, isCurrent: () => !options.isQuitting?.() });
        await retryStoredSecrets();
      } catch (error) {
        if (!(error instanceof Error && error.message === 'Credential recovery cancelled')) {
          logWarn('Startup credential recovery did not import from the unlocked keyrings; original backups retained');
          await showRecoveryFailure(candidates, options);
        }
      }
      continue;
    }

    const confirm = await dialog.showMessageBox({
      type: 'warning', title: mainText('Start with empty saved keys?'),
      message: mainText('Set the unreadable credentials file aside and start with no saved keys?'),
      detail: mainText('Saved API, SMTP and other keys will stop being used. The encrypted original is kept for later recovery. If the keyring is starting, try again first.'),
      buttons: [mainText('Cancel'), mainText('Start fresh')], defaultId: 0, cancelId: 0, noLink: true
    });
    if (confirm.response === 1 && !options.isQuitting?.()) {
      // Respect the explicit Start fresh choice for this process even if the
      // current file had already been set aside by an earlier login attempt.
      skipPostLoginRecovery = true;
      try {
        await setAsideUnreadableSecrets();
        await retryStoredSecrets();
      } catch {
        logWarn('Startup could not set aside the unreadable credential store; encrypted original retained');
        await dialog.showMessageBox({
          type: 'warning', title: mainText('Start fresh'),
          message: mainText('The system keyring may still be starting. The encrypted file was not changed.'),
          buttons: [mainText('Close')], noLink: true
        });
      }
    }
  }
}
