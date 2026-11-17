import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const sessions = vi.hoisted(() => ({
  conversationChanged: new Set<string>(), archived: new Set<string>(),
  ended: new Set<string>(), withoutConversation: new Set<string>(), workers: new Set<string>()
}));
vi.mock('../src/main/session/store.js', () => ({
  getSession: async (id: string) => ({ id,
    conversationId: sessions.withoutConversation.has(id) ? null :
      sessions.conversationChanged.has(id) ? 'other-chat' : id,
    archivedAt: sessions.archived.has(id) ? 12 : null,
    endedAt: sessions.ended.has(id) ? 99 : null,
    origin: sessions.workers.has(id) ? { kind: 'worker' } : null })
}));
import { getCompany, initCompanyStore, mutateCompany, resetCompanyStoreForTests } from '../src/main/company-store.js';

let root: string;
const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';
const snapshot = (state: Awaited<ReturnType<typeof getCompany>>) => JSON.stringify({
  chatBindings: state.chatBindings, confirmedChatBindings: state.confirmedChatBindings
});
const bind = async (operation: 'link' | 'unlink', principal: string, sessionId: string,
  state?: Awaited<ReturnType<typeof getCompany>>) =>
  mutateCompany('chatLinkMenu', { operation, principal, sessionId, conversationId: sessionId,
    expected: snapshot(state ?? await getCompany()), confirmedAt: Date.now() - 10 });

beforeEach(async () => {
  sessions.conversationChanged.clear(); sessions.archived.clear();
  sessions.ended.clear(); sessions.withoutConversation.clear(); sessions.workers.clear();
  root = await fs.mkdtemp(path.join(tmpdir(), 'marks-chat-link-')); initCompanyStore(root);
});
afterEach(async () => { resetCompanyStoreForTests(); await fs.rm(root, { recursive: true, force: true }); });

describe('atomic CEO chat binding mutation', () => {
  it('binds a locally ended Jarvis session with the same active ChatGPT conversation', async () => {
    sessions.ended.add(a);
    await bind('link', 'marks1', a);
    expect((await getCompany()).confirmedChatBindings.marks1).toMatchObject({
      sessionId: a, conversationId: a, confirmedBy: 'ceo'
    });
  });
  it('rejects a locally ended session without a current conversation', async () => {
    sessions.ended.add(a); sessions.withoutConversation.add(a);
    await expect(bind('link', 'marks1', a)).rejects.toThrow('Chat changed');
    expect((await getCompany()).confirmedChatBindings.marks1).toBeUndefined();
  });
  it('writes a confirmed seat with CEO identity and durable audit, then unlinks', async () => {
    await bind('link', 'marks2', a);
    expect((await getCompany()).confirmedChatBindings.marks2).toMatchObject({
      sessionId: a, conversationId: a, confirmedBy: 'ceo'
    });
    expect((await getCompany()).activities[0]).toMatchObject({ actor: 'ceo', kind: 'company' });
    resetCompanyStoreForTests(); initCompanyStore(root);
    expect((await getCompany()).confirmedChatBindings.marks2?.sessionId).toBe(a);
    await bind('unlink', 'marks2', a);
    expect((await getCompany()).confirmedChatBindings.marks2).toBeUndefined();
  });
  it('replaces only selected role occupant without deleting the other roles or seat', async () => {
    await bind('link', 'marks1', a);
    await bind('link', 'marks-coo', a);
    await bind('link', 'marks-cto', a);
    await bind('link', 'marks-coo', b);
    const company = await getCompany();
    expect(company.chatBindings['marks-coo']).toBe(b);
    expect(company.chatBindings['marks-cto']).toBe(a);
    expect(company.confirmedChatBindings.marks1?.sessionId).toBe(a);
  });
  it('rejects stale replacement evidence and second confirmed employee seat', async () => {
    const before = await getCompany();
    await bind('link', 'marks1', a);
    await expect(bind('link', 'marks2', b, before)).rejects.toThrow('changed');
    await expect(bind('link', 'marks2', a)).rejects.toThrow('already belongs to seat');
    expect((await getCompany()).confirmedChatBindings.marks2).toBeUndefined();
  });
  it('refuses to persist an archived or rebound session even with a matching Company snapshot', async () => {
    sessions.conversationChanged.add(a);
    await expect(bind('link', 'marks1', a)).rejects.toThrow('Chat changed');
    sessions.conversationChanged.delete(a);
    sessions.archived.add(a);
    await expect(bind('link', 'marks1', a)).rejects.toThrow('Chat changed');
    expect((await getCompany()).confirmedChatBindings.marks1).toBeUndefined();
  });
  it('applies the same eligibility to legacy internal bindings and exact seat confirmations', async () => {
    sessions.ended.add(a);
    await mutateCompany('bindChat', { principal: 'marks-coo', sessionId: a });
    expect((await getCompany()).chatBindings['marks-coo']).toBe(a);
    sessions.workers.add(b);
    await expect(mutateCompany('bindChat', { principal: 'marks-cto', sessionId: b }))
      .rejects.toThrow('Chat changed');
    await expect(mutateCompany('confirmChatBindings', { entries: [
      { seat: 'marks2', sessionId: b, conversationId: b }
    ] })).rejects.toThrow('Chat changed');
    sessions.workers.delete(b);
    sessions.conversationChanged.add(b);
    await expect(mutateCompany('confirmChatBindings', { entries: [
      { seat: 'marks2', sessionId: b, conversationId: b }
    ] })).rejects.toThrow('Chat changed');
    sessions.conversationChanged.delete(b);
    await mutateCompany('confirmChatBindings', { entries: [
      { seat: 'marks2', sessionId: b, conversationId: b }
    ] });
    expect((await getCompany()).confirmedChatBindings.marks2?.conversationId).toBe(b);
  });
});
