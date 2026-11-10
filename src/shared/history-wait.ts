/**
 * Timeline rows of the durable history wait (main/wait-manager.ts).
 *
 * The app writes the English sentence once; the renderer parses it back and translates it, the
 * same way account-migration rows travel. All rows of one wait share one progress id, so the row
 * moves from "limited until" to "resumed" or "continued in a new chat" in place.
 */
export const HISTORY_WAIT_PROGRESS_PREFIX = 'history-wait:';

export const HISTORY_WAIT_WAITING = 'History limited by ChatGPT until {0} — this chat reopens by itself.';
export const HISTORY_WAIT_RESUMED = 'ChatGPT lifted the history limit; this chat is running again.';
export const HISTORY_WAIT_FAST_PATH = 'ChatGPT limits this chat for a long time: the work continues in a new chat from a summary written by the app.';
export const HISTORY_WAIT_FAST_PATH_FAILED = 'The new chat could not be opened yet; this chat keeps waiting and reopens by itself.';

export type HistoryWaitNotice =
  | { state: 'waiting'; time: string }
  | { state: 'resumed' }
  | { state: 'fast-path' }
  | { state: 'fast-path-failed' };

const WAITING_RE = /^History limited by ChatGPT until (\d{1,2}:\d{2}) — this chat reopens by itself\.$/;

export function historyWaitText(notice: HistoryWaitNotice): string {
  switch (notice.state) {
    case 'waiting': return HISTORY_WAIT_WAITING.replace('{0}', notice.time);
    case 'resumed': return HISTORY_WAIT_RESUMED;
    case 'fast-path': return HISTORY_WAIT_FAST_PATH;
    case 'fast-path-failed': return HISTORY_WAIT_FAST_PATH_FAILED;
  }
}

export function parseHistoryWaitNotice(text: string): HistoryWaitNotice | null {
  const waiting = WAITING_RE.exec(text);
  if (waiting) return { state: 'waiting', time: waiting[1]! };
  if (text === HISTORY_WAIT_RESUMED) return { state: 'resumed' };
  if (text === HISTORY_WAIT_FAST_PATH) return { state: 'fast-path' };
  if (text === HISTORY_WAIT_FAST_PATH_FAILED) return { state: 'fast-path-failed' };
  return null;
}

/** Local HH:MM for the wait's wake time. */
export function historyWaitClock(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
