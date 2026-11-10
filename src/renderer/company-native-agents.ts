import type { CompanySnapshot } from '../shared/company.js';

/** Native workers are scoped only by a persisted CEO-confirmed chat binding. */
export function nativeCompanySeatSession(snapshot: CompanySnapshot | null, seat: string): string | null {
  if (!snapshot || snapshot.demo || !snapshot.company.seats.includes(seat)) return null;
  const binding = snapshot.confirmedChatBindings?.[seat];
  return binding?.sessionId && binding.conversationId ? binding.sessionId : null;
}
