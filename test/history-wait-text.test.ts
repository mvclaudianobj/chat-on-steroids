import { describe, expect, it } from 'vitest';
import { historyWaitText, parseHistoryWaitNotice, historyWaitClock } from '../src/shared/history-wait.js';
import { historyWaitActionable, historyWaitRowText } from '../src/renderer/history-wait-text.js';

describe('history wait rows', () => {
  it('round-trips every sentence', () => {
    for (const notice of [{ state: 'waiting', time: '14:32' }, { state: 'resumed' }, { state: 'fast-path' }, { state: 'fast-path-failed' }] as const) {
      expect(parseHistoryWaitNotice(historyWaitText(notice))).toEqual(notice);
    }
    expect(parseHistoryWaitNotice('something else')).toBeNull();
  });
  it('says the honest wake time and offers the button only while waiting', () => {
    const waiting = historyWaitText({ state: 'waiting', time: '09:05' });
    expect(waiting).toContain('09:05');
    expect(historyWaitActionable(waiting)).toBe(true);
    expect(historyWaitActionable(historyWaitText({ state: 'resumed' }))).toBe(false);
    expect(historyWaitActionable(historyWaitText({ state: 'fast-path' }))).toBe(false);
    expect(historyWaitRowText('unknown text')).toBe('unknown text');
    expect(historyWaitClock(new Date(2026, 10, 3, 9, 5).getTime())).toBe('09:05');
  });
});
