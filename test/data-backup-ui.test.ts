import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { restoreDialogText } from '../src/main/data-backup-ipc.js';
import { MAIN_TEXTS } from '../src/shared/main-texts.js';

const LOCALES = ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'];
const html = readFileSync('src/renderer/index.html', 'utf8');

it('has the Backup and restore section with its controls', () => {
  for (const id of ['dataBackupSettings', 'dataBackupEnabled', 'dataBackupTime', 'dataBackupChoose', 'dataBackupRetention', 'dataBackupNow', 'dataBackupList']) expect(html).toContain(`id="${id}"`);
  expect(html).toContain('id="dataBackupList" class="data-backup-list" role="region" aria-label="Backups"');
});

it('translates every new backup text in all 12 locales', () => {
  const sources = ['Backup and restore', 'Automatic daily backup', 'Back up now', 'Keep the last', 'Restore…', 'Version {0}', 'Backup failed: {0}',
    'Backup saved with {0} volatile files. Each listed file is a complete verified snapshot.',
    'Some files changed during capture; complete snapshots were included: {0}',
    'Backup saved with volatile-file warnings.',
    'The session metadata in {0} could not be captured safely. Check the file and try again.',
    'The JSON file {0} is invalid or could not be read safely. Check the file and try again.',
    'Backup capture could not stabilize after {0} attempts; changing file: {1}. Try again when activity is lower.',
    'Another backup or restore is in progress. Try again in a moment.', ...MAIN_TEXTS.filter(text => /backup|restore|Restore|Restart now|Safety copy/.test(text))];
  for (const locale of LOCALES) {
    const catalog = JSON.parse(readFileSync(`src/renderer/locales/${locale}.json`, 'utf8')) as Record<string, string>;
    for (const source of sources) {
      expect(catalog[source]?.trim(), `${locale}: ${source}`).toBeTruthy();
      expect([...source.matchAll(/\{\d\}/g)].map(match => match[0]).sort(), `${locale}: ${source}`).toEqual([...catalog[source]!.matchAll(/\{\d\}/g)].map(match => match[0]).sort());
    }
  }
});

it('confirms a restore with dates and versions only, and warns about the vault and newer versions', () => {
  const base = { name: 'chatmarks-manual-20260101-000000-000.tar.gz', createdAt: '2026-01-01T00:00:00.000Z', appVersion: '2.2.0', currentVersion: '2.1.51', fileCount: 3 };
  const text = restoreDialogText({ ...base, versionRelation: 'newer', hasVault: true, vaultComplete: true }, '1 Jan');
  expect(text.message).toContain('1 Jan');
  expect(text.detail).toContain('2.2.0');
  expect(text.detail).toMatch(/vault/i);
  expect(restoreDialogText({ ...base, versionRelation: 'same', hasVault: false, vaultComplete: false }, 'x').detail).not.toMatch(/vault/i);
});

it('is reachable only from the app window: no agent, Company, control API or MCP source mentions the backup', () => {
  const files = (readdirSync('src/main', { recursive: true }) as string[]).filter(name => name.endsWith('.ts')).map(name => name.replaceAll('\\', '/'));
  const exposed = files.filter(name => /^(control|mcp|api-chat|agent|company|brain\/engine-mcp)/.test(name) || name.includes('mcp'));
  for (const name of exposed) expect(readFileSync(`src/main/${name}`, 'utf8'), name).not.toMatch(/data-backup|dataBackup/);
  const ipc = readFileSync('src/main/data-backup-ipc.ts', 'utf8');
  expect(ipc).toContain('event.sender !== window.webContents');
  expect(ipc).toContain('showMessageBox');
});
