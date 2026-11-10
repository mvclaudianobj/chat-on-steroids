import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/main/notification-whatsapp-web.js', () => ({ sendWhatsAppWeb: vi.fn() }));
import { approvalAnswerFor, approvalCardView, noteApprovalCard, requestApprovalAnswer, resetApprovalWaits, settleApprovalAnswer,
  APPROVAL_RETRY_MAX, type ApprovalWaitDeps } from '../src/main/approval-wait.js';

const CHAT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SESSION = 'session-with-confirmed-ownership';
const SAFE = ['Chat Marks Core (marcos)', 'Permitir que o ChatGPT use Chat Marks Core (marcos)?', 'Tool: exec_command', 'cmd: git status'];
const OTHER = ['Chat Marks Core (marcos)', 'Permitir que o ChatGPT use Chat Marks Core (marcos)?', 'Tool: exec_command', 'cmd: git diff --stat'];
const deps: ApprovalWaitDeps = { record: async () => ({ seq: 1, time: 1 }), notify: () => true, log: () => undefined };
const card = (id: string, lines = SAFE, allow = true) => ({ id, lines, allow, raw: lines.join(' '), complete: true });
const show = (c: ReturnType<typeof card>, sessionId: string | null = SESSION) =>
  noteApprovalCard(CHAT, true, sessionId, deps, Date.now(), c);
/** The human clicks Allow, the page receives it and reports `outcome`. */
async function clickAndReport(id: string, outcome: 'card_changed' | 'not_confirmed' | 'clicked' | 'dismissed', choice: 'allow' | 'deny' = 'allow') {
  const filed = requestApprovalAnswer(CHAT, id, choice);
  expect(filed.ok).toBe(true);
  const delivered = approvalAnswerFor(CHAT)!;
  expect(settleApprovalAnswer(CHAT, delivered.token, outcome)).toBe(true);
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000); resetApprovalWaits(); });
afterEach(() => { vi.useRealTimers(); });

describe('approve-until-confirmed', () => {
  it('re-applies a verified action in the same session to a redrawn card and confirms', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'card_changed');
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-B-0002'));
    expect(approvalCardView(CHAT)!.answer).toMatchObject({ choice: 'allow', outcome: null });
    expect(approvalCardView(CHAT)!.retry).toMatchObject({ attempt: 2, state: 'retrying' });
    const delivered = approvalAnswerFor(CHAT)!;
    expect(delivered).toMatchObject({ cardId: 'card-B-0002', choice: 'allow' });
    expect(settleApprovalAnswer(CHAT, delivered.token, 'dismissed')).toBe(true);
    expect(approvalCardView(CHAT)!.retry).toMatchObject({ state: 'confirmed' });
  });
  it('also re-applies after not_confirmed on the same card with a proved session', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'not_confirmed');
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-A-0001'));
    expect(approvalCardView(CHAT)!.answer).toMatchObject({ choice: 'allow', outcome: null });
  });
  it('waits at least three seconds before re-applying', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'card_changed');
    await vi.advanceTimersByTimeAsync(500);
    await show(card('card-B-0002'));
    expect(approvalCardView(CHAT)!.answer).toBeNull();
    await vi.advanceTimersByTimeAsync(2500);
    await show(card('card-B-0002'));
    expect(approvalCardView(CHAT)!.answer).toMatchObject({ outcome: null });
  });
  it('never answers a card with different words', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'card_changed');
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-C-0003', OTHER));
    expect(approvalCardView(CHAT)!.answer).toBeNull();
    expect(approvalCardView(CHAT)!.retry).toBeUndefined();
  });
  it('never retries without proof of the owning session', async () => {
    await show(card('card-A-0001'), null);
    await clickAndReport('card-A-0001', 'card_changed');
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-B-0002'), null);
    expect(approvalCardView(CHAT)!.answer).toBeNull();
    expect(approvalAnswerFor(CHAT)).toBeNull();
    expect(approvalCardView(CHAT)!.retry).toBeUndefined();
  });
  it('never retries with a session when the action identity is incomplete', async () => {
    const incomplete = { ...card('card-A-0001'), raw: '', complete: false };
    await show(incomplete);
    await clickAndReport('card-A-0001', 'card_changed');
    await vi.advanceTimersByTimeAsync(3000);
    await show({ ...incomplete, id: 'card-B-0002' });
    expect(approvalCardView(CHAT)!.answer).toBeNull();
    expect(approvalAnswerFor(CHAT)).toBeNull();
    expect(approvalCardView(CHAT)!.retry).toBeUndefined();
  });
  it('never answers when Allow is no longer offered', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'card_changed');
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-B-0002', SAFE, false));
    expect(approvalCardView(CHAT)!.answer).toBeNull();
  });
  it('never repeats a deny', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'card_changed', 'deny');
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-B-0002'));
    expect(approvalCardView(CHAT)!.answer).toBeNull();
  });
  it('stops after a confirmed click or dismissal', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'clicked');
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-B-0002'));
    expect(approvalCardView(CHAT)!.answer).toBeNull();
  });
  it('is bounded in attempts and in total time', async () => {
    let id = 0, filed = 1;
    await show(card(`card-${++id}-0000`));
    await clickAndReport(`card-${id}-0000`, 'card_changed');
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(3000);
      await show(card(`card-${++id}-0000`));
      const view = approvalCardView(CHAT)!;
      if (!view.answer) break;
      filed++;
      expect(settleApprovalAnswer(CHAT, approvalAnswerFor(CHAT)!.token, 'card_changed')).toBe(true);
    }
    expect(filed).toBe(APPROVAL_RETRY_MAX);
    expect(approvalCardView(CHAT)!.retry).toMatchObject({ state: 'failed' });
    // And a fresh human click is a new decision, never blocked by the exhausted one.
    expect(requestApprovalAnswer(CHAT, `card-${id}-0000`, 'allow').ok).toBe(true);
  });
  it('does not re-apply after the 60 second window', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'card_changed');
    await vi.advanceTimersByTimeAsync(61_000);
    await show(card('card-B-0002'));
    expect(approvalCardView(CHAT)!.answer).toBeNull();
  });
  it('does not survive an app restart in the middle', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'card_changed');
    resetApprovalWaits();
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-B-0002'));
    expect(approvalCardView(CHAT)!.answer).toBeNull();
  });
  it('lets the automatic pipelines issue again only for identical words, bounded', async () => {
    await show(card('card-A-0001'));
    expect(requestApprovalAnswer(CHAT, 'card-A-0001', 'allow', Date.now(), 'blanket').ok).toBe(true);
    expect(settleApprovalAnswer(CHAT, approvalAnswerFor(CHAT)!.token, 'card_changed')).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-D-0004'));
    expect(requestApprovalAnswer(CHAT, 'card-D-0004', 'allow', Date.now(), 'blanket').ok).toBe(true);
  });
  it('keeps automatic pipelines out for a card with different words', async () => {
    await show(card('card-A-0001'));
    expect(requestApprovalAnswer(CHAT, 'card-A-0001', 'allow', Date.now(), 'blanket').ok).toBe(true);
    expect(settleApprovalAnswer(CHAT, approvalAnswerFor(CHAT)!.token, 'card_changed')).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-B-0002', OTHER));
    expect(requestApprovalAnswer(CHAT, 'card-B-0002', 'allow', Date.now(), 'blanket')).toMatchObject({ ok: false });
  });
});
