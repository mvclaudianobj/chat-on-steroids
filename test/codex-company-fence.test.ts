import { describe, expect, it } from 'vitest';
import { companyOwnsCodexIdentity } from '../src/main/codex-company-fence.js';
import { emptyCompany } from '../src/shared/company.js';

describe('Codex Company ownership fence', () => {
  it('blocks a role-bound chat even before a seat confirmation exists', () => {
    const company = emptyCompany();
    company.chatBindings['marks-coo'] = 'session-coo';
    expect(company.confirmedChatBindings).toEqual({});
    expect(companyOwnsCodexIdentity(company, 'session-coo', 'cosapi-coo')).toBe(true);
  });

  it('blocks the exact confirmed session binding and live Company project session', () => {
    const company = emptyCompany();
    company.confirmedChatBindings.marks1 = {
      sessionId: 'session-seat-1', conversationId: 'cosapi-seat-1', confirmedBy: 'ceo', confirmedAt: 1
    };
    expect(companyOwnsCodexIdentity(company, 'session-seat-1', 'cosapi-seat-1')).toBe(true);
    company.requests.push({
      id: '00000000-0000-4000-8000-000000000001', title: 'project task', project: 'Company project', origin: 'marks-coo',
      owner: 'marks-coo', seat: 'marks1', engine: 'codex', model: 'test', acceptance: 'done', tokenBudget: 0, timeBudgetMinutes: 0,
      tokensUsed: 0, minutesUsed: 0, dueAt: null, status: 'working', raci: { responsible: 'marks1', accountable: 'ceo', consulted: [], informed: [] },
      live: { sessionId: 'session-project', sourceKey: 'test', delegatedBy: 'marks-coo' }, history: [], createdAt: 1, updatedAt: 1
    } as typeof company.requests[number]);
    expect(companyOwnsCodexIdentity(company, 'session-project', 'cosapi-project')).toBe(true);
  });
});
