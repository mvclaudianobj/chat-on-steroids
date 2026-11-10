import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
  noteApprovalCard, routeApprovalCard, approvalNoticeChats, approvalAnswerFor,
  approvalCardView, requestApprovalBlanketAnswer, resetApprovalWaits,
  requestApprovalAnswer, settleApprovalAnswer, withdrawApprovalAnswer, approvalDecisionStatus, type ApprovalWaitDeps
} from '../src/main/approval-wait.js';

const card = { id: 'card-a', lines: ['Tool: exec_command', 'cmd: npm test'], allow: true };
function fixture() {
  const notify = vi.fn(() => true);
  const outbound = vi.fn(async () => undefined);
  const deps: ApprovalWaitDeps = {
    record: async () => ({ seq: 1, time: 1 }), notify, outbound,
    log: () => undefined
  };
  return { deps, notify, outbound };
}

beforeEach(() => resetApprovalWaits());

describe('CEO/COO/Blanket x Discreet integration gates', () => {
  it('a Blanket answer already filed must never generate a second Discreet CEO cue or token', async () => {
    const { deps, notify, outbound } = fixture();
    const now = Date.now();
    await noteApprovalCard('chat', true, 'session', deps, now, card);
    expect(requestApprovalBlanketAnswer('chat', card, 'grant-1')).toBe(true);
    routeApprovalCard('chat', card.id, 'ceo', deps, now + 40_000);
    expect(notify).not.toHaveBeenCalled();
    expect(outbound).not.toHaveBeenCalled();
    expect(requestApprovalBlanketAnswer('chat', card, 'grant-1')).toBe(false);
    expect(approvalAnswerFor('chat', now + 1)).toMatchObject({ cardId: card.id, choice: 'allow' });
  });

  it('COO auto-approved and held routes never mint native Blanket/host tokens', async () => {
    const { deps, notify, outbound } = fixture();
    const now = Date.now();
    await noteApprovalCard('coo', true, 'session', deps, now, card);
    routeApprovalCard('coo', card.id, 'coo-auto-approve', deps, now + 40_000);
    expect(notify).not.toHaveBeenCalled();
    expect(outbound).not.toHaveBeenCalled();
    expect(approvalAnswerFor('coo', now + 1)).toBeNull();
    await noteApprovalCard('held', true, 'session', deps, now, card);
    routeApprovalCard('held', card.id, 'held', deps, now + 40_000);
    routeApprovalCard('held', card.id, 'held', deps, now + 41_000);
    expect(outbound).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(approvalAnswerFor('held', now + 1)).toBeNull();
  });

  it('CEO cue is non-authorizing, once per verified card and no duplicate after delayed redraw', async () => {
    const { deps, notify, outbound } = fixture();
    const now = Date.now();
    await noteApprovalCard('ceo', true, 'session', deps, now, card);
    routeApprovalCard('ceo', card.id, 'ceo', deps, now + 40_000);
    routeApprovalCard('ceo', card.id, 'ceo', deps, now + 41_000);
    await Promise.resolve();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(outbound).toHaveBeenCalledTimes(1);
    expect(approvalAnswerFor('ceo', now + 1)).toBeNull();
    expect(approvalNoticeChats(now + 42_000)).toMatchObject([{ conversationId: 'ceo', cardId: card.id }]);
  });

  it('invalidated or replaced card cannot inherit Allow, route or notice identity', async () => {
    const { deps, notify, outbound } = fixture();
    const now = Date.now();
    await noteApprovalCard('chat', true, 'session', deps, now, card);
    await noteApprovalCard('chat', true, 'session', deps, now + 100, null);
    routeApprovalCard('chat', card.id, 'ceo', deps, now + 40_000);
    expect(notify).not.toHaveBeenCalled();
    expect(outbound).not.toHaveBeenCalled();
    expect(requestApprovalBlanketAnswer('chat', card, 'grant-1')).toBe(false);
    expect(approvalCardView('chat', now + 101)).toBeNull();
    const newCard = { ...card, id: 'card-b', lines: [...card.lines, 'new argument'] };
    await noteApprovalCard('chat', true, 'session', deps, now + 200, newCard);
    routeApprovalCard('chat', card.id, 'ceo', deps, now + 40_000);
    expect(notify).not.toHaveBeenCalled();
    expect(requestApprovalAnswer('chat', card.id, 'allow', now + 201)).toEqual({ ok: false, error: 'card_changed' });
  });

  it('host acknowledgement is distinct from filing an answer; duplicate result cannot reissue token', async () => {
    const { deps } = fixture(); const now = Date.now();
    await noteApprovalCard('chat', true, 'session', deps, now, card);
    const first = requestApprovalAnswer('chat', card.id, 'allow', now + 1, 'blanket');
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('no synthetic token');
    expect(approvalAnswerFor('chat', now + 2)).toMatchObject({ token: first.token });
    expect(settleApprovalAnswer('chat', first.token, 'clicked')).toBe(true);
    expect(settleApprovalAnswer('chat', first.token, 'clicked')).toBe(false);
    expect(requestApprovalAnswer('chat', card.id, 'allow', now + 3, 'blanket').ok).toBe(false);
  });

  it('revocation of a Blanket token cannot rearm the same card or pretend host ACK', async () => {
    const { deps } = fixture(); const now = Date.now();
    await noteApprovalCard('revoked', true, 'session', deps, now, card);
    const first = requestApprovalAnswer('revoked', card.id, 'allow', now + 1, 'blanket');
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('no consent token');
    expect(withdrawApprovalAnswer('revoked', first.token)).toBe(true);
    expect(approvalDecisionStatus('revoked', card.id, now + 2)).toBe('revoked');
    expect(settleApprovalAnswer('revoked', first.token, 'clicked')).toBe(false);
    expect(requestApprovalAnswer('revoked', card.id, 'allow', now + 3, 'blanket').ok).toBe(false);
  });

  it('all twelve catalogues retain both revocable Blanket management and Discreet cues', () => {
    const locales = ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW'];
    for (const locale of locales) {
      const path = fileURLToPath(new URL(`../src/renderer/locales/${locale}.json`, import.meta.url));
      const catalog = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
      for (const key of ['Manage temporary approvals', 'Revoke blanket approval', '{0} approvals waiting',
        'Approved automatically {0} / by you {1} / held {2} (last hour)', 'Latest decisions', 'No decisions recorded yet', 'Held for you', '{0} waiting', 'attempt to influence the reviewer']) {
        expect(catalog[key], `${locale}: ${key}`).toBeTruthy();
      }
    }
  });

  it('bridge preserves awaited observation and identity fence before response and Discreet notification', () => {
    const path = fileURLToPath(new URL('../src/main/bridge.ts', import.meta.url));
    const bridge = readFileSync(path, 'utf8');
    expect(bridge).toContain('await approvalObservation;');
    expect(bridge).toContain('authorizeApprovalBlanketOnce');
    expect(bridge).toContain('routeApprovalCard(');
    expect(bridge).toContain('recordApprovalDecision');
    expect(bridge).toContain('peekSessionApprovalIdentity');
  });
});
