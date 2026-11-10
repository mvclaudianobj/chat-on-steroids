import { ACCOUNT_MIGRATION_SENTENCES, parseAccountMigrationNotice } from '../shared/account-migration.js';
import { t } from './i18n.js';

/** The translated text of an account migration timeline row; unknown text stays as written. */
export function accountMigrationRowText(text: string): string {
  const notice = parseAccountMigrationNotice(text);
  if (!notice) return text;
  const parts = [t(ACCOUNT_MIGRATION_SENTENCES[notice.state])];
  if (notice.model) parts.push(t('Model changed: {0} → {1}.', [notice.model.from, notice.model.to ?? t('ChatGPT’s current selection')]));
  if (notice.shortened) parts.push(t('The summary was shortened to fit this account.'));
  if (notice.reason) parts.push(t('Reason: {0}', [notice.reason]));
  return parts.join(' ');
}

/** Whether this row offers "Continue in this account" (an offer, or a move that did not finish). */
export function accountMigrationActionable(text: string): boolean {
  const state = parseAccountMigrationNotice(text)?.state;
  return state === 'offered' || state === 'failed' || state === 'blocked';
}
