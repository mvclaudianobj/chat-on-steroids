import { describe, expect, it } from 'vitest';
import { companyChatTitles, leaderTitle, seatTitle } from '../src/shared/seat-title.js';
import { emptyCompany } from '../src/shared/company.js';

const binding = (sessionId: string) => ({ sessionId, conversationId: `c-${sessionId}`, confirmedBy: 'ceo' as const, confirmedAt: 1 });

describe('Company chat title pattern', () => {
  it('writes leaders as [*role] and seats as [marksN] or their alias', () => {
    expect(leaderTitle('marks-coo')).toBe('[*coo]');
    expect(leaderTitle('marks-cto')).toBe('[*cto]');
    expect(leaderTitle('marks1')).toBeNull();
    expect(seatTitle('marks1')).toBe('[marks1]');
    expect(seatTitle('marks1', 'Ana')).toBe('[Ana]');
    expect(seatTitle('marks1', '  [A]na‮ ')).toBe('[Ana]');
    expect(seatTitle('marks1', '[]')).toBe('[marks1]');
  });

  it('derives the wanted title of each bound session, a leader over a seat', () => {
    const company = emptyCompany();
    company.confirmedChatBindings = { marks1: binding('s1'), marks2: binding('s2'), marks3: binding('s3') };
    company.company.seatAliases = { marks2: 'Bia' };
    company.chatBindings = { 'marks-coo': 's0', 'marks-cto': 's3', marks4: 's9' };
    const titles = companyChatTitles(company);
    expect(Object.fromEntries(titles)).toEqual({ s0: '[*coo]', s1: '[marks1]', s2: '[Bia]', s3: '[*cto]' });
  });

  it('labels nothing in the demo Company or for an unconfigured seat', () => {
    const company = emptyCompany();
    company.confirmedChatBindings = { marks9: binding('s9') };
    expect(companyChatTitles(company).size).toBe(0);
    company.confirmedChatBindings = { marks1: binding('s1') };
    company.demo = true;
    expect(companyChatTitles(company).size).toBe(0);
  });
});
