import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const locales = ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'];

// These keys are shared by the Remote Hosts renderer, its SSH operation events
// and the two-address configuration. Keep the set independent of the renderer
// so this catalog-only commit also applies to older integration bases.
const keys = [
  'Internal / VPN address (optional)', 'Preferred host address', 'External', 'Internal / VPN',
  'Remote operation idle', 'Cancel remote operation', 'Remote operation running',
  'Remote operation awaiting password', 'Remote operation completed', 'Remote operation failed',
  'Cancelling remote operation', 'Remote operation cancelled', 'Remote operation connecting',
  'Remote operation awaiting-password', 'Remote operation retrying-alternate',
  'Deadline in {0}s', 'Deadline reached',
  'Trust internal / VPN fingerprint', 'Review pending remote approvals',
  'Remote operation timed out', 'Remote operation failed. Check the host, SSH trust and key.',
  'Install the master public key on this SSH host?',
  'Prepare or synchronize the master key for this user and root?', 'Create master key',
  'Optional master key passphrase', 'SSH password', 'Server password', 'Save password in Cofre K',
  'SSH profile not found', 'Invalid data directory', 'Unsafe mirror folder',
];

describe('Remote Hosts translations', () => {
  for (const locale of locales) {
    it(`localizes all SSH, operation, cancellation and address strings in ${locale}`, () => {
      const contents = readFileSync(new URL(`../src/renderer/locales/${locale}.json`, import.meta.url), 'utf8');
      const catalog = JSON.parse(contents) as Record<string, string>;
      for (const key of keys) {
        expect(catalog[key], `${locale}: missing ${key}`).toBeTruthy();
        expect(catalog[key], `${locale}: untranslated ${key}`).not.toBe(key);
        expect(((catalog[key] ?? '').match(/\{\d+\}/g) ?? []).sort(), `${locale}: placeholders in ${key}`)
          .toEqual((key.match(/\{\d+\}/g) ?? []).sort());
      }
      for (const key of keys) {
        expect(contents.match(new RegExp(`^\\s*${JSON.stringify(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`, 'gm'))).toHaveLength(1);
      }
    });
  }

  it('uses informal German for the Remote Hosts guidance', () => {
    const catalog = JSON.parse(readFileSync(new URL('../src/renderer/locales/de.json', import.meta.url), 'utf8')) as Record<string, string>;
    expect(catalog['Saved connections. SSH uses your system key or agent.']).toContain('deinen');
    expect(catalog['Missing — install this tool on the host']).toContain('installiere');
  });
});
