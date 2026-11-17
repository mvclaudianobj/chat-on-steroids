/** Pure, fail-closed conversion of one native approval's structured tool identity. */
import { literalApprovalCommand } from './approval-command-prefix.js';
import type { ApprovalCardFacts } from './approval-wait.js';

const name = /^[a-z][a-z0-9_.-]{0,79}$/;
export interface ApprovalGrantKind { connector: string; tool: string; action: string }

/** Descriptions, headings, translated labels and Tool: text are NEVER identity. */
export function cardApprovalKind(card: ApprovalCardFacts): ApprovalGrantKind | null {
  // Reusable consent keys off provider-owned structured props attached to this
  // native request. A saved CEO choice can therefore match an incomplete
  // display card, but prose and a request ID alone never establish its action.
  if (!card.nativeRequestId || !card.structuredTool) return null;
  const { connector, tool, command } = card.structuredTool;
  const connectorName = connector.trim().toLowerCase();
  const toolName = tool.trim().toLowerCase();
  if (!name.test(connectorName) || !name.test(toolName)) return null;
  let action = (card.structuredTool.action ?? '').trim().replace(/\s+/g,'-').toLowerCase();
  if (['exec_command','command_exec','remote_exec'].includes(toolName) && !command) return null;
  if (command !== undefined) {
    const literal = literalApprovalCommand(command);
    if (!literal) return null;
    const words = /^([a-z][a-z0-9_.-]{0,38})(?:\s+([a-z][a-z0-9_.-]{0,38}))?/i.exec(literal);
    const derived = words ? `${words[1]}${words[2] ? `-${words[2]}` : ''}`.toLowerCase() : '';
    if (action && action !== derived) return null;
    action = derived;
  }
  if (!name.test(action)) return null;
  return { connector:connectorName,tool:toolName,action };
}
