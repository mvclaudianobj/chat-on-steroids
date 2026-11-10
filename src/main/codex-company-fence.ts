import { getCompany } from './company-store.js';
import { getSession } from './session/store.js';
import type { CompanySnapshot } from '../shared/company.js';

export function companyOwnsCodexIdentity(company: CompanySnapshot, sessionId: string, conversationId: string | null): boolean {
  if (company.demo) return false;
  return Object.values(company.chatBindings).includes(sessionId) ||
    Object.values(company.confirmedChatBindings).some(binding => binding.sessionId === sessionId) ||
    company.requests.some(request => request.live?.sessionId === sessionId || (!!conversationId && request.execution?.conversationId === conversationId)) ||
    (company.delegation.mode === 'delegated' && !!conversationId && company.delegation.binding?.conversationId === conversationId);
}

/** Fail closed when durable Company identity claims a Codex chat. */
export async function isCompanyOwnedCodexChat(sessionId: string, conversationId?: string | null): Promise<boolean> {
  try {
    const [company, session] = await Promise.all([getCompany(), getSession(sessionId)]);
    const conversation = conversationId ?? session?.conversationId ?? null;
    if (session?.origin?.kind === 'worker' || session?.origin?.kind === 'helper') return true;
    return companyOwnsCodexIdentity(company, sessionId, conversation);
  } catch {
    // A missing/unreadable Company ledger cannot authorize expanded filesystem access.
    return true;
  }
}
