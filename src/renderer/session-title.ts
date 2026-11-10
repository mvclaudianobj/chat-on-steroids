import { t } from './i18n.js';
import { isUnattributedSession, type SessionSummary } from '../shared/session.js';

/** A chat's name as the window shows it: the unattributed activity chat in the interface language. */
export function shownSessionTitle(summary: Pick<SessionSummary, 'title' | 'conversationId'>): string {
  if (isUnattributedSession(summary)) return t('Unattributed activity');
  return summary.title || t('Untitled session');
}

/** The bracketed reference a Company chat starts with: `[marks2]`, `[*coo]`, `[Alias]`. */
const LEADING_TAG = /^\[[^\][\r\n]{1,60}\]/;

/**
 * What the sidebar list shows: only the leading `[...]` reference when the title has one, so the
 * list stays scannable; any other title is shown whole. Presentation only: the stored title, the
 * Company binding and every priority are untouched, and the tooltip carries the rest.
 */
export function sidebarSessionTitle(summary: Pick<SessionSummary, 'title' | 'conversationId'>): string {
  const shown = shownSessionTitle(summary);
  return LEADING_TAG.exec(shown.trimStart())?.[0] ?? shown;
}

/** The ids a chat has: the local session id, and the ChatGPT conversation id when it has one. */
export function sessionIdLines(summary: Pick<SessionSummary, 'id' | 'conversationId'>): string[] {
  return [t('Chat ID: {0}', [summary.id]), ...(summary.conversationId ? [t('ChatGPT chat ID: {0}', [summary.conversationId])] : [])];
}
