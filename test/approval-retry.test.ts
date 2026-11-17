import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/main/notification-whatsapp-web.js', () => ({ sendWhatsAppWeb: vi.fn() }));
import { approvalAnswerFor, approvalCardView, noteApprovalCard, requestApprovalAnswer, requestCeoClickCardAnswer, resetApprovalWaits, settleApprovalAnswer,
  type ApprovalWaitDeps } from '../src/main/approval-wait.js';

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
  it('does not transfer a human Allow to a redrawn card, even with identical words', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'card_changed');
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-B-0002'));
    expect(approvalCardView(CHAT)!.answer).toBeNull();
    expect(approvalAnswerFor(CHAT)).toBeNull();
    // The CEO may inspect and explicitly approve the genuinely new card.
    expect(requestApprovalAnswer(CHAT,'card-B-0002','allow').ok).toBe(true);
  });
  it('never repeats a human click on the same card after not_confirmed', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'not_confirmed');
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-A-0001'));
    expect(approvalCardView(CHAT)!.answer).toMatchObject({ choice:'allow', outcome:'not_confirmed' });
    expect(approvalAnswerFor(CHAT)).toBeNull();
    expect(requestApprovalAnswer(CHAT,'card-A-0001','allow')).toMatchObject({ok:false,error:'answer_pending'});
  });
  it('does not reapply at three seconds either; each new card needs a new CEO click', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001', 'card_changed');
    await vi.advanceTimersByTimeAsync(500);
    await show(card('card-B-0002'));
    expect(approvalCardView(CHAT)!.answer).toBeNull();
    await vi.advanceTimersByTimeAsync(2500);
    await show(card('card-B-0002'));
    expect(approvalCardView(CHAT)!.answer).toBeNull();
    expect(approvalAnswerFor(CHAT)).toBeNull();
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
    expect(requestApprovalAnswer(CHAT,incomplete.id,'allow')).toMatchObject({ok:false,error:'suspicious_approval'});
    expect(requestCeoClickCardAnswer(CHAT,incomplete).ok).toBe(true);
    const delivered=approvalAnswerFor(CHAT)!;
    expect(settleApprovalAnswer(CHAT,delivered.token,'card_changed')).toBe(true);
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
  it('keeps a single human click even after many polls and leaves a later card for new consent', async () => {
    await show(card('card-A-0001'));
    await clickAndReport('card-A-0001','not_confirmed');
    for(let i=0;i<10;i++) {
      await vi.advanceTimersByTimeAsync(3000);
      await show(card('card-A-0001'));
      expect(approvalAnswerFor(CHAT)).toBeNull();
    }
    expect(requestApprovalAnswer(CHAT,'card-A-0001','allow').ok).toBe(false);
    await show(card('card-B-0002'));
    expect(requestApprovalAnswer(CHAT,'card-B-0002','allow').ok).toBe(true);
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
  it('does not automatically transfer approval to a second card with identical words', async () => {
    await show(card('card-A-0001'));
    expect(requestApprovalAnswer(CHAT, 'card-A-0001', 'allow', Date.now(), 'blanket').ok).toBe(true);
    expect(settleApprovalAnswer(CHAT, approvalAnswerFor(CHAT)!.token, 'card_changed')).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    await show(card('card-D-0004'));
    expect(requestApprovalAnswer(CHAT, 'card-D-0004', 'allow', Date.now(), 'blanket').ok).toBe(false);
  });
  it('rejects another token for the same clicked card even when the first host outcome was uncertain', async () => {
    await show(card('card-A-0001'));
    expect(requestApprovalAnswer(CHAT, 'card-A-0001', 'allow', Date.now(), () => true).ok).toBe(true);
    const first = approvalAnswerFor(CHAT)!;
    expect(settleApprovalAnswer(CHAT, first.token, 'not_confirmed')).toBe(true);
    expect(requestApprovalAnswer(CHAT, 'card-A-0001', 'allow', Date.now(), () => true))
      .toMatchObject({ ok:false, error:'answer_pending' });
    await show(card('card-B-0002'));
    expect(requestApprovalAnswer(CHAT, 'card-B-0002', 'allow', Date.now(), () => true))
      .toMatchObject({ ok:false, error:'answer_pending' });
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
