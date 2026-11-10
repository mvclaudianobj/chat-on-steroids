import { describe, expect, it } from 'vitest';
import { UI_LANGUAGES } from '../src/shared/ui-language.js';
import { markspanelRecoveryCopy } from '../src/main/markspanel-recovery-copy.js';

describe('native MarksPanel recovery translations', () => {
  it('has nonempty and nonduplicated actions for every shipped UI locale', () => {
    expect(UI_LANGUAGES).toHaveLength(13);
    for (const language of UI_LANGUAGES) {
      const copy = markspanelRecoveryCopy(language);
      for (const [key, value] of Object.entries(copy)) {
        expect(typeof value, `${language}/${key}`).toBe('string');
        expect(value.trim().length, `${language}/${key}`).toBeGreaterThan(0);
      }
      expect(copy.wait).toContain('{0}');
      expect(new Set([copy.retry, copy.login, copy.exit]).size).toBe(3);
      expect(new Set([copy.resume, copy.keepSuspended]).size).toBe(2);
    }
  });

  it('falls back to English for absent language and keeps reasons distinct', () => {
    expect(markspanelRecoveryCopy(undefined).title).toBe(markspanelRecoveryCopy('en').title);
    for (const locale of UI_LANGUAGES) {
      const copy = markspanelRecoveryCopy(locale);
      expect(new Set([copy.unavailable, copy.expired, copy.revoked, copy.invalid]).size).toBe(4);
    }
  });
});
