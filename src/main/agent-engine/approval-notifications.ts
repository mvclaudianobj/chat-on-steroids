/** CLI permission notice source. The live ApprovalGate remains the only answer owner. */
import type { ApiChatPendingApproval } from '../../shared/api-chat.js';
import type { ApprovalGate } from './approval.js';

type CliEngine = 'codex' | 'claude';
type Notice = (sessionId: string, engine: CliEngine, approval: ApiChatPendingApproval) => void;
const observed = new Map<string, { gate: ApprovalGate; seen: Set<string> }>();
let notifier: Notice | null = null;

export function setCliApprovalNotifier(callback: Notice | null): void { notifier = callback; }

/** Invoked from the gate's existing onChange callback. Automatic approvals settle
 * in the following microtask; the next event-loop tick rechecks their exact id.
 */
export function cliApprovalGateChanged(sessionId: string, engine: CliEngine, gate: ApprovalGate): void {
  const live = gate.pending();
  if (!live.length) {
    if (observed.get(sessionId)?.gate === gate) observed.delete(sessionId);
    return;
  }
  let state = observed.get(sessionId);
  if (!state || state.gate !== gate) {
    state = { gate, seen: new Set() };
    observed.set(sessionId, state);
  }
  for (const approval of live) {
    if (state.seen.has(approval.approvalId)) continue;
    state.seen.add(approval.approvalId);
    setImmediate(() => {
      if (observed.get(sessionId)?.gate !== gate || !gate.has(approval.approvalId)) return;
      try { notifier?.(sessionId, engine, approval); }
      catch { /* A notice must never change the permission result. */ }
    });
  }
}

/** Notification Center's liveness probe. CLI ids cannot be interpreted as web cards. */
export function cliApprovalPending(conversationId: string, approvalId: string): boolean {
  if (!conversationId.startsWith('cli:')) return false;
  const sessionId = conversationId.slice(4);
  return observed.get(sessionId)?.gate.has(approvalId) ?? false;
}

export function resetCliApprovalNotifierForTests(): void {
  observed.clear();
  notifier = null;
}
