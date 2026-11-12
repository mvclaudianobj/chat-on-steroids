import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RESUME_SEAT_NATIVE_PROOF } from '../src/main/resume-seat-transfer-proof.js';

const state = vi.hoisted(() => ({ archivedA: false, wrongB: false, changedProject: false }));
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const CHAT_A = 'chat-original-a';
const CHAT_B = 'chat-rescued-b';
vi.mock('../src/main/session/store.js', () => ({
  getSession: async (id: string) => id === A
    ? { id, conversationId: CHAT_A, projectId: 'project-1', archivedAt: state.archivedA ? 12 : null, origin: null }
    : id === B
      ? { id, conversationId: state.wrongB ? 'foreign-b' : CHAT_B,
          projectId: state.changedProject ? 'project-2' : 'project-1', archivedAt: null, origin: null }
      : null
}));
const { initCompanyStore, resetCompanyStoreForTests, mutateCompany, getCompany } =
  await import('../src/main/company-store.js');
let folder: string;
const expected = (company: Awaited<ReturnType<typeof getCompany>>) =>
  JSON.stringify({ chatBindings: company.chatBindings, confirmedChatBindings: company.confirmedChatBindings });
const payload = async (operation: 'transfer' | 'undo', nativeProof: unknown = RESUME_SEAT_NATIVE_PROOF) => ({
  nativeProof, operation, token: 'failed-resume-token', inputId: B,
  principal: 'marks2', principals: ['marks2'], answerMessageId: 'first-answer-B',
  sourceSessionId: A, sourceConversationId: CHAT_A,
  destinationSessionId: B, destinationConversationId: CHAT_B,
  expectedCompany: expected(await getCompany())
});
beforeEach(async () => {
  folder = await fs.mkdtemp(path.join(tmpdir(), 'marks-rescue-seat-store-'));
  initCompanyStore(folder); state.archivedA = false; state.wrongB = false; state.changedProject = false;
  await mutateCompany('confirmChatBindings', { entries: [{ seat: 'marks2', sessionId: A, conversationId: CHAT_A }],
    confirmedAt: 101 });
});
afterEach(async () => { resetCompanyStoreForTests(); await fs.rm(folder, { recursive: true, force: true }); });

describe('native-only rescue seat grant CAS', () => {
  it('rejects ordinary API/agent payloads lacking a private native proof', async () => {
    await expect(mutateCompany('resumeFallbackSeatTransfer', await payload('transfer', null)))
      .rejects.toThrow('Private native CEO confirmation required');
    expect((await getCompany()).confirmedChatBindings.marks2?.sessionId).toBe(A);
  });
  it('moves only exact A to B, preserves the confirmed grant and writes an audit', async () => {
    const old = (await getCompany()).confirmedChatBindings.marks2!;
    const before = await getCompany();
    const after = await mutateCompany('resumeFallbackSeatTransfer', await payload('transfer'));
    expect(after.confirmedChatBindings.marks2).toEqual({
      ...old, sessionId: B, conversationId: CHAT_B
    });
    expect(after.company.roleAssignments).toEqual(before.company.roleAssignments);
    expect(after.chatBindings).toEqual(before.chatBindings);
    expect(after.activities[0]).toMatchObject({ actor: 'ceo', kind: 'company' });
    expect(after.activities[0]?.message).toContain('first-answer-B');
    expect(after.cooHostApproval.epoch).toBe(before.cooHostApproval.epoch + 1);
    resetCompanyStoreForTests(); initCompanyStore(folder);
    expect((await getCompany()).confirmedChatBindings.marks2).toEqual({
      ...old, sessionId: B, conversationId: CHAT_B
    });
    const restored = await mutateCompany('resumeFallbackSeatTransfer', await payload('undo'));
    expect(restored.confirmedChatBindings.marks2).toEqual(old);
  });
  it('moves a role chat instead of creating a seat grant, and reverses it', async () => {
    await mutateCompany('revokeConfirmedChatBinding', { seat: 'marks2' });
    await mutateCompany('bindChat', { principal: 'marks-coo', sessionId: A });
    const before = await getCompany();
    const role = { ...await payload('transfer'), principal: 'marks-coo', principals: ['marks-coo'],
      expectedCompany: expected(before) };
    const after = await mutateCompany('resumeFallbackSeatTransfer', role);
    expect(after.chatBindings['marks-coo']).toBe(B);
    expect(after.confirmedChatBindings).toEqual(before.confirmedChatBindings);
    expect(after.delegation).toEqual(before.delegation);
    const restored = await mutateCompany('resumeFallbackSeatTransfer', {
      ...role, operation: 'undo', expectedCompany: expected(after)
    });
    expect(restored.chatBindings['marks-coo']).toBe(A);
    expect(restored.confirmedChatBindings).toEqual(before.confirmedChatBindings);
  });
  it('moves a co-located employee seat and COO role together without granting anything new', async () => {
    await mutateCompany('bindChat', { principal: 'marks-coo', sessionId: A });
    const before = await getCompany();
    const consent = { ...await payload('transfer'), principal: 'marks-coo, marks2',
      principals: ['marks-coo', 'marks2'], expectedCompany: expected(before) };
    const moved = await mutateCompany('resumeFallbackSeatTransfer', consent);
    expect(moved.confirmedChatBindings.marks2).toEqual({
      ...before.confirmedChatBindings.marks2!, sessionId: B, conversationId: CHAT_B
    });
    expect(moved.chatBindings['marks-coo']).toBe(B);
    expect(moved.activities[0]?.actor).toBe('ceo');
    const undone = await mutateCompany('resumeFallbackSeatTransfer', {
      ...consent, operation: 'undo', expectedCompany: expected(moved)
    });
    expect(undone.chatBindings['marks-coo']).toBe(A);
    expect(undone.confirmedChatBindings.marks2).toEqual(before.confirmedChatBindings.marks2);
  });
  it('refuses changed B, stale Company snapshots, archived A and conflicts', async () => {
    const stale = await payload('transfer');
    await mutateCompany('displayAlias', { principal: 'marks2', alias: 'Edith' });
    state.wrongB = true;
    await expect(mutateCompany('resumeFallbackSeatTransfer', stale)).rejects.toThrow(/exact rescue A\/B pair/);
    state.wrongB = false;
    await expect(mutateCompany('resumeFallbackSeatTransfer', { ...stale,
      expectedCompany: JSON.stringify({ chatBindings: {}, confirmedChatBindings: {} }) }))
      .rejects.toThrow(/changed during confirmation/);
    state.archivedA = true;
    await expect(mutateCompany('resumeFallbackSeatTransfer', await payload('transfer')))
      .rejects.toThrow(/exact rescue A\/B pair/);
    expect((await getCompany()).confirmedChatBindings.marks2?.sessionId).toBe(A);
  });
});
