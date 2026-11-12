/**
 * The timeline row for a chat whose ChatGPT page waits on ChatGPT's own tool approval card.
 *
 * The main process writes the row in English; the renderer recognizes exactly these texts and
 * shows them in the interface language, with a button that opens the chat's page while it waits.
 */
export const APPROVAL_PROGRESS_PREFIX = 'approval-wait:';

export const APPROVAL_WAITING_TEXT =
  'ChatGPT is waiting for you to allow or deny a tool call in this chat. Nothing continues until you answer it there.';

export const APPROVAL_ANSWERED_TEXT = 'The tool approval ChatGPT asked for in this chat was answered.';

/** A past repair decision; the approval row alone owns the current waiting state. */
export const APPROVAL_REPAIR_DEFERRED_TEXT = 'Reload was deferred because ChatGPT showed a tool approval card.';

export const APPROVAL_TEXTS = [APPROVAL_WAITING_TEXT, APPROVAL_ANSWERED_TEXT] as const;

/** ChatGPT's approval card as the app shows it, with the last answer the person gave there. */
export interface ApprovalCardView {
  /** Main-process veto: open the original ChatGPT card; no app/auto Allow. */
  suspicious?: boolean;
  suspiciousReason?: string;
  /** Index of the visible line matching a retained risk rule, for text-only emphasis. */
  suspiciousLine?: number;
  route?: 'ceo' | 'held' | 'coo-auto-approve' | 'none' | 'pending';
  heldReason?: string;
  firstSeenAt?: number;
  /** Exact card already had a human Allow: never present a second Allow after UI remount. */
  humanConsentFiled?: boolean;
  id: string;
  lines: string[];
  allow: boolean;
  /** Page-supplied complete, bounded raw words; never render or persist without redaction. */
  raw?: string;
  complete?: boolean;
  /** Human Allow already filed for this unresolved consent episode. */
  awaitingConfirmation?: boolean;
  answer: { choice: 'allow' | 'deny'; outcome: 'clicked' | 'dismissed' | 'not_confirmed' | 'card_changed' | 'unavailable' | 'already_pressed' | 'expired' | null } | null;
  /** Approve-until-confirmed progress: the same approval is being re-applied to an identical card. */
  retry?: { attempt: number; max: number; state: 'retrying' | 'confirmed' | 'failed' };
}

/** A CEO/held notice target projected from the existing approval wait ledger. */
export interface ApprovalNoticeChat { conversationId: string; sessionId: string; cardId: string | null }

/** A click acknowledgement is not a host acceptance receipt. Keep watching that card. */
export function hostApprovalAttemptFailed(view: ApprovalCardView | null): boolean {
  return view?.answer?.outcome === 'not_confirmed' || view?.answer?.outcome === 'card_changed' || view?.answer?.outcome === 'unavailable' || view?.answer?.outcome === 'already_pressed'
    || view?.answer?.outcome === 'expired';
}
