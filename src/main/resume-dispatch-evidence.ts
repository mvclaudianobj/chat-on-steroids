import { continuationMarkerOf } from '../shared/session.js';

/** Pure local-journal inspection: no ChatGPT fetch, tab enumeration, writes or
 * content logging. The existing continuation WAL remains the sole commit gate.
 *
 * Conflicting destination identities in one journal batch are not a tie to be
 * broken by first-seen order. They are an unresolved proof conflict.
 */
export function uniqueLocalResumeEvidence(rows: ReadonlyArray<{
  kind: string; messageId?: string | null; text?: string | null
}>): { candidates: Array<{ token: string; messageId: string; text: string }>; ambiguous: string[] } {
  const byToken = new Map<string, { messageId: string; text: string }>();
  const ambiguous = new Set<string>();
  for (const row of rows) {
    if (row.kind !== 'user_message' || !row.messageId || !row.text) continue;
    const marker = continuationMarkerOf(row.text);
    if (marker?.kind !== 'RESUME') continue;
    const prior = byToken.get(marker.token);
    if (prior && (prior.messageId !== row.messageId || prior.text !== row.text)) {
      ambiguous.add(marker.token);
      continue;
    }
    if (!prior) byToken.set(marker.token, { messageId: row.messageId, text: row.text });
  }
  return {
    candidates: [...byToken].filter(([token]) => !ambiguous.has(token))
      .map(([token, row]) => ({ token, messageId: row.messageId, text: row.text })),
    ambiguous: [...ambiguous]
  };
}
