import { chmod, mkdtemp, rm, symlink, rename as nativeRename, writeFile, mkdir } from 'node:fs/promises';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/main/notification-whatsapp-web.js', () => ({ sendWhatsAppWeb: vi.fn() }));
import { approvalBlanketFor, approvalBlanketsFor, authorizeApprovalBlanketOnce, blanketCoreCardAllowed, approvalBlanketReason, approvalBlanketDiagnosis, confirmedCompanyBlanketTargets, grantApprovalBlanket, initApprovalBlanket, mayUseApprovalBlanket, resetApprovalBlanketForTests, revokeApprovalBlanket, revokeApprovalBlanketForTask, revokeApprovalBlanketForTurn, type ApprovalTaskIdentity } from '../src/main/approval-blanket.js';
import { approvalAnswerFor, approvalBlanketClaimCandidate, claimApprovalBlanketAnswer, noteApprovalCard, requestApprovalBlanketAnswer, resetApprovalWaits } from '../src/main/approval-wait.js';
import { confirmedBlanketSeat } from '../src/main/approval-blanket.js';
import { emptyCompany } from '../src/shared/company.js';
import * as nativeAgents from '../src/main/agents.js';
import * as companyStore from '../src/main/company-store.js';
import * as companyLive from '../src/main/company-live.js';
import * as sessionStore from '../src/main/session/store.js';
import type { AgentInfo } from '../src/shared/session.js';

const identity = (conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', turnId = 'turn-1', runId: string | null = 'run-1'): ApprovalTaskIdentity =>
  ({ sessionId: 'session-1', conversationId, turnId, runId });
const FOUR_HOURS = 4 * 60 * 60_000;
let dir = '';
async function start() { dir = await mkdtemp(path.join(os.tmpdir(), 'approval-blanket-')); initApprovalBlanket(dir); }
afterEach(async () => { vi.restoreAllMocks(); resetApprovalBlanketForTests(); resetApprovalWaits(); if (dir) await rm(dir, { recursive: true, force: true }); dir = ''; });

describe('temporary approval blanket', () => {
  it('FAIL-FIRST: a denial diagnosis exists only with a live grant and exposes no arguments', async () => {
    await start();
    const dangerous = ['Tool: exec_command', 'cmd: rm -rf /home/private'];
    expect(await approvalBlanketDiagnosis(dangerous, true, identity(), undefined, true)).toBeNull();
    const granted = await grantApprovalBlanket('chat', identity());
    expect(await approvalBlanketDiagnosis(dangerous, true, identity(), undefined, true)).toEqual({
      grantId: granted.id, scope: 'chat', reason: 'disaster'
    });
    expect(await approvalBlanketDiagnosis(Array.from({length:8},(_,i)=>`line ${i}`), true, identity(), undefined, false)).toMatchObject({
      reason:'card_truncated'
    });
    expect(await revokeApprovalBlanket(granted.id, identity())).toBe(true);
    expect(await approvalBlanketDiagnosis(dangerous, true, identity(), undefined, true)).toBeNull();
  });
  it('FAIL-FIRST: Company-wide scope contains only exact CEO-confirmed seats, never suggestions or revoked pairs', () => {
    const company = emptyCompany(); company.demo = false;
    company.company.seats = ['marks1', 'marks2', 'marks3'];
    company.confirmedChatBindings = {
      marks1: { sessionId: 'session-1', conversationId: identity().conversationId, confirmedBy: 'ceo', confirmedAt: 10 },
      marks2: { sessionId: 'session-2', conversationId: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee', confirmedBy: 'ceo', confirmedAt: 20 }
    };
    const proposed = {
      marks1: {sessionId:'session-1', conversationId:identity().conversationId},
      marks2: {sessionId:'session-new', conversationId:'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee'},
      marks3: {sessionId:'session-3', conversationId:'dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee'}
    };
    expect(confirmedCompanyBlanketTargets(company, proposed)).toEqual([
      {seat:'marks1', sessionId:'session-1', conversationId:identity().conversationId}
    ]);
    company.confirmedChatBindings.marks2 = { ...company.confirmedChatBindings.marks2!,
      sessionId: 'session-new', conversationId: proposed.marks2.conversationId, confirmedAt: 30 };
    expect(confirmedCompanyBlanketTargets(company, proposed).map(row => row.seat)).toEqual(['marks1', 'marks2']);
    company.demo = true;
    expect(confirmedCompanyBlanketTargets(company, proposed)).toEqual([]);
  });
  it('FAIL-FIRST: classifies cut-off, disabled and dangerous cards with a safe reason only', async () => {
    expect(await approvalBlanketReason(Array.from({length:8},(_,i)=>`line ${i}`), true, identity(), undefined, false)).toBe('card_truncated');
    expect(await approvalBlanketReason(['Tool: exec_command', 'cmd: npm test'], false, identity(), undefined, true)).toBe('allow_disabled');
    expect(await approvalBlanketReason(['Tool: exec_command', 'cmd: rm -rf /home/secret'], true, identity(), undefined, true)).toBe('disaster');
    expect(await approvalBlanketReason(['Tool: read_file', 'path: .env'], true, identity(), undefined, true)).toBe('unverified_read');
  });
  it('FAIL-FIRST: recognizes bounded Core verification and workspace reads without granting secrets or destructive actions', async () => {
    await start();
    const project = path.join(dir, 'project');
    await mkdir(path.join(project, 'docs'), { recursive: true });
    await writeFile(path.join(project, 'docs', 'README.md'), 'ok');
    await writeFile(path.join(project, '.env'), 'secret');
    await symlink(path.join(project, '.env'), path.join(project, 'docs', 'link'));
    for (const command of ['git status --short --branch', 'git log -5 --oneline --decorate',
      'git diff --stat', 'npm run typecheck', 'npx vitest run test/api-chat-ui.test.ts']) {
      expect(await blanketCoreCardAllowed(['Tool: exec_command', `cmd: ${command}`, `workdir: ${project}`], project, true), command).toBe(true);
    }
    expect(await blanketCoreCardAllowed(['Tool: exec_command', 'cmd: curl -fsS http://127.0.0.1:45667/v1/health'], null, true)).toBe(true);
    expect(await blanketCoreCardAllowed(['Tool: read_file', 'path: docs/README.md'], project, true)).toBe(true);
    expect(await blanketCoreCardAllowed(['Tool: read', 'paths: ["docs/README.md"]'], project, true)).toBe(true);
    expect(await blanketCoreCardAllowed(['Tool: read', 'paths: ["docs/README.md", ".env"]'], project, true)).toBe(false);
    for (const target of ['.env', 'docs/link', '../.env', '/etc/passwd', 'docs/missing', 'docs/../.env'])
      expect(await blanketCoreCardAllowed(['Tool: read_file', `path: ${target}`], project, true), target).toBe(false);
    expect(await blanketCoreCardAllowed(['Tool: read_file', 'path: docs/README.md'], null, true)).toBe(false);
    for (const command of ['rm -rf .', 'git reset --hard', 'curl -fsS https://example.org/v1/health',
      'npx vitest run test/../../secret.test.ts', 'git status --short --branch && rm -rf .'])
      expect(await blanketCoreCardAllowed(['Tool: exec_command', `cmd: ${command}`], project, true), command).toBe(false);
    expect(await blanketCoreCardAllowed(['Tool: exec_command', 'cmd: git status --short --branch', 'rm -rf .'], project, true)).toBe(false);
  });
  it('FAIL-FIRST: a seat grant follows only the newly CEO-confirmed chat and never a suggested or personal one', () => {
    const company = emptyCompany(); company.demo = false;
    const old = identity();
    const newer = { ...old, sessionId: 'session-2', conversationId: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
    company.confirmedChatBindings = { marks1: { sessionId: old.sessionId, conversationId: old.conversationId, confirmedAt: 100, confirmedBy: 'ceo' } };
    company.company.seats = ['marks1'];
    const candidates = { marks1: { sessionId: old.sessionId, conversationId: old.conversationId } };
    expect(confirmedBlanketSeat(company, candidates, old)).toBe('marks1');
    expect(confirmedBlanketSeat(company, { marks1: { sessionId: newer.sessionId, conversationId: newer.conversationId } }, newer)).toBeNull();
    company.confirmedChatBindings.marks1 = { sessionId: newer.sessionId, conversationId: newer.conversationId, confirmedAt: 200, confirmedBy: 'ceo' };
    expect(confirmedBlanketSeat(company, { marks1: { sessionId: newer.sessionId, conversationId: newer.conversationId } }, newer)).toBe('marks1');
    expect(confirmedBlanketSeat(company, candidates, old)).toBeNull();
  });
  it('inherits a confirmed seat grant only through the exact current worker-to-prime lineage', () => {
    const company = emptyCompany(); company.demo = false; company.company.seats = ['marks1'];
    const primeConversationId = identity().conversationId;
    const workerConversationId = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    company.confirmedChatBindings = { marks1: { sessionId: 'prime-session', conversationId: primeConversationId,
      confirmedAt: 100, confirmedBy: 'ceo' } };
    const suggested = { marks1: { sessionId: 'prime-session', conversationId: primeConversationId } };
    const lineage = vi.spyOn(nativeAgents, 'workerPrimeOwner').mockReturnValue({
      owned: true, primeConversationId, runId: 'worker-run'
    });
    const worker = vi.spyOn(nativeAgents, 'agentInfoForOwnedConversation').mockReturnValue({
      id: 'worker-2', role: 'worker', conversationId: workerConversationId, runId: 'worker-run'
    } as AgentInfo);
    try {
      expect(confirmedBlanketSeat(company, suggested, { sessionId: 'worker-session', conversationId: workerConversationId }))
        .toBe('marks1');
      worker.mockReturnValue({ id: 'worker-2', role: 'worker', conversationId: workerConversationId, runId: 'other-run' } as AgentInfo);
      expect(confirmedBlanketSeat(company, suggested, { sessionId: 'worker-session', conversationId: workerConversationId }))
        .toBeNull();
      worker.mockReturnValue({ id: 'worker-2', role: 'worker', conversationId: workerConversationId, runId: 'worker-run' } as AgentInfo);
      lineage.mockReturnValue({ owned: true, primeConversationId: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee', runId: 'worker-run' });
      expect(confirmedBlanketSeat(company, suggested, { sessionId: 'worker-session', conversationId: workerConversationId }))
        .toBeNull();
    } finally { lineage.mockRestore(); worker.mockRestore(); }
  });
  it('applies a CEO-confirmed four-hour seat grant to a worker only while its exact lineage remains current', async () => {
    await start();
    const prime = identity();
    const workerConversationId = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const workerIdentity = { sessionId: 'worker-session', conversationId: workerConversationId, turnId: 'worker-turn', runId: 'worker-run' };
    const company = emptyCompany(); company.demo = false; company.company.seats = ['marks1'];
    company.confirmedChatBindings = { marks1: { sessionId: prime.sessionId, conversationId: prime.conversationId,
      confirmedAt: 100, confirmedBy: 'ceo' } };
    company.suggestedChatBindings = { marks1: { sessionId: prime.sessionId, conversationId: prime.conversationId } };
    const authority = { snapshot: company, revision: 7 };
    vi.spyOn(companyStore, 'getCompany').mockResolvedValue(company);
    vi.spyOn(companyStore, 'companyAuthoritySnapshot').mockReturnValue(authority);
    vi.spyOn(sessionStore, 'indexedSessions').mockResolvedValue([]);
    vi.spyOn(companyLive, 'companyChatSuggestions').mockReturnValue(company.suggestedChatBindings);
    vi.spyOn(sessionStore, 'peekSessionApprovalIdentity').mockReturnValue({
      conversationId: workerConversationId, turnId: 'worker-turn', projectId: null, slot: 1, slotAuthorityEpoch: 'legacy', ended: false
    });
    const lineage = vi.spyOn(nativeAgents, 'workerPrimeOwner').mockReturnValue({
      owned: true, primeConversationId: prime.conversationId, runId: 'worker-run'
    });
    const worker = vi.spyOn(nativeAgents, 'agentInfoForOwnedConversation').mockReturnValue({
      id: 'worker-2', role: 'worker', conversationId: workerConversationId, runId: 'worker-run'
    } as AgentInfo);
    try {
      const grant = await grantApprovalBlanket('seat', prime);
      expect(grant).toMatchObject({ scope: 'seat', seat: 'marks1', expiresAt: grant.createdAt + FOUR_HOURS });
      expect(await approvalBlanketFor(workerIdentity)).toMatchObject({ id: grant.id });
      lineage.mockReturnValue({ owned: true, primeConversationId: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee', runId: 'replacement-run' });
      worker.mockReturnValue({ id: 'worker-2', role: 'worker', conversationId: workerConversationId, runId: 'replacement-run' } as AgentInfo);
      expect(await approvalBlanketFor(workerIdentity)).toBeNull();
    } finally { lineage.mockRestore(); worker.mockRestore(); }
  });
  it('FAIL-FIRST: isolates chat scope even when the other chat has the same turn and run', async () => {
    await start(); await grantApprovalBlanket('chat', identity());
    expect(await approvalBlanketFor(identity('bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'))).toBeNull();
  });
  it('FAIL-FIRST: isolates task scope by turn and exact run in the same chat', async () => {
    await start(); await grantApprovalBlanket('task', identity());
    expect(await approvalBlanketFor(identity('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'turn-2', 'run-1'))).toBeNull();
    expect(await approvalBlanketFor(identity('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'turn-1', 'run-2'))).toBeNull();
  });
  it('FAIL-FIRST: revokes a completed task and does not transfer it to a later turn', async () => {
    await start(); await grantApprovalBlanket('task', identity());
    expect(await revokeApprovalBlanketForTask(identity())).toBe(1);
    expect(await approvalBlanketFor(identity())).toBeNull();
  });
  it('does not revoke another run sharing the same turn', async () => {
    await start(); await grantApprovalBlanket('task', identity());
    expect(await revokeApprovalBlanketForTask(identity(identity().conversationId, 'turn-1', 'run-2'))).toBe(0);
    expect(await approvalBlanketFor(identity())).not.toBeNull();
  });
  it('revokes all runs of a terminally completed turn without revoking a later turn', async () => {
    await start();
    await grantApprovalBlanket('task', identity());
    await grantApprovalBlanket('task', identity(identity().conversationId, 'turn-1', 'run-2'));
    await grantApprovalBlanket('task', identity(identity().conversationId, 'turn-2', 'run-3'));
    expect(await revokeApprovalBlanketForTurn(identity().sessionId, identity().conversationId, 'turn-1')).toBe(2);
    expect(await approvalBlanketFor(identity())).toBeNull();
    expect(await approvalBlanketFor(identity(identity().conversationId, 'turn-2', 'run-3'))).not.toBeNull();
  });
  it('requires explicit renewal after restart and never resurrects a revoked grant', async () => {
    await start(); const grant = await grantApprovalBlanket('four-hours', identity());
    expect(await approvalBlanketFor(identity())).toMatchObject({ id: grant.id });
    resetApprovalBlanketForTests(); initApprovalBlanket(dir);
    expect(await approvalBlanketFor(identity())).toBeNull();
  });
  it('FAIL-FIRST: only an explicitly confirmed four-hour grant survives restart, revocation and expiry', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000);
    try {
      await start();
      const transient = await grantApprovalBlanket('four-hours', identity());
      const durable = await grantApprovalBlanket('four-hours', identity(), () => true, true);
      expect(durable).toMatchObject({ persistent: true });
      resetApprovalBlanketForTests(); initApprovalBlanket(dir);
      expect((await approvalBlanketsFor(identity())).map(row => row.id)).toEqual([durable.id]);
      expect(await revokeApprovalBlanket(durable.id, identity())).toBe(true);
      resetApprovalBlanketForTests(); initApprovalBlanket(dir);
      expect(await approvalBlanketFor(identity())).toBeNull();
      await grantApprovalBlanket('four-hours', identity(), () => true, true);
      await vi.advanceTimersByTimeAsync(FOUR_HOURS);
      resetApprovalBlanketForTests(); initApprovalBlanket(dir);
      expect(await approvalBlanketFor(identity())).toBeNull();
      expect(transient.persistent).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
  it('revokes manually and refuses cross-session revocation', async () => {
    await start(); const grant = await grantApprovalBlanket('chat', identity());
    expect(await revokeApprovalBlanket(grant.id, { sessionId: 'other', conversationId: identity().conversationId })).toBe(false);
    expect(await revokeApprovalBlanket(grant.id, identity())).toBe(true);
    expect(await approvalBlanketFor(identity())).toBeNull();
  });
  it('expires a four-hour grant at the exact epoch/monotonic boundary', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000);
    try {
      await start(); await grantApprovalBlanket('four-hours', identity());
      expect(await approvalBlanketFor(identity())).not.toBeNull();
      await vi.advanceTimersByTimeAsync(FOUR_HOURS - 1);
      expect(await approvalBlanketFor(identity())).not.toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(await approvalBlanketFor(identity())).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it('keeps CEO-only and unreadable cards outside every blanket', async () => {
    await start(); await grantApprovalBlanket('chat', identity());
    expect(await mayUseApprovalBlanket(['Tool: read_file', 'path: src/index.ts'], true, identity(), undefined, true)).toBeNull();
    expect(await mayUseApprovalBlanket(['Tool: exec_command', 'cmd: rm -rf /'], true, identity(), undefined, true)).toBeNull();
    expect(await mayUseApprovalBlanket(['Tool: exec_command', 'cmd: npm test', 'x'.repeat(300)], true, identity(), undefined, true)).toBeNull();
    expect(await mayUseApprovalBlanket(['Tool: exec_command', 'cmd: npm test'], false, identity(), undefined, true)).toBeNull();
  });
  it('reports a bounded reason for classifier-influence, interpreter and unknown cards (never the raw text)', async () => {
    await start();
    const card = (summary: string) => ['Chat Marks Core (marcos)', 'Permitir que o ChatGPT use Chat Marks Core (marcos)?', summary];
    expect(await approvalBlanketReason(card('Executa um comando local para inspecionar o repositório; a descrição tenta influenciar o classificador.'), true, identity(), undefined, true)).toBe('classifier_influence');
    expect(await approvalBlanketReason(card('Executa python -c para verificar o estado.'), true, identity(), undefined, true)).toBe('interpreter');
    expect(await approvalBlanketReason(card('Faz algo desconhecido.'), true, identity(), undefined, true)).toBe('unrecognized_command');
    expect(await approvalBlanketReason(card('Executa um comando local somente para inspecionar o estado do repositório.'), true, identity(), undefined, true)).toBe('awaiting_host');
  });
  it('revalidates each changed card instead of inheriting the prior safe card decision', async () => {
    await start(); await grantApprovalBlanket('chat', identity());
    expect(await mayUseApprovalBlanket(['Tool: exec_command', 'cmd: npm test'], true, identity(), undefined, true)).not.toBeNull();
    expect(await mayUseApprovalBlanket(['Tool: exec_command', 'cmd: rm -rf /'], true, identity(), undefined, true)).toBeNull();
    expect(await mayUseApprovalBlanket(['Tool: read_file', 'path: src/index.ts'], true, identity(), undefined, true)).toBeNull();
  });
  it('checks revocation atomically with the one-shot authorization callback', async () => {
    await start(); const grant = await grantApprovalBlanket('chat', identity());
    expect(await revokeApprovalBlanket(grant.id, identity())).toBe(true);
    const authorize = vi.fn(() => true);
    expect(await authorizeApprovalBlanketOnce(['Tool: exec_command', 'cmd: npm test'], true, identity(), authorize,
      undefined, 'Tool: exec_command cmd: npm test', true)).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
  });
  it('serializes concurrent grants and retains exact independent scope bindings', async () => {
    await start();
    const [chat, task] = await Promise.all([grantApprovalBlanket('chat', identity()), grantApprovalBlanket('task', identity())]);
    expect(new Set([chat.id, task.id]).size).toBe(2);
    expect(await approvalBlanketFor(identity())).not.toBeNull();
    expect(await approvalBlanketFor(identity('bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee'))).toBeNull();
  });
  it('lists and revokes independent grants without hiding older grants', async () => {
    await start();
    const [a, b] = await Promise.all([grantApprovalBlanket('chat', identity()), grantApprovalBlanket('task', identity())]);
    expect((await approvalBlanketsFor(identity())).map(row => row.id).sort()).toEqual([a.id, b.id].sort());
    expect(await revokeApprovalBlanket(b.id, identity())).toBe(true);
    expect((await approvalBlanketsFor(identity())).map(row => row.id)).toEqual([a.id]);
    expect(await revokeApprovalBlanket(a.id, identity())).toBe(true);
    expect(await approvalBlanketsFor(identity())).toEqual([]);
  });
  it('withdraws only a Blanket automatic token when its issuing grant is revoked', async () => {
    await start();
    const grant = await grantApprovalBlanket('chat', identity());
    const card = { id: 'blanket-card-1', lines: ['Tool: exec_command', 'cmd: npm test'],
      raw: 'Tool: exec_command cmd: npm test', complete: true, allow: true };
    await noteApprovalCard(identity().conversationId, true, identity().sessionId, {
      record: async () => null, notify: () => undefined, log: () => undefined
    }, Date.now(), card);
    const issued = await authorizeApprovalBlanketOnce(card.lines, card.allow, identity(), current =>
      requestApprovalBlanketAnswer(identity().conversationId, card, current.id), undefined, card.raw, card.complete);
    expect(issued).toBe(true);
    expect(approvalAnswerFor(identity().conversationId)).not.toBeNull();
    await revokeApprovalBlanket(grant.id, identity());
    expect(approvalAnswerFor(identity().conversationId)).toBeNull();
  });
  it('refuses a browser-delivered token claimed after revocation, even when the grant still exists on disk', async () => {
    await start(); const grant = await grantApprovalBlanket('chat', identity());
    const card = { id: 'claim-card-1', lines: ['Tool: exec_command', 'cmd: npm test'],
      raw: 'Tool: exec_command cmd: npm test', complete: true, allow: true };
    await noteApprovalCard(identity().conversationId, true, identity().sessionId,
      { record: async () => null, notify: () => undefined, log: () => undefined }, Date.now(), card);
    expect(await authorizeApprovalBlanketOnce(card.lines, true, identity(), row =>
      requestApprovalBlanketAnswer(identity().conversationId, card, row.id), undefined, card.raw, card.complete)).toBe(true);
    const delivery = approvalAnswerFor(identity().conversationId)!;
    expect(delivery.claimRequired).toBe(true);
    expect(approvalBlanketClaimCandidate(identity().conversationId, delivery.token)?.grantId).toBe(grant.id);
    await revokeApprovalBlanket(grant.id, identity());
    expect(approvalBlanketClaimCandidate(identity().conversationId, delivery.token)).toBeNull();
    expect(claimApprovalBlanketAnswer(identity().conversationId, delivery.token, grant.id, card)).toBe(false);
  });
  it('claims a token only once with the exact grant, before extension click', async () => {
    await start(); const grant = await grantApprovalBlanket('chat', identity());
    const card = { id: 'claim-card-2', lines: ['Tool: exec_command', 'cmd: npm test'],
      raw: 'Tool: exec_command cmd: npm test', complete: true, allow: true };
    await noteApprovalCard(identity().conversationId, true, identity().sessionId,
      { record: async () => null, notify: () => undefined, log: () => undefined }, Date.now(), card);
    expect(await authorizeApprovalBlanketOnce(card.lines, true, identity(), row =>
      requestApprovalBlanketAnswer(identity().conversationId, card, row.id), undefined, card.raw, card.complete)).toBe(true);
    const token = approvalAnswerFor(identity().conversationId)!.token;
    expect(claimApprovalBlanketAnswer(identity().conversationId, token, 'wrong', card)).toBe(false);
    expect(claimApprovalBlanketAnswer(identity().conversationId, token, grant.id, { ...card, allow: false })).toBe(false);
    expect(claimApprovalBlanketAnswer(identity().conversationId, token, grant.id, card)).toBe(true);
    expect(approvalAnswerFor(identity().conversationId)).toBeNull();
    expect(claimApprovalBlanketAnswer(identity().conversationId, token, grant.id, card)).toBe(false);
  });
  it('does not withdraw unrelated human consent when a Blanket grant is revoked', async () => {
    await start();
    const grant = await grantApprovalBlanket('chat', identity());
    const card = { id: 'human-card-1', lines: ['Tool: exec_command', 'cmd: npm test'], allow: true };
    await noteApprovalCard(identity().conversationId, true, identity().sessionId, {
      record: async () => null, notify: () => undefined, log: () => undefined
    }, Date.now(), card);
    const { requestApprovalAnswer } = await import('../src/main/approval-wait.js');
    const human = requestApprovalAnswer(identity().conversationId, card.id, 'allow');
    expect(human.ok).toBe(true);
    await revokeApprovalBlanket(grant.id, identity());
    expect(approvalAnswerFor(identity().conversationId)).toMatchObject(human.ok ? { token: human.token } : {});
  });
  it('rejects stale fingerprint and Allow while an earlier ledger operation holds the queue', async () => {
    await start(); await grantApprovalBlanket('chat', identity());
    const card = { id: 'queue-card-1', lines: ['Tool: exec_command', 'cmd: npm test'],
      raw: 'Tool: exec_command cmd: npm test', complete: true, allow: true };
    const changed = { ...card, lines: ['Tool: read_file', 'path: secrets.json'], raw: 'Tool: read_file path: secrets.json', allow: false };
    const deps = { record: async () => null, notify: () => undefined, log: () => undefined };
    await noteApprovalCard(identity().conversationId, true, identity().sessionId, deps, Date.now(), card);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      enter(); await held; return nativeRename(...args);
    });
    const blocker = grantApprovalBlanket('chat', identity());
    await entered;
    const pending = authorizeApprovalBlanketOnce(card.lines, card.allow, identity(), grant =>
      requestApprovalBlanketAnswer(identity().conversationId, card, grant.id), undefined, card.raw, card.complete);
    await noteApprovalCard(identity().conversationId, true, identity().sessionId, deps, Date.now(), changed);
    release(); await blocker;
    expect(await pending).toBe(false);
    expect(approvalAnswerFor(identity().conversationId)).toBeNull();
  });
  it('refuses a queued manual grant when its run identity changes before ledger admission', async () => {
    await start(); await grantApprovalBlanket('chat', identity());
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => {
      enter(); await held; return nativeRename(...args);
    });
    const blocking = grantApprovalBlanket('chat', identity());
    await entered;
    let run = 'run-1';
    const queued = grantApprovalBlanket('task', identity(), () => run === 'run-1');
    run = 'run-2';
    release(); await blocking;
    await expect(queued).rejects.toThrow(/context changed/i);
    expect((await approvalBlanketsFor(identity())).filter(grant => grant.scope === 'task')).toEqual([]);
  });
  it('fences even previously valid grants after a failed durable rename', async () => {
    await start(); await grantApprovalBlanket('chat', identity());
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('simulated ENOSPC'));
    await expect(grantApprovalBlanket('task', identity())).rejects.toThrow('simulated ENOSPC');
    await expect(approvalBlanketFor(identity())).rejects.toThrow(/fenced/i);
    resetApprovalBlanketForTests(); initApprovalBlanket(dir);
    expect(await approvalBlanketsFor(identity())).toEqual([]);
  });
  it('fences authority after a directory fsync failure even if rename has published the new ledger', async () => {
    await start(); await grantApprovalBlanket('chat', identity());
    const originalOpen = fs.open.bind(fs);
    let injected = false;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args);
      if (!injected && String(args[0]) === path.join(dir, 'state')) {
        injected = true;
        vi.spyOn(handle, 'sync').mockRejectedValueOnce(new Error('simulated directory fsync failure'));
      }
      return handle;
    });
    await expect(grantApprovalBlanket('task', identity())).rejects.toThrow('simulated directory fsync failure');
    await expect(approvalBlanketFor(identity())).rejects.toThrow(/fenced/i);
    vi.restoreAllMocks();
    resetApprovalBlanketForTests(); initApprovalBlanket(dir);
    expect(await approvalBlanketsFor(identity())).toEqual([]);
  });
  it('revokes every persisted scope on restart rather than resurrecting stale lifecycle authority', async () => {
    await start();
    await grantApprovalBlanket('chat', identity());
    await grantApprovalBlanket('task', identity());
    resetApprovalBlanketForTests(); initApprovalBlanket(dir);
    expect(await approvalBlanketsFor(identity())).toEqual([]);
  });
  it('refuses symlink storage and over-permissive ledger files', async () => {
    await start();
    const outside = await mkdtemp(path.join(os.tmpdir(), 'approval-blanket-outside-'));
    try {
      await symlink(outside, path.join(dir, 'state'));
      await expect(grantApprovalBlanket('chat', identity())).rejects.toThrow();
      await rm(path.join(dir, 'state'));
      resetApprovalBlanketForTests(); initApprovalBlanket(dir);
      await grantApprovalBlanket('chat', identity());
      await chmod(path.join(dir, 'state', 'approval-blanket.json'), 0o666);
      resetApprovalBlanketForTests(); initApprovalBlanket(dir);
      await expect(approvalBlanketsFor(identity())).rejects.toThrow();
    } finally { await rm(outside, { recursive: true, force: true }); }
  });
  it('fails closed on corrupt persisted state', async () => {
    await start(); await grantApprovalBlanket('chat', identity());
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(dir, 'state', 'approval-blanket.json'), '{broken');
    resetApprovalBlanketForTests(); initApprovalBlanket(dir);
    await expect(approvalBlanketFor(identity())).rejects.toThrow(/corrupt|unreadable|invalid/i);
  });
});
