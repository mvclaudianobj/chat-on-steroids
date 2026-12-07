import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const locales = ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'];
const keys = [
  'API chat providers', 'Default API provider', 'MarksAI account', 'Connect MarksAI account', 'Disconnect MarksAI',
  'MarksAI model', 'Choose a default CLIProxy model in Settings > Models first.',
  'Not connected', '{0} plan · ${1}/day per installation', 'Connected to MarksAI', 'Connecting to MarksAI…',
  'MarksAI account connected.', 'Disconnect this MarksAI installation? Its local key will be removed immediately.',
  'MarksAI revocation was queued for retry.', 'MarksAI installation disconnected.', 'Chat with MarksAI',
  'New MarksAI chat in this project', 'Connect a MarksPanel account to use MarksAI.',
  'Choose a default MarksAI model in Settings > Models first.', 'Use account models in Chat Marks chats, with this app\'s local tools.',
  'Host {0} · {1} plan · ${2}/day per installation',
  'MarksAI Portal is not available (HTTP {0}).',
  'MarksAI Portal host configuration is invalid.'
];

describe('MarksAI strings', () => {
  it.each(locales)('%s contains translated settings and chat strings with all placeholders', locale => {
    const catalog = JSON.parse(readFileSync(`src/renderer/locales/${locale}.json`, 'utf8')) as Record<string, string>;
    for (const key of keys) {
      expect(catalog[key], `${locale}: ${key}`).toBeTruthy();
      expect(catalog[key], `${locale}: ${key}`).not.toBe(key);
      expect([...(catalog[key]!.match(/\{\d+\}/g) ?? [])].sort()).toEqual([...(key.match(/\{\d+\}/g) ?? [])].sort());
    }
  });
});
