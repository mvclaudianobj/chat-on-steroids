/** Shared, conservative seat projection for Board, Office and RPG.
 * Local assignments are workflow records, not proof of an active worker.
 * A broker observation proves only what that broker reported: its external
 * identity must still be attested independently before any privileged grant. */
import type { CompanyObservabilityView } from '../main/company-observability.js';
import type { CompanySnapshot } from '../shared/company.js';
export type CompanyVisibleSeatState = CompanyObservabilityView['seats'][number]['state'];
export function companyLiveSeatState(view: CompanyObservabilityView | null, seat: string, demo: boolean, now = Date.now()):
  { state: CompanyVisibleSeatState; source: string } {
  const unknown = { state: 'unverified' as const, source: 'unverified' };
  if (!view || demo || view.demo || !Number.isFinite(view.at) || view.at > now + 5000 || now - view.at > 90_000) return unknown;
  const row = view.seats.find(item => item.seat === seat);
  if (!row || row.error) return unknown;
  if (row.state === 'working' || row.state === 'shell-wait' || row.state === 'approval-wait') {
    if (!['broker','session'].includes(row.source) || row.observedAt === null || row.observedAt > now + 5000 || now - row.observedAt > 90_000) return unknown;
  }
  if (row.state === 'meeting-present' && row.source !== 'meeting') return unknown;
  if (row.state === 'available-confirmed' && !['company','session'].includes(row.source)) return unknown;
  if (['needs-ceo', 'review'].includes(row.state) && !['company','session'].includes(row.source)) return unknown;
  return { state: row.state, source: row.source };
}

export type CompanySeatBindingStatus = 'confirmed' | 'pending' | 'none';
type BindingView = Pick<CompanySnapshot, 'demo' | 'company' | 'confirmedChatBindings' | 'suggestedChatBindings'>;
/**
 * Whether the COO may answer cards in a seat's current chat, as companyApprovalOwner decides it:
 * the CEO confirmed this exact session. A new suggestion for the seat suspends the old confirmation,
 * so it reads "to confirm" again. A title alone never makes a seat confirmed.
 */
export function companySeatBindingStatus(snapshot: BindingView, seat: string): CompanySeatBindingStatus {
  const suggested = snapshot.suggestedChatBindings?.[seat];
  if (!suggested) return 'none';
  return snapshot.confirmedChatBindings?.[seat]?.sessionId === suggested.sessionId ? 'confirmed' : 'pending';
}
/** The seats whose suggested chat still needs the CEO, with the exact pair the confirmation sends. */
export function companyPendingChatBindings(snapshot: BindingView): Array<{ seat: string; sessionId: string; conversationId: string }> {
  if (snapshot.demo) return [];
  return snapshot.company.seats.flatMap(seat => {
    const suggested = snapshot.suggestedChatBindings?.[seat];
    return suggested && companySeatBindingStatus(snapshot, seat) === 'pending'
      ? [{ seat, sessionId: suggested.sessionId, conversationId: suggested.conversationId }] : [];
  });
}
