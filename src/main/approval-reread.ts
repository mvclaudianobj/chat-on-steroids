/** A presentation-only request to reread an exact ChatGPT approval card.
 * The browser is the only place that can inspect its DOM. Nothing here issues,
 * claims or settles approval answers, and no card id can be replaced by a retry. */
import { randomUUID } from 'node:crypto';

export type ApprovalRereadResult = {
  state: 'updated' | 'incomplete' | 'no_tab' | 'changed' | 'timeout';
  attemptedAt: number;
  reason?: 'content_incomplete' | 'allow_disabled' | 'native_identity_missing';
};

type Card = { id: string; complete?: boolean; allow?: boolean; nativeRequestId?: string | null };
type Pending = {
  cardId: string; nonce: string; attemptedAt: number; offered: boolean;
  timer: ReturnType<typeof setTimeout>;
  finish: (result: ApprovalRereadResult) => void;
  result: Promise<ApprovalRereadResult>;
};
const pending = new Map<string, Pending>();
const ID = /^[a-z0-9-]{8,64}$/i;
export const APPROVAL_REREAD_TIMEOUT_MS = 5_000;

/** While a human explicitly rereads, observation itself may not spend any
 * remembered auto-approval grant. Subsequent ordinary polls use their policy. */
export function approvalRereadActive(conversationId: string): boolean {
  return pending.has(conversationId);
}

export function requestApprovalReread(conversationId: string, cardId: string,
  tabOpen: () => boolean, wake: (id: string) => void): Promise<ApprovalRereadResult> {
  const attemptedAt = Date.now();
  if (!ID.test(conversationId) || !ID.test(cardId)) return Promise.resolve({ state: 'changed', attemptedAt });
  if (!tabOpen()) return Promise.resolve({ state: 'no_tab', attemptedAt });
  const prior = pending.get(conversationId);
  if (prior) return prior.cardId === cardId ? prior.result : Promise.resolve({ state: 'changed', attemptedAt });
  let resolve!: (result: ApprovalRereadResult) => void;
  const result = new Promise<ApprovalRereadResult>(done => { resolve = done; });
  const nonce = randomUUID();
  const finish = (outcome: ApprovalRereadResult) => {
    const current = pending.get(conversationId);
    if (current?.nonce !== nonce) return;
    clearTimeout(current.timer);
    pending.delete(conversationId);
    resolve(outcome);
  };
  const timer = setTimeout(() => finish({ state: 'timeout', attemptedAt }), APPROVAL_REREAD_TIMEOUT_MS);
  timer.unref?.();
  pending.set(conversationId, { cardId, nonce, attemptedAt, offered: false, timer, finish, result });
  try { wake(conversationId); }
  catch { finish({ state: 'timeout', attemptedAt }); }
  return result;
}

/** Offered only to an authenticated /activity poll that reports this exact card. */
export function offerApprovalReread(conversationId: string, observedIds: readonly string[]):
  { cardId: string; nonce: string } | null {
  const request = pending.get(conversationId);
  if (!request || request.offered || !observedIds.includes(request.cardId)) return null;
  request.offered = true;
  return { cardId: request.cardId, nonce: request.nonce };
}

/** A second DOM scan must arrive through /activity with the nonce of the offer.
 * A cached renderer read or an ordinary /activity poll cannot complete it. */
export function completeApprovalReread(conversationId: string, nonce: string | null,
  cards: readonly Card[]): boolean {
  const request = pending.get(conversationId);
  if (!request || !request.offered || !nonce || request.nonce !== nonce) return false;
  const card = cards.find(item => item.id === request.cardId);
  if (!card) request.finish({ state: 'changed', attemptedAt: request.attemptedAt });
  // A fully read card can legitimately have Allow disabled by ChatGPT. That
  // is an UPDATED card, not an incomplete read or a new permission grant.
  else if (card.complete)
    request.finish({ state: 'updated', attemptedAt: request.attemptedAt });
  else request.finish({ state: 'incomplete', attemptedAt: request.attemptedAt,
    reason: 'content_incomplete' });
  return true;
}

export function resetApprovalRereadsForTests(): void {
  for (const request of pending.values()) {
    clearTimeout(request.timer);
    request.finish({ state: 'timeout', attemptedAt: request.attemptedAt });
  }
  pending.clear();
}
