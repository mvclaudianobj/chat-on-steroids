import { t } from './i18n.js';

/** Translate bounded Portal diagnostics without ever displaying the response body. */
export function marksAiError(message: string): string {
  if (message === 'MarksAI Portal host configuration is invalid.') return t('MarksAI Portal host configuration is invalid.');
  const match = /^MarksAI Portal is not available \(HTTP (\d+)\)\.$/.exec(message);
  if (match) return t('MarksAI Portal is not available (HTTP {0}).', [match[1]!]);
  return t(message);
}
