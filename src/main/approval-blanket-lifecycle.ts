import { revokeApprovalBlanketForChat, revokeApprovalBlanketForTurn } from './approval-blanket.js';
import { onCommittedTurnEnd, onSessionEnded, onSessionReopening, onSessionRebound } from './session/store.js';

/** Register security observers in one place so application and regression tests use the same callbacks. */
export function installApprovalBlanketLifecycle(): () => void {
  const disposers = [
    onCommittedTurnEnd(async (sessionId, conversationId, event) => {
      if (conversationId && event.turnId) await revokeApprovalBlanketForTurn(sessionId, conversationId, event.turnId);
    }),
    onSessionEnded(async (sessionId, conversationId) => {
      if (conversationId) await revokeApprovalBlanketForChat(sessionId, conversationId);
    }),
    onSessionReopening(async (sessionId, conversationId) => {
      if (conversationId) await revokeApprovalBlanketForChat(sessionId, conversationId);
    }),
    onSessionRebound(async (sessionId, fromConversationId) => {
      if (fromConversationId) await revokeApprovalBlanketForChat(sessionId, fromConversationId);
    })
  ];
  return () => { for (const dispose of disposers) dispose(); };
}
