import type { SessionSummary } from '../shared/session.js';

export type CompanyChatLinkEligibility = 'eligible' | 'ended-without-conversation' | 'unavailable';

/** A provisional new seat chat can suspend a grant before it has a conversation. */
export function companyChatSourceEligible(
  session: Pick<SessionSummary, 'archivedAt' | 'origin'> | null
): boolean {
  return !!session && !session.archivedAt &&
    session.origin?.kind !== 'worker' && session.origin?.kind !== 'helper';
}

/** One eligibility decision for the CEO modal and the serialized Company write.
 * endedAt means the local session/tab closed, not that its current ChatGPT
 * conversation disappeared. It must not revoke CEO's ability to link that chat. */
export function companyChatLinkEligibility(
  session: Pick<SessionSummary, 'conversationId' | 'archivedAt' | 'endedAt' | 'origin'> | null
): CompanyChatLinkEligibility {
  if (!session || !companyChatSourceEligible(session)) return 'unavailable';
  if (!session.conversationId)
    return typeof session.endedAt === 'number' ? 'ended-without-conversation' : 'unavailable';
  return 'eligible';
}
