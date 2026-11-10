/** Resolve a Brain employee scope only from the Company's explicit, persisted binding. */
import { getCompany, companyAuthoritySnapshot } from '../company-store.js';
import { getSession } from '../session/store.js';
import { brainAgentScope } from './store.js';
import type { AgentMemoryKind } from './store.js';

type Company = Awaited<ReturnType<typeof getCompany>>;
function boundAgent(company: Company, sessionId: string, conversationId: string): string | null {
  if (company.demo) return null;
  const matches = new Set<string>();
  for (const [seat, binding] of Object.entries(company.confirmedChatBindings)) {
    if (binding.sessionId === sessionId && binding.conversationId === conversationId && binding.confirmedBy === 'ceo')
      matches.add(brainAgentScope(seat).slice('agent:'.length));
  }
  for (const role of company.company.roles) {
    if (company.chatBindings[role] === sessionId)
      matches.add(brainAgentScope(role).slice('agent:'.length));
  }
  // One principal per chat. Conflicting seat/role bindings must never pick a winner.
  return matches.size === 1 ? [...matches][0]! : null;
}

/** A chat title, inferred seat or worker label does not authorize an employee memory scope. */
export async function brainAgentForChat(sessionId: string, conversationId: string): Promise<string | null> {
  const [session, company] = await Promise.all([getSession(sessionId), getCompany()]);
  if (!session || session.conversationId !== conversationId) return null;
  return boundAgent(company, sessionId, conversationId);
}

/** Called at the synchronous SQLite write boundary; a revoked Company binding cannot race a queued write. */
export function assertBrainAgentOwner(name: string, sessionId: string, conversationId: string): void {
  const authority = companyAuthoritySnapshot()?.snapshot;
  if (!authority || authority.demo) throw new Error('Agent memory ownership unavailable');
  if (boundAgent(authority, sessionId, conversationId) === brainAgentScope(name).slice('agent:'.length)) return;
  throw new Error('Agent memory ownership changed');
}

export function brainAgentKind(tags: readonly string[]): AgentMemoryKind {
  for (const kind of ['profile', 'front', 'decision', 'sha', 'next-step', 'chat'] as const)
    if (tags.includes(kind)) return kind;
  return 'decision';
}
