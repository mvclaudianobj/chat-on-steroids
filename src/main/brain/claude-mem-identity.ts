import { isApiConversationId } from '../../shared/api-chat.js';

/** Exact local owner identity used to fence slot-scoped claude-mem recall across awaits. */
export type ClaudeMemSessionIdentity = {
  id: string;
  conversationId: string | null;
  slot?: 1 | 2 | 3;
  slotAuthorityEpoch?: string;
} | null;

export function sameClaudeMemSessionIdentity(left: ClaudeMemSessionIdentity, right: ClaudeMemSessionIdentity): boolean {
  if (!left || !right) return left === right;
  return left.id === right.id && left.conversationId === right.conversationId &&
    left.slot === right.slot && left.slotAuthorityEpoch === right.slotAuthorityEpoch;
}

/** Chat Marks' native browser decision route accepts only a linked ChatGPT conversation. */
export function isChatGptBrowserConversationId(id: unknown): id is string {
  return typeof id === 'string' && !isApiConversationId(id) && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
}
