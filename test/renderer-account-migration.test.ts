import { describe, expect, it } from 'vitest';
import { accountMigrationActionable, accountMigrationRowText } from '../src/renderer/account-migration-text.js';
import { accountMigrationNoticeText } from '../src/shared/account-migration.js';

describe('account migration review notice', () => {
  it('keeps the Continue in this account action visible while principal proof is unknown', () => {
    const notice = accountMigrationNoticeText({ state: 'blocked', reason: 'principal_unknown' });

    expect(accountMigrationActionable(notice)).toBe(true);
    expect(accountMigrationRowText(notice)).toContain('pending manual review');
  });

  it('does not offer manual review for a migration already waiting or committed', () => {
    expect(accountMigrationActionable(accountMigrationNoticeText({ state: 'waiting' }))).toBe(false);
    expect(accountMigrationActionable(accountMigrationNoticeText({ state: 'committed' }))).toBe(false);
  });
});
