import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

it('translates Brain capture and claude-mem progress labels in every supported language', () => {
  const keys = ['Last automatic capture', 'Not attempted yet', 'Saved locally', 'Already saved',
    'Source question unavailable', 'No eligible fact', 'Already attempted or daily limit reached',
    'Approval denied or expired', 'Capture authorization changed', 'Chat engine unavailable', 'Capture failed'];
  keys.push('Legacy sessions stored in shared history', 'Import progress includes exclusions already resolved');
  keys.push('Archived session import', 'Archived import counts excluded sessions as resolved');
  // English is the source text and the other 12 languages are the maintained catalogues.
  const locales = ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'];
  for (const locale of locales) {
    const catalogue = JSON.parse(readFileSync(path.join(process.cwd(), 'src/renderer/locales', `${locale}.json`), 'utf8'));
    for (const key of keys) expect(catalogue[key], `${locale}: ${key}`).toBeTruthy();
  }
});
