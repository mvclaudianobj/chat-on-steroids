import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const COMPANY = '436fdcf5-1234-4234-8234-123456789abc';
const OTHER = '536fdcf5-1234-4234-8234-123456789abc';
const CHAT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const state = vi.hoisted(() => ({ project: '436fdcf5-1234-4234-8234-123456789abc' as string | null,
  conversation: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', projectExists: true, ended: false }));
vi.mock('../src/main/projects.js', () => ({
  listProjects: vi.fn(async () => state.projectExists ? [{ id: '436fdcf5-1234-4234-8234-123456789abc', name: 'Empresa', path: '/synthetic', createdAt: 1 }] : [])
}));
vi.mock('../src/main/session/store.js', () => ({
  onSessionSlotAuthorityChanged: vi.fn(() => () => undefined),
  findSessionByConversation: vi.fn(async (conversation: string) => conversation === state.conversation
    ? { id: 'session-1', conversationId: conversation, projectId: state.project, endedAt: state.ended ? 1 : null } : null),
  peekSessionApprovalIdentity: vi.fn(() => ({ conversationId: state.conversation, projectId: state.project,
    turnId: 'turn-1', ended: state.ended })),
  indexedSessions: vi.fn(async () => [])
}));
import {
  approvalBlanketFor, authorizeApprovalBlanketOnce, companyApprovalBlankets, grantCompanyProjectBlanket,
  initApprovalBlanket, resetApprovalBlanketForTests, revokeCompanyApprovalBlanket
} from '../src/main/approval-blanket.js';
const ROUTINE_CARD = ['Chat Marks Core (marcos)', 'Permitir que o ChatGPT use Chat Marks Core (marcos)?',
  'Executa um comando local somente para inspecionar o estado e o histórico do repositório.'];
const identity = { sessionId: 'session-1', conversationId: CHAT, turnId: 'turn-1', runId: null };
let dir = '';
const begin = async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'approval-project-')); initApprovalBlanket(dir); };
afterEach(async () => {
  resetApprovalBlanketForTests();
  if (dir) await rm(dir, { force: true, recursive: true });
  dir = ''; state.project = COMPANY; state.projectExists = true; state.ended = false; state.conversation = CHAT;
});
describe('four-hour Company project consent', () => {
  it('covers every exact project chat, including after restart, and holds other projects', async () => {
    await begin();
    const grant = await grantCompanyProjectBlanket(COMPANY);
    expect(grant).toMatchObject({ scope: 'project', projectId: COMPANY, persistent: true });
    expect(await approvalBlanketFor(identity)).toMatchObject({ id: grant.id });
    expect(await authorizeApprovalBlanketOnce(ROUTINE_CARD, true, identity, () => true, undefined,
      ROUTINE_CARD.join('\n'), true)).toBe(true);
    state.project = OTHER;
    expect(await approvalBlanketFor(identity)).toBeNull();
    expect(await authorizeApprovalBlanketOnce(ROUTINE_CARD, true, identity, () => true, undefined,
      ROUTINE_CARD.join('\n'), true)).toBe(false);
    state.project = COMPANY;
    resetApprovalBlanketForTests(); initApprovalBlanket(dir);
    expect(await approvalBlanketFor(identity)).toMatchObject({ id: grant.id });
    expect((await companyApprovalBlankets()).grants).toEqual([expect.objectContaining({ id: grant.id })]);
    expect(await revokeCompanyApprovalBlanket(grant.id)).toBe(true);
    expect(await approvalBlanketFor(identity)).toBeNull();
  });
  it.each([
    'Executa python -c para inspecionar o estado do repositório.',
    'Runs node -e to inspect the repository.',
    'Executa bash -c para verificar o estado.',
    'Executa git status > /etc/passwd para verificar o estado.',
    'Faz algo que o revisor não descreveu.'
  ])('never queues Allow once for the dangerous or unknown card %s under a valid project grant', async summary => {
    await begin(); await grantCompanyProjectBlanket(COMPANY);
    const lines = [ROUTINE_CARD[0]!, ROUTINE_CARD[1]!, summary];
    const authorize = vi.fn(() => true);
    expect(await authorizeApprovalBlanketOnce(lines, true, identity, authorize, undefined, lines.join('\n'), true)).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
    expect(await authorizeApprovalBlanketOnce(ROUTINE_CARD, true, identity, authorize, undefined, ROUTINE_CARD.join('\n'), true)).toBe(true);
  });
  it('keeps a visibly confirmed project grant through restart, later ledger writes, a second restart and until expiry', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000);
    try {
      await begin();
      const grant = await grantCompanyProjectBlanket(COMPANY);
      resetApprovalBlanketForTests(); initApprovalBlanket(dir);
      // A later write after restart rewrites the ledger; it must not drop the persistent grant.
      const { grantApprovalBlanket } = await import('../src/main/approval-blanket.js');
      await grantApprovalBlanket('chat', identity);
      resetApprovalBlanketForTests(); initApprovalBlanket(dir);
      await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
      expect(await approvalBlanketFor(identity)).toMatchObject({ id: grant.id });
      expect(await authorizeApprovalBlanketOnce(ROUTINE_CARD, true, identity, () => true, undefined, ROUTINE_CARD.join('\n'), true)).toBe(true);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(await approvalBlanketFor(identity)).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it('refuses missing projects and fails closed on a corrupted ledger', async () => {
    await begin();
    state.projectExists = false;
    await expect(grantCompanyProjectBlanket(COMPANY)).rejects.toThrow('no longer available');
    state.projectExists = true;
    const grant = await grantCompanyProjectBlanket(COMPANY);
    const ledger = JSON.parse(await readFile(path.join(dir, 'state', 'approval-blanket.json'), 'utf8'));
    ledger.grants[0].projectId = OTHER;
    await import('node:fs/promises').then(fs => fs.writeFile(path.join(dir, 'state', 'approval-blanket.json'), JSON.stringify(ledger), { mode: 0o600 }));
    resetApprovalBlanketForTests(); initApprovalBlanket(dir);
    await expect(approvalBlanketFor(identity)).rejects.toThrow();
    expect(grant.projectId).toBe(COMPANY);
  });
  it('invalidates consent when the chat is retired or the project disappears', async () => {
    await begin(); await grantCompanyProjectBlanket(COMPANY);
    state.ended = true;
    expect(await approvalBlanketFor(identity)).toBeNull();
    state.ended = false; state.projectExists = false;
    expect(await approvalBlanketFor(identity)).toBeNull();
  });
});
