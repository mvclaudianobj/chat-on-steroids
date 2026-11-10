import {
  HISTORY_WAIT_FAST_PATH, HISTORY_WAIT_FAST_PATH_FAILED, HISTORY_WAIT_RESUMED, HISTORY_WAIT_WAITING, parseHistoryWaitNotice
} from '../shared/history-wait.js';
import { t } from './i18n.js';

/** The translated text of a history-wait timeline row; unknown text stays as written. */
export function historyWaitRowText(text: string): string {
  const notice = parseHistoryWaitNotice(text);
  if (!notice) return text;
  switch (notice.state) {
    case 'waiting': return t(HISTORY_WAIT_WAITING, [notice.time]);
    case 'resumed': return t(HISTORY_WAIT_RESUMED);
    case 'fast-path': return t(HISTORY_WAIT_FAST_PATH);
    case 'fast-path-failed': return t(HISTORY_WAIT_FAST_PATH_FAILED);
  }
}

/** Whether this row offers "Continue now in a new chat": only while the chat is still waiting. */
export function historyWaitActionable(text: string): boolean {
  const state = parseHistoryWaitNotice(text)?.state;
  return state === 'waiting' || state === 'fast-path-failed';
}
