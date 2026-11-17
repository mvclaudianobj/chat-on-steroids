import { dialog, type BrowserWindow } from 'electron';
import { mainText } from './main-texts.js';
import {
  commitPreservedSecretsRecovery,
  discardPreservedSecretsRecovery,
  preparePreservedSecretsRecovery
} from './secrets.js';

function safeDialogNames(values: string[]): string {
  const safe = values.map(value => value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100)).filter(Boolean);
  const shown = safe.slice(0, 40);
  if (safe.length > shown.length) shown.push(`and ${safe.length - shown.length} more`);
  return shown.join(', ');
}

/** The preserved blob can be unreadable on every OS, not only on Linux. */
export function recoveryFailureMessage(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return mainText('Windows secure storage (DPAPI) could not recover saved credentials from these backups. The encrypted originals remain unchanged.');
  if (platform === 'darwin') return mainText('macOS Keychain could not recover saved credentials from these backups. The encrypted originals remain unchanged.');
  if (platform === 'linux') return mainText('Linux secure storage and unlocked Secret Service keyrings could not recover saved credentials from these backups. The encrypted originals remain unchanged.');
  return mainText('The selected credential backup could not be recovered. Its encrypted original remains unchanged.');
}

export async function recoverPreservedCredentialsWithConsent(options: {
  names?: string[];
  parent?: BrowserWindow;
  isCurrent?: () => boolean;
} = {}): Promise<{ importedKeys: string[]; skippedExistingKeys: string[]; recoveredBackupCount: number; keyringLabels: string[] }> {
  const current = options.isCurrent ?? (() => true);
  const preview = await preparePreservedSecretsRecovery(options.names);
  try {
    if (!current()) throw new Error('Credential recovery cancelled');
    if (!preview.keyNames.length || !preview.recoveredBackupCount) {
      throw new Error(recoveryFailureMessage());
    }
    const detailParts = [preview.keyringLabels.length
      ? mainText('Entries found: {0}. Keyrings used: {1}. Original backups will remain unchanged; imported values will be encrypted with the current keyring.')
        .replace('{0}', safeDialogNames(preview.keyNames)).replace('{1}', safeDialogNames(preview.keyringLabels))
      : mainText('Entries found: {0}. Original backups remain unchanged; recovered values will be encrypted with the current secure storage.')
        .replace('{0}', safeDialogNames(preview.keyNames))];
    if (preview.duplicateBackupKeys.length) {
      detailParts.push(mainText('The same entries appeared in more than one backup. The newest backup will be used for: {0}.')
        .replace('{0}', safeDialogNames(preview.duplicateBackupKeys)));
    }

    let overwriteKeys: string[] = [];
    let buttons: string[];
    let message: string;
    if (preview.conflictingKeys.length) {
      detailParts.push(mainText('These entries already exist: {0}.').replace('{0}', safeDialogNames(preview.conflictingKeys)));
      buttons = [mainText('Cancel'), mainText('Import missing entries only'), mainText('Replace existing entries…')];
      message = mainText('Some saved entries already exist. Choose whether to replace them.');
    } else {
      buttons = [mainText('Cancel'), mainText('Recover keys')];
      message = mainText('Recover {0} saved entries from {1} backups?')
        .replace('{0}', String(preview.keyNames.length)).replace('{1}', String(preview.recoveredBackupCount));
    }
    const confirmation = {
      type: 'warning' as const,
      title: mainText('Recover saved keys?'),
      message,
      detail: detailParts.join('\n\n'),
      buttons,
      defaultId: 0,
      cancelId: 0,
      noLink: true
    };
    const answer = options.parent
      ? await dialog.showMessageBox(options.parent, confirmation)
      : await dialog.showMessageBox(confirmation);
    if (!current() || answer.response === 0 || answer.response < 0) throw new Error('Credential recovery cancelled');
    if (preview.conflictingKeys.length) {
      if (answer.response === 1) overwriteKeys = [];
      else if (answer.response === 2) overwriteKeys = preview.conflictingKeys;
      else throw new Error('Credential recovery cancelled');
    } else if (answer.response !== 1) throw new Error('Credential recovery cancelled');
    if (!current()) throw new Error('Credential recovery cancelled');
    // Fencing must throw on revocation, not merely return false: the queued
    // secret-store writer invokes the assertion around its awaited writes.
    return await commitPreservedSecretsRecovery(preview.id, overwriteKeys, () => {
      if (!current()) throw new Error('Credential recovery cancelled');
    });
  } catch (error) {
    discardPreservedSecretsRecovery(preview.id);
    throw error;
  }
}
