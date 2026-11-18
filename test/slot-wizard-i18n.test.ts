import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const locales = ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'] as const;
const wizardKeys = [
  'Browser connected; plugin and account are not verified for this slot.',
  'Connection test for this slot is unavailable until its plugin is provisioned.',
  'Plugin and account verification remain unavailable until per-slot integration.',
  'This slot is not verified until its own key, plugin and connection tests are available.'
] as const;
const freshnessKeys = [
  'Current slot generation unavailable',
  'Verification generation mismatch',
  'Verification expired or missing',
  'Current verification test required',
  'Native verification unavailable',
  'Outdated slot result ignored'
] as const;
const activationKeys = ['Enable this slot and connect'] as const;
const connectionKeys = ['Connected (account verified)'] as const;
const browserKeys = [
  'Open Slot {0} browser', 'Browser status unavailable', 'Browser closed',
  'Browser open · ChatGPT session detected; account not verified',
  'Browser open · ChatGPT session detected; account verified',
  'Browser open · ChatGPT not signed in', 'Browser open · ChatGPT sign-in not checked',
  'Browser running in background · ChatGPT session detected; account not verified',
  'Browser running in background · ChatGPT session detected; account verified',
  'Browser running in background · ChatGPT not signed in',
  'Browser running in background · ChatGPT sign-in not checked',
  'Slot browser could not be opened.',
  'Slot remains enabled. Review the tunnel states and retry Connect when ready.'
] as const;

// These words describe a generic connector rather than the ChatGPT plugin.
// Slot 2/3 must use the product term in every supported language.
const legacyConnector = /conector|connecteur|connector|konnektor|コネクター|커넥터|连接器|連接器|коннектор|bağlayıcı|trình kết nối/i;

describe('per-slot wizard plugin terminology', () => {
  for (const language of locales) {
    it(`uses plugin rather than connector in ${language}`, () => {
      const translations = JSON.parse(readFileSync(join(process.cwd(), 'src/renderer/locales', `${language}.json`), 'utf8')) as Record<string, string>;
      for (const key of wizardKeys) {
        expect(translations[key], `${language}: missing translation for ${key}`).toBeTruthy();
        expect(translations[key], `${language}: legacy connector in ${key}`).not.toMatch(legacyConnector);
      }
      for (const key of freshnessKeys) {
        expect(translations[key], `${language}: missing verification diagnostic for ${key}`).toBeTruthy();
        expect(translations[key], `${language}: diagnostic must be localized`).not.toBe(key);
      }
      for (const key of activationKeys) {
        expect(translations[key], `${language}: missing activation action`).toBeTruthy();
        expect(translations[key], `${language}: activation action must be localized`).not.toBe(key);
      }
      for (const key of connectionKeys) {
        expect(translations[key], `${language}: missing account status`).toBeTruthy();
        expect(translations[key], `${language}: account status must be localized`).not.toBe(key);
      }
      for (const key of browserKeys) {
        expect(translations[key], `${language}: missing browser status/action`).toBeTruthy();
        expect(translations[key], `${language}: browser status must be localized`).not.toBe(key);
      }
      // Protect other slot-facing strings when new steps are introduced.
      for (const [key, value] of Object.entries(translations)) {
        if (/(?:slot|Slot)/.test(key)) expect(value, `${language}: ${key}`).not.toMatch(legacyConnector);
      }
      if (language === 'de') {
        expect(translations[wizardKeys[0]]).toMatch(/Dein/);
        expect(translations[wizardKeys[1]]).toMatch(/Du /);
        expect(translations[wizardKeys[3]]).toMatch(/Dein/);
        expect(translations['Install and test this slot’s plugin in its own ChatGPT account. A Slot 1 test does not verify this slot.']).toMatch(/deinen Slot/);
        for (const [key, value] of Object.entries(translations)) {
          if (/(?:slot|Slot)/.test(key)) expect(value).not.toMatch(/\bSie\b|\bIhnen\b|\bIhr(?:e|en|em|er|es)?\b/);
        }
      }
    });
  }
});
