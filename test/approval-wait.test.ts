import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/main/notification-whatsapp-web.js', () => ({ sendWhatsAppWeb: vi.fn() }));
import {
  APPROVAL_ANSWER_MS, APPROVAL_FRESH_MS, APPROVAL_GONE_MS, APPROVAL_NOTICE_GRACE_MS, approvalAnswerFor, approvalCardView, approvalCardsView, approvalUnattributedChats, approvalCardWaiting, approvalWaitingChats, approvalNoticeChats, routeApprovalCard, noteApprovalCard, noteApprovalCards,
  requestApprovalAnswer, requestApprovalBlanketAnswer, approvalDecisionStatus, resetApprovalWaits, settleApprovalAnswer,
  approvalActionKey, type ApprovalWaitDeps
  , requestCeoConfirmedCardAnswer, approvalCardIdForToken
} from '../src/main/approval-wait.js';
import { APPROVAL_ANSWERED_TEXT, APPROVAL_WAITING_TEXT, hostApprovalAttemptFailed, type ApprovalCardView } from '../src/shared/approval-wait.js';

describe('host approval delivery versus acceptance', () => {
  const card = (outcome: ApprovalCardView['answer']): ApprovalCardView =>
    ({ id:'card-1234', lines:['Synthetic approval'], allow:true, answer:outcome });
  it('keeps observing after a click, since the host card may remain on screen', () => {
    expect(hostApprovalAttemptFailed(card({choice:'allow',outcome:'clicked'}))).toBe(false);
    expect(hostApprovalAttemptFailed(card({choice:'allow',outcome:null}))).toBe(false);
    expect(hostApprovalAttemptFailed(null)).toBe(false);
  });
  it('stops polling on host refusal, stale card or expiration', () => {
    for (const outcome of ['card_changed','unavailable','expired'] as const)
      expect(hostApprovalAttemptFailed(card({choice:'allow',outcome}))).toBe(true);
  });
});

// VM stress test, 2026-10-06: ChatGPT's own approval card stalled a Loop and nobody was told.

describe('approval card episodes', () => {
  let deps: ApprovalWaitDeps & { rows: Array<[string, string, string, unknown]>; notices: string[] };
  beforeEach(() => {
    resetApprovalWaits();
    const rows: Array<[string, string, string, unknown]> = [], notices: string[] = [];
    deps = {
      rows, notices,
      record: async (sessionId, progressId, text, anchor) => { rows.push([sessionId, progressId, text, anchor]); return anchor ?? { seq: 7, time: 1 }; },
      notify: sessionId => { notices.push(sessionId); },
      log: () => undefined
    };
  });

  it.each([
    { reason:'suspect_secrets', complete:true, lines:['Chat Marks Core','Tool: exec_command','Access tokens: [redigido]'] },
    { reason:'card_truncated', complete:false, lines:['Chat Marks Core','Tool: exec_command','Texto incompleto'] },
    { reason:'unrecognized_command', complete:true, lines:['Chat Marks Core','Tool: custom','Comando não reconhecido'] }
  ])('keeps held $reason blocked for ordinary API and grants only one exact CEO native card',async ({reason,complete,lines})=>{
    const now=Date.now();
    const observed={id:'held-card-1234',lines,raw:lines.join(' '),allow:true,complete};
    await noteApprovalCard('held-chat',true,'worker-session',deps,now,observed);
    routeApprovalCard('held-chat',observed.id,'held',deps,now,reason);
    const view=approvalCardView('held-chat',now)!;
    expect(view).toMatchObject({id:observed.id,heldReason:reason,route:'held',complete});
    expect(requestApprovalAnswer('held-chat',observed.id,'allow',now)).toMatchObject({ok:false,error:'suspicious_approval'});
    expect(requestApprovalAnswer('held-chat',observed.id,'allow',now,'blanket')).toMatchObject({ok:false,error:'suspicious_approval'});
    const native=requestCeoConfirmedCardAnswer('held-chat',observed,now+1);
    expect(native.ok).toBe(true);
    if(!native.ok)return;
    expect(approvalCardIdForToken('held-chat',native.token)).toBe(observed.id);
    expect(approvalAnswerFor('held-chat',now+2)).toMatchObject({cardId:observed.id,token:native.token,choice:'allow'});
    expect(approvalAnswerFor('held-chat',now+3)).toBeNull();
    expect(settleApprovalAnswer('held-chat',native.token,'clicked')).toBe(true);
    expect(requestCeoConfirmedCardAnswer('held-chat',observed,now+4)).toMatchObject({ok:false,error:'answer_pending'});
  });
  it('refuses changed, disabled and expired held cards without replacing the user consent',async()=>{
    const now=Date.now();
    const observed={id:'held-original-123',lines:['Access tokens'],allow:true,raw:'Access tokens',complete:false};
    await noteApprovalCard('held-chat',true,'worker-session',deps,now,observed);
    routeApprovalCard('held-chat',observed.id,'held',deps,now,'suspect_secrets');
    expect(requestCeoConfirmedCardAnswer('held-chat',{...observed,id:'new-card-123'},now+1).ok).toBe(false);
    expect(requestCeoConfirmedCardAnswer('held-chat',{...observed,lines:['different']},now+1).ok).toBe(false);
    // A card still being observed may be approved later; the native challenge,
    // not the age of its page episode, supplies the five-minute consent window.
    expect(requestCeoConfirmedCardAnswer('held-chat',observed,now+300_000).ok).toBe(false);
    await noteApprovalCard('held-chat',true,'worker-session',deps,now+2,{...observed,allow:false});
    expect(requestCeoConfirmedCardAnswer('held-chat',{...observed,allow:false},now+3).ok).toBe(false);
    expect(approvalAnswerFor('held-chat',now+4)).toBeNull();
  });

  it('keeps a user-selected Allow once pending past one hidden-tab 30s poll, then expires safely', async () => {
    const card = { id: 'card-hidden-tab-1', lines: ['Synthetic explicit host consent'], allow: true };
    await noteApprovalCard('hidden-chat', true, 'session', deps, 1_000, card);
    const answer = requestApprovalAnswer('hidden-chat', card.id, 'allow', 1_100);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    // A hidden tab can take a full poll interval plus scheduling jitter. The
    // original 30s timeout can expire an answer before that poll takes it.
    expect(approvalAnswerFor('hidden-chat', 32_100)).toEqual({ token: answer.token, cardId: card.id, choice: 'allow' });
    expect(approvalAnswerFor('hidden-chat', 32_101)).toBeNull();
    expect(approvalAnswerFor('hidden-chat', 1_100 + APPROVAL_ANSWER_MS)).toBeNull();
  });
  it('does not issue a second automatic token after clicked on the same card episode', async () => {
    const card = { id: 'card-automatic-1', lines: ['Tool: exec_command', 'cmd: npm test'], allow: true };
    await noteApprovalCard('auto-chat', true, 'session', deps, 1_000, card);
    const first = requestApprovalAnswer('auto-chat', card.id, 'allow', 1_001, 'blanket');
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(settleApprovalAnswer('auto-chat', first.token, 'clicked')).toBe(true);
    await noteApprovalCard('auto-chat', true, 'session', deps, 1_200, card);
    expect(requestApprovalAnswer('auto-chat', card.id, 'allow', 1_201, 'blanket').ok).toBe(false);
  });
  it('never overwrites a host answer already clicked by a person or COO', async () => {
    const card = { id: 'manual-card-1', lines: ['Tool: exec_command', 'cmd: npm test'], allow: true };
    const now = Date.now();
    await noteApprovalCard('manual-chat', true, 'session', deps, now, card);
    const manual = requestApprovalAnswer('manual-chat', card.id, 'allow', now + 1);
    expect(manual.ok).toBe(true);
    if (!manual.ok) return;
    settleApprovalAnswer('manual-chat', manual.token, 'clicked');
    expect(requestApprovalBlanketAnswer('manual-chat', card, 'grant-1')).toBe(false);
  });
  it('does not reissue Blanket consent on a different DOM id without a proved end of the episode', async () => {
    const first = { id: 'redraw-card-1', lines: ['Tool: exec_command', 'cmd: npm test'], allow: true };
    const now = Date.now();
    await noteApprovalCard('redraw-chat', true, 'session', deps, now, first);
    const sent = requestApprovalAnswer('redraw-chat', first.id, 'allow', now + 1, 'blanket');
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;
    expect(settleApprovalAnswer('redraw-chat', sent.token, 'clicked')).toBe(true);
    const redraw = { ...first, id: 'redraw-card-2' };
    await noteApprovalCard('redraw-chat', true, 'session', deps, now + 2, redraw);
    expect(requestApprovalAnswer('redraw-chat', redraw.id, 'allow', now + 3, 'blanket').ok).toBe(false);
  });

  it('writes the row at once, notices once after the grace, and rewrites the row when answered', async () => {
    await noteApprovalCard('chat', true, 'session', deps, 1_000);
    expect(approvalCardWaiting('chat', 1_000)).toBe(true);
    expect(deps.rows).toEqual([['session', expect.stringMatching(/^approval-wait:chat:/), APPROVAL_WAITING_TEXT, undefined]]);
    expect(deps.notices).toEqual([]);
    await noteApprovalCard('chat', true, 'session', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS);
    await noteApprovalCard('chat', true, 'session', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS + 10_000);
    routeApprovalCard('chat', null, 'ceo', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS + 10_000);
    expect(deps.notices).toEqual(['session']);
    expect(deps.rows).toHaveLength(1);
    await noteApprovalCard('chat', false, 'session', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS + 20_000);
    expect(approvalCardWaiting('chat', 1_000 + APPROVAL_NOTICE_GRACE_MS + 20_000)).toBe(false);
    expect(deps.rows[1]).toEqual(['session', deps.rows[0]![1], APPROVAL_ANSWERED_TEXT, { seq: 7, time: 1 }]);
  });

  it('FAIL-FIRST: does not notify before COO/CEO ownership has been resolved', async () => {
    const card = { id: 'card-routing-first', lines: ['Synthetic tool approval'], allow: true };
    await noteApprovalCard('routed-chat', true, 'session', deps, 1_000, card);
    await noteApprovalCard('routed-chat', true, 'session', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS, card);
    expect(deps.notices).toEqual([]);
  });

  it('notifies CEO for an unconfirmed rescue card even without a second browser poll', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-12T17:14:00-03:00'));
    const outbound: unknown[] = [];
    deps.outbound = notice => { outbound.push(notice); };
    const card = { id: 'rescue-card', lines: ['Tool: exec_command', 'cmd: git status'], allow: true };
    const now = Date.now();
    try {
      await noteApprovalCard('rescued-unseated-chat', true, 'rescue-session', deps, now, card);
      routeApprovalCard('rescued-unseated-chat', card.id, 'ceo', deps, now);
      expect(deps.notices).toEqual([]);
      expect(outbound).toEqual([]);
      expect(approvalAnswerFor('rescued-unseated-chat', now)).toBeNull();
      await vi.advanceTimersByTimeAsync(APPROVAL_NOTICE_GRACE_MS);
      expect(deps.notices).toEqual(['rescue-session']);
      expect(outbound).toHaveLength(1);
      expect(outbound[0]).toMatchObject({ event: 'approval-pending',
        approvals: [{ conversationId: 'rescued-unseated-chat', cardId: card.id, allow: true }] });
      expect(approvalAnswerFor('rescued-unseated-chat', Date.now())).toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(deps.notices).toHaveLength(1);
      expect(outbound).toHaveLength(1);
    } finally { resetApprovalWaits(); vi.useRealTimers(); }
  });

  it('never notifies or grants a stale card after native CEO decision or page withdrawal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-12T17:14:00-03:00'));
    const outbound: unknown[] = [];
    deps.outbound = notice => { outbound.push(notice); };
    try {
      const card = { id: 'stale-rescue-card', lines: ['Tool: exec_command'], allow: true };
      await noteApprovalCard('stale-rescue', true, 'session-B', deps, Date.now(), card);
      routeApprovalCard('stale-rescue', card.id, 'ceo', deps);
      await noteApprovalCard('stale-rescue', false, 'session-B', deps, Date.now() + APPROVAL_GONE_MS);
      await noteApprovalCard('stale-rescue', false, 'session-B', deps, Date.now() + 2 * APPROVAL_GONE_MS);
      await vi.advanceTimersByTimeAsync(APPROVAL_NOTICE_GRACE_MS);
      expect(deps.notices).toEqual([]);
      expect(outbound).toEqual([]);
      expect(approvalAnswerFor('stale-rescue', Date.now())).toBeNull();
    } finally { resetApprovalWaits(); vi.useRealTimers(); }
  });

  it('routes COO-safe cards to the chat indicator only, never to desktop or outbound channels', async () => {
    const outbound: unknown[] = [];
    deps.outbound = notice => { outbound.push(notice); };
    const card = { id: 'coo-safe-card', lines: ['Synthetic safe tool'], allow: true };
    await noteApprovalCard('coo-chat', true, 'coo-session', deps, 1_000, card);
    routeApprovalCard('coo-chat', card.id, 'coo-auto-approve', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS);
    expect(approvalWaitingChats(31_000)).toContain('coo-chat');
    expect(approvalNoticeChats(31_000)).toEqual([]);
    expect(deps.notices).toEqual([]);
    expect(outbound).toEqual([]);
  });

  it('fails closed when a new approval poll lacks card facts and rejects the previous identity', async () => {
    const card = { id: 'verified-card-one', lines: ['Safe synthetic tool'], allow: true };
    await noteApprovalCard('missing-chat', true, 'missing-session', deps, 1_000, card);
    routeApprovalCard('missing-chat', card.id, 'coo-auto-approve', deps, 1_001);
    const answer = requestApprovalAnswer('missing-chat', card.id, 'allow', 1_010);
    expect(answer.ok).toBe(true);
    await noteApprovalCard('missing-chat', true, 'missing-session', deps, 1_020, null);
    expect(approvalCardView('missing-chat', 1_020)).toBeNull();
    expect(approvalAnswerFor('missing-chat', 1_021)).toBeNull();
    expect(approvalCardWaiting('missing-chat', 1_022)).toBe(true);
    routeApprovalCard('missing-chat', card.id, 'coo-auto-approve', deps, 31_000);
    expect(approvalNoticeChats(31_000)).toEqual([]);
    routeApprovalCard('missing-chat', null, 'ceo', deps, 31_000);
    expect(approvalNoticeChats(31_000)).toEqual([{ conversationId: 'missing-chat', sessionId: 'missing-session', cardId: null }]);
  });

  it('attempts the desktop notifier only once even when it returns false after sending to phone', async () => {
    const calls: string[] = [];
    deps.notify = id => { calls.push(id); return false; };
    const card = { id: 'phone-card-one', lines: ['Review synthetic operation'], allow: true };
    await noteApprovalCard('phone-chat', true, 'phone-session', deps, 1_000, card);
    for (const now of [31_000, 32_000, 33_000]) routeApprovalCard('phone-chat', card.id, 'ceo', deps, now);
    expect(calls).toEqual(['phone-session']);
  });

  it('routes CEO cards once, groups through the notice projection and does not replay outbound', async () => {
    const outbound: unknown[] = [];
    deps.outbound = notice => { outbound.push(notice); };
    const card = { id: 'ceo-card', lines: ['Synthetic CEO review'], allow: true };
    await noteApprovalCard('ceo-chat', true, 'ceo-session', deps, 1_000, card);
    routeApprovalCard('ceo-chat', card.id, 'ceo', deps, 31_000);
    routeApprovalCard('ceo-chat', card.id, 'ceo', deps, 32_000);
    expect(approvalNoticeChats(32_000)).toEqual([{ conversationId: 'ceo-chat', sessionId: 'ceo-session', cardId: card.id }]);
    expect(deps.notices).toEqual(['ceo-session']);
    expect(outbound).toHaveLength(1);
    expect(outbound[0]).toMatchObject({ event: 'approval-pending', dedupeKey: expect.stringMatching(/^ceo-chat:ceo-card:[a-f0-9]{16}$/) });
  });

  it('routes held cards to one desktop cue without duplicating the COO reason-bearing outbound', async () => {
    const outbound: unknown[] = [];
    deps.outbound = notice => { outbound.push(notice); };
    const card = { id: 'held-card', lines: ['Synthetic held risk'], allow: true };
    await noteApprovalCard('held-chat', true, 'held-session', deps, 1_000, card);
    routeApprovalCard('held-chat', card.id, 'held', deps, 31_000);
    expect(approvalNoticeChats(31_000)).toHaveLength(1);
    expect(deps.notices).toEqual(['held-session']);
    expect(outbound).toEqual([]);
    routeApprovalCard('held-chat', card.id, 'held', deps, 32_000);
    expect(deps.notices).toHaveLength(1);
  });

  it('keeps answered/none cards out of the CEO notice projection', async () => {
    const card = { id: 'none-card', lines: ['Synthetic answered card'], allow: true };
    await noteApprovalCard('none-chat', true, 'none-session', deps, 1_000, card);
    routeApprovalCard('none-chat', card.id, 'none', deps, 31_000);
    expect(approvalWaitingChats(31_000)).toContain('none-chat');
    expect(approvalNoticeChats(31_000)).toEqual([]);
    expect(deps.notices).toEqual([]);
  });

  it('does not close and reopen one unresolved approval on short missing-card polls', async () => {
    const original = { id: 'render-one', lines: ['Allow ChatGPT to use Core?', 'Run a command'], allow: true };
    const logs: string[] = [];
    const changes: string[] = [];
    deps.log = value => logs.push(value);
    deps.changed = () => changes.push(approvalCardView('chat', 1_000)?.id || 'absent');
    await noteApprovalCard('chat', true, 'session', deps, 1_000, original);
    const progressId = deps.rows[0]![1];
    for (let now = 2_000; now < 12_000; now += 2_000) {
      await noteApprovalCard('chat', false, 'session', deps, now);
      expect(approvalCardWaiting('chat', now)).toBe(true);
      await noteApprovalCard('chat', true, 'session', deps, now + 500,
        { ...original, id: `render-${now}` });
    }
    expect(deps.rows).toHaveLength(1);
    expect(deps.rows[0]![1]).toBe(progressId);
    expect(logs.filter(line => line.includes('no longer shows'))).toEqual([]);
    expect(logs.filter(line => line.includes('redrawn, not answered'))).toEqual([]);
    expect(changes).not.toContain('absent');
    await noteApprovalCard('chat', false, 'session', deps, 13_000);
    await noteApprovalCard('chat', false, 'session', deps, 13_000 + APPROVAL_GONE_MS);
    expect(approvalCardWaiting('chat', 13_000 + APPROVAL_GONE_MS)).toBe(false);
    expect(deps.rows.at(-1)![2]).toBe(APPROVAL_ANSWERED_TEXT);
  });

  it('answered before the grace: no notice at all', async () => {
    await noteApprovalCard('chat', true, 'session', deps, 1_000);
    await noteApprovalCard('chat', false, 'session', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS - 1);
    await noteApprovalCard('chat', false, 'session', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS + 1);
    expect(deps.notices).toEqual([]);
  });

  it('a page that stopped reporting ends the hold without claiming an answer', async () => {
    await noteApprovalCard('chat', true, 'session', deps, 1_000);
    expect(approvalCardWaiting('chat', 1_000 + APPROVAL_FRESH_MS - 1)).toBe(true);
    expect(approvalCardWaiting('chat', 1_000 + APPROVAL_FRESH_MS)).toBe(false);
    // The card is seen again later: a new episode with its own row, never "answered".
    await noteApprovalCard('chat', true, 'session', deps, 1_000 + APPROVAL_FRESH_MS + 5_000);
    expect(deps.rows.map(row => row[2])).toEqual([APPROVAL_WAITING_TEXT, APPROVAL_WAITING_TEXT]);
    expect(deps.rows[0]![1]).not.toBe(deps.rows[1]![1]);
  });

  it('takes back "answered" when the same card returns at once, so a redrawn card stays one request', async () => {
    // VM, 2026-10-20: ChatGPT redrew the card; it was gone for 1.2 s. The chat said the approval
    // was answered (nobody had answered) and showed the same request again below.
    const card = { id: 'node-1', lines: ['Allow ChatGPT to use Chat On Steroids Core?', 'Start a worker.'], allow: true };
    await noteApprovalCard('chat', true, 'session', deps, 1_000, card);
    await noteApprovalCard('chat', true, 'session', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS, card);
    routeApprovalCard('chat', card.id, 'ceo', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS);
    expect(deps.notices).toEqual(['session']);
    await noteApprovalCard('chat', false, 'session', deps, 40_000);
    await noteApprovalCard('chat', true, 'session', deps, 40_000 + APPROVAL_GONE_MS - 1, { ...card, id: 'node-2' });
    const id = deps.rows[0]![1];
    expect(deps.rows.every(row => row[1] === id)).toBe(true);
    expect(deps.rows.at(-1)![2]).toBe(APPROVAL_WAITING_TEXT);
    expect(deps.notices).toEqual(['session']);
    expect(approvalCardWaiting('chat', 40_000 + APPROVAL_GONE_MS)).toBe(true);
    expect(approvalCardView('chat', 40_000 + APPROVAL_GONE_MS)?.id).toBe('node-2');

    // A real answer later still reads as answered.
    await noteApprovalCard('chat', false, 'session', deps, 60_000);
    expect(approvalCardWaiting('chat', 60_000)).toBe(true);
    await noteApprovalCard('chat', false, 'session', deps, 60_000 + APPROVAL_GONE_MS);
    expect(deps.rows.at(-1)![2]).toBe(APPROVAL_ANSWERED_TEXT);
    expect(approvalCardWaiting('chat', 60_000 + APPROVAL_GONE_MS)).toBe(false);
  });

  it('FAIL-FIRST: a fresh same-word host card after observed dismissal starts a new consent episode', async () => {
    // Reproduction of "Permitir uma vez volta toda hora": the host may ask again
    // for another tool invocation with identical words. A 4 s redraw tolerance
    // is valid while an approval is unresolved, but a confirmed dismissal must
    // fence the earlier answer and start a distinct consent episode.
    const first = { id:'card-first', lines:['Allow ChatGPT to use Chat Marks Core?', 'Run a local command.'], allow:true };
    await noteApprovalCard('chat', true, 'session', deps, 1_000, first);
    const answer = requestApprovalAnswer('chat', first.id, 'allow', 1_100);
    expect(answer.ok).toBe(true);
    if (!answer.ok) throw new Error('Unexpected missing synthetic answer');
    expect(settleApprovalAnswer('chat', answer.token, 'dismissed')).toBe(true);
    await noteApprovalCard('chat', false, 'session', deps, 2_000);
    await noteApprovalCard('chat', true, 'session', deps, 2_500, { ...first, id:'card-second' });
    expect(approvalCardView('chat', 2_500)).toMatchObject({ id:'card-second', answer:null });
    const waitingRows = deps.rows.filter(row=>row[2]===APPROVAL_WAITING_TEXT);
    expect(waitingRows).toHaveLength(2);
    // Unlike a flicker of the same unanswered card, two separate successful
    // dismissals belong to two independently reviewable consent episodes.
    expect(waitingRows[1]![1]).not.toBe(waitingRows[0]![1]);
    expect(requestApprovalAnswer('chat', 'card-first', 'allow', 2_600)).toEqual({ ok:false, error:'card_changed' });
    expect(requestApprovalAnswer('chat', 'card-second', 'allow', 2_600).ok).toBe(true);
  });

  it('accepts the host dismissal only for the old token after its card vanished, without replaying it', async () => {
    const card = { id:'first-card', lines:['Allow ChatGPT to use Chat Marks Core?', 'Write a file.'], allow:true };
    await noteApprovalCard('chat', true, 'session', deps, 1_000, card);
    const first = requestApprovalAnswer('chat', card.id, 'allow', 1_100);
    if (!first.ok) throw new Error('Synthetic card was not presented');
    await noteApprovalCard('chat', false, 'session', deps, 2_000);
    // The DOM detector waits until the card is stably gone before it can report dismissed.
    expect(settleApprovalAnswer('chat', first.token, 'dismissed')).toBe(true);
    expect(settleApprovalAnswer('chat', first.token, 'dismissed')).toBe(false);
    const second = { ...card, id:'second-card' };
    await noteApprovalCard('chat', true, 'session', deps, 2_500, second);
    expect(approvalCardView('chat', 2_500)).toMatchObject({ id:'second-card', answer:null });
    expect(new Set(deps.rows.filter(row=>row[2]===APPROVAL_WAITING_TEXT).map(row=>row[1])).size).toBe(2);
    expect(settleApprovalAnswer('chat', first.token, 'dismissed')).toBe(false);
    expect(approvalAnswerFor('chat', 2_500)).toBeNull();
    expect(requestApprovalAnswer('chat', 'first-card', 'allow', 2_600)).toEqual({ ok:false, error:'card_changed' });
  });

  it('keeps the first card receipt when a new worker card appears before its delayed host outcome', async () => {
    const now = Date.now();
    const first = { id:'worker-card-first', lines:['Allow ChatGPT to use Chat Marks Core?', 'Run command A'], allow:true };
    const second = { ...first, id:'worker-card-second', lines:['Allow ChatGPT to use Chat Marks Core?', 'Run command B'] };
    await noteApprovalCard('worker-chat', true, 'worker-session', deps, now, first);
    const filed = requestApprovalAnswer('worker-chat', first.id, 'allow', now + 1);
    if (!filed.ok) throw new Error('Expected a one-time worker card decision');
    expect(approvalAnswerFor('worker-chat', now + 2)).toMatchObject({ cardId:first.id, token:filed.token });
    await noteApprovalCard('worker-chat', true, 'worker-session', deps, now + 100, second);
    expect(approvalCardView('worker-chat', now + 100)).toMatchObject({ id:second.id, answer:null });
    expect(approvalCardIdForToken('worker-chat', filed.token)).toBe(first.id);
    expect(settleApprovalAnswer('worker-chat', filed.token, 'dismissed')).toBe(true);
    expect(approvalDecisionStatus('worker-chat', first.id)).toBe('dismissed');
    expect(settleApprovalAnswer('worker-chat', filed.token, 'dismissed')).toBe(false);
    expect(approvalCardView('worker-chat', now + 100)).toMatchObject({ id:second.id, answer:null });
    expect(approvalAnswerFor('worker-chat', now + 100)).toBeNull();
  });

  it('never restores the prior waiting progress row when a confirmed dismissal precedes a new request', async () => {
    const card = { id:'first-card', lines:['Allow ChatGPT to use Chat Marks Core?'], allow:true };
    let reads = 0;
    deps.previous = async () => {
      reads++;
      return reads === 1 ? null : { progressId:deps.rows[0]![1], anchor:{ seq:7, time:1 } };
    };
    await noteApprovalCard('chat', true, 'session', deps, 1_000, card);
    const first = requestApprovalAnswer('chat', card.id, 'deny', 1_100);
    if (!first.ok) throw new Error('Synthetic card was not presented');
    expect(settleApprovalAnswer('chat', first.token, 'dismissed')).toBe(true);
    await noteApprovalCard('chat', false, 'session', deps, 2_000);
    await noteApprovalCard('chat', true, 'session', deps, 2_500, { ...card, id:'second-card' });
    const waitingRows = deps.rows.filter(row=>row[2]===APPROVAL_WAITING_TEXT);
    expect(waitingRows).toHaveLength(2);
    expect(waitingRows[1]![1]).not.toBe(waitingRows[0]![1]);
    expect(reads).toBe(2);
  });

  it('continues the one unresolved approval through a brief card redraw after a click was not confirmed', async () => {
    const card = { id:'unresolved-first', lines:['Allow ChatGPT to use Chat Marks Core?'], allow:true };
    await noteApprovalCard('chat', true, 'session', deps, 1_000, card);
    const answer = requestApprovalAnswer('chat', card.id, 'allow', 1_100);
    if (!answer.ok) throw new Error('Synthetic card was not presented');
    expect(settleApprovalAnswer('chat', answer.token, 'not_confirmed')).toBe(true);
    await noteApprovalCard('chat', false, 'session', deps, 2_000);
    await noteApprovalCard('chat', true, 'session', deps, 3_200, { ...card, id:'unresolved-redraw' });
    expect(new Set(deps.rows.map(row=>row[1]).filter(Boolean)).size).toBe(1);
    expect(approvalCardView('chat', 3_200)).toMatchObject({ id:'unresolved-redraw', answer:null });
    expect(approvalAnswerFor('chat', 3_200)).toBeNull();
    expect(settleApprovalAnswer('chat', answer.token, 'dismissed')).toBe(false);
  });

  it('keeps an answer when a different card follows it, or the same one only after a while', async () => {
    const first = { id: 'a', lines: ['Allow ChatGPT to use Chat On Steroids Core?', 'Run one command.'], allow: true };
    const second = { id: 'b', lines: ['Allow ChatGPT to use Chat On Steroids Core?', 'Write one file.'], allow: true };
    await noteApprovalCard('chat', true, 'session', deps, 1_000, first);
    await noteApprovalCard('chat', false, 'session', deps, 2_000);
    await noteApprovalCard('chat', true, 'session', deps, 3_000, second);
    await noteApprovalCard('chat', false, 'session', deps, 4_000);
    await noteApprovalCard('chat', false, 'session', deps, 4_000 + APPROVAL_GONE_MS);
    await noteApprovalCard('chat', true, 'session', deps, 4_000 + APPROVAL_GONE_MS + 1, { ...second, id: 'c' });
    const episodes = new Set(deps.rows.map(row => row[1]));
    expect(episodes.size).toBe(3);
    // A settled missing-card gap closes the second wait; the new third wait must
    // use its own row even if the UI presents identical words.
    expect(deps.rows.filter(row => row[2] === APPROVAL_ANSWERED_TEXT)).toHaveLength(1);
  });

  it('takes over the row an earlier app run left waiting instead of adding another', async () => {
    // VM, 2026-10-20: every restart while one card waited added a "waiting" row, five in the end.
    const lookups: string[] = [];
    deps.previous = async sessionId => {
      lookups.push(sessionId);
      return { progressId: 'approval-wait:chat:earlier-run', anchor: { seq: 3, time: 5 } };
    };
    await noteApprovalCard('chat', true, 'session', deps, 1_000);
    expect(lookups).toEqual(['session']);
    expect(deps.rows).toEqual([]);
    await noteApprovalCard('chat', false, 'session', deps, 2_000);
    expect(deps.rows).toEqual([['session', 'approval-wait:chat:earlier-run', APPROVAL_ANSWERED_TEXT, { seq: 3, time: 5 }]]);
  });

  it('starts its own row when the last one was answered, belongs to another chat, or is missing', async () => {
    for (const previous of [null, { progressId: 'approval-wait:other-chat:1', anchor: { seq: 3, time: 5 } }]) {
      resetApprovalWaits();
      deps.rows.length = 0;
      deps.previous = async () => previous;
      await noteApprovalCard('chat', true, 'session', deps, 1_000);
      expect(deps.rows.map(row => row[2])).toEqual([APPROVAL_WAITING_TEXT]);
      expect(deps.rows[0]![1]).toMatch(/^approval-wait:chat:/);
    }
  });

  it('holds recovery for a chat the app has not recorded, without a row or notice', async () => {
    await noteApprovalCard('chat', true, null, deps, 1_000);
    await noteApprovalCard('chat', true, null, deps, 1_000 + APPROVAL_NOTICE_GRACE_MS);
    expect(approvalCardWaiting('chat', 1_000 + APPROVAL_NOTICE_GRACE_MS)).toBe(true);
    expect(deps.rows).toEqual([]);
    expect(deps.notices).toEqual([]);
  });

  it('keeps a worker waiting through the flicker the live log shows, and notices it once', async () => {
    // Live 2.1.44.1, 2026-10-22, worker-1 of a two-worker run: "waits" at 14:36:32.973, "no longer
    // shows" 1.531 s later, "shows the same tool approval card again" 0.764 s after that, then the
    // card stood for 85 minutes. The page polls every 2 s while the card stands.
    const logs: string[] = [];
    deps.log = message => { logs.push(message); };
    const card = { id: 'node-1', lines: ['Allow ChatGPT to use Chat Marks Core?', 'Run one command.'], allow: true };
    const start = 1_000;
    await noteApprovalCard('worker-chat', true, 'worker-session', deps, start, card);
    await noteApprovalCard('worker-chat', false, 'worker-session', deps, start + 1_531);
    await noteApprovalCard('worker-chat', true, 'worker-session', deps, start + 2_295, { ...card, id: 'node-2' });
    for (let at = start + 4_295; at < start + 10 * 60_000; at += 2_000)
      await noteApprovalCard('worker-chat', true, 'worker-session', deps, at, { ...card, id: 'node-2' });
    const end = start + 10 * 60_000;
    expect(approvalCardWaiting('worker-chat', end)).toBe(true);
    expect(approvalWaitingChats(end)).toEqual(['worker-chat']);
    expect(approvalCardView('worker-chat', end)?.id).toBe('node-2');
    // One episode and one row. No notification without a routed CEO decision.
    expect(new Set(deps.rows.map(row => row[1])).size).toBe(1);
    expect(deps.rows.at(-1)![2]).toBe(APPROVAL_WAITING_TEXT);
    expect(deps.notices).toEqual([]);
    expect(logs.filter(line => line.includes('waits for the user'))).toHaveLength(1);
    expect(logs.filter(line => line.includes('redrawn, not answered'))).toHaveLength(0);
  });

  it('keeps the episode when the redrawn card comes while "answered" is still being written', async () => {
    // The redraw poll is not serialized behind the one that saw the card go: with a slow write it
    // found no answered episode, started a new one and reset its notice clock.
    const card = { id: 'node-1', lines: ['Allow ChatGPT to use Chat Marks Core?', 'Write one file.'], allow: true };
    await noteApprovalCard('chat', true, 'session', deps, 1_000, card);
    await noteApprovalCard('chat', true, 'session', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS, card);
    routeApprovalCard('chat', card.id, 'ceo', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS);
    expect(deps.notices).toEqual(['session']);
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const record = deps.record;
    deps.record = async (...args) => { if (args[2] === APPROVAL_ANSWERED_TEXT) await slow; return record(...args); };
    const gone = noteApprovalCard('chat', false, 'session', deps, 40_000);
    await noteApprovalCard('chat', true, 'session', deps, 41_000, { ...card, id: 'node-2' });
    release();
    await gone;
    expect(approvalCardWaiting('chat', 41_000)).toBe(true);
    expect(new Set(deps.rows.map(row => row[1])).size).toBe(1);
    expect(deps.rows.at(-1)![2]).toBe(APPROVAL_WAITING_TEXT);
    expect(deps.notices).toEqual(['session']);
  });

  it('does not retry the notifier after the focused window has already sent phone push', async () => {
    let focused = true;
    let phoneCalls = 0;
    deps.notify = sessionId => { phoneCalls++; if (focused) return false; deps.notices.push(sessionId); return true; };
    await noteApprovalCard('chat', true, 'session', deps, 1_000);
    await noteApprovalCard('chat', true, 'session', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS);
    routeApprovalCard('chat', null, 'ceo', deps, 1_000 + APPROVAL_NOTICE_GRACE_MS);
    await noteApprovalCard('chat', true, 'session', deps, 3_000 + APPROVAL_NOTICE_GRACE_MS);
    routeApprovalCard('chat', null, 'ceo', deps, 3_000 + APPROVAL_NOTICE_GRACE_MS);
    expect(deps.notices).toEqual([]);
    focused = false;
    await noteApprovalCard('chat', true, 'session', deps, 5_000 + APPROVAL_NOTICE_GRACE_MS);
    await noteApprovalCard('chat', true, 'session', deps, 7_000 + APPROVAL_NOTICE_GRACE_MS);
    routeApprovalCard('chat', null, 'ceo', deps, 7_000 + APPROVAL_NOTICE_GRACE_MS);
    expect(deps.notices).toEqual([]);
    expect(phoneCalls).toBe(1);
  });
});

// The sidebar's Inbox ranks every chat, not only the open one, so the list carries the waits.
describe('the session list view', () => {
  beforeEach(() => resetApprovalWaits());
  afterEach(() => { vi.useRealTimers(); resetApprovalWaits(); });

  it('lists the chats whose card waits and drops one once answered or no longer reported, saying so each time', async () => {
    vi.useFakeTimers();
    const changes: string[] = [];
    const deps: ApprovalWaitDeps = { record: async () => ({ seq: 1, time: 1 }), notify: () => undefined, log: () => undefined,
      changed: () => { changes.push('changed'); } };
    await noteApprovalCard('answered', true, 'session-a', deps, 1_000);
    await noteApprovalCard('unrecorded', true, null, deps, 1_000);
    expect(approvalWaitingChats(1_000).sort()).toEqual(['answered', 'unrecorded']);
    expect(changes).toHaveLength(2);
    // Another poll of the same card changes nothing.
    await noteApprovalCard('answered', true, 'session-a', deps, 3_000);
    expect(changes).toHaveLength(2);
    await noteApprovalCard('answered', false, 'session-a', deps, 5_000);
    expect(approvalWaitingChats(5_000)).toEqual(['unrecorded']);
    expect(changes).toHaveLength(3);
    // A page that stopped reporting: the same freshness rule as the recovery hold, and one push
    // when it runs out, because no poll is left to cause one.
    expect(approvalWaitingChats(1_000 + APPROVAL_FRESH_MS - 1)).toEqual(['unrecorded']);
    expect(approvalWaitingChats(1_000 + APPROVAL_FRESH_MS)).toEqual([]);
    await vi.advanceTimersByTimeAsync(APPROVAL_FRESH_MS);
    expect(changes).toHaveLength(4);
  });

  it('pushes the list once the wait has gone stale, even when its timer fires a moment early', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const pushed: string[][] = [];
    const deps: ApprovalWaitDeps = { record: async () => ({ seq: 1, time: 1 }), notify: () => undefined, log: () => undefined,
      changed: () => { pushed.push(approvalWaitingChats()); } };
    // The poll's clock reads 20 ms past the timer's start: the timer comes due 20 ms before the wait goes stale.
    await noteApprovalCard('chat', true, null, deps, 20);
    expect(pushed).toEqual([['chat']]);
    await vi.advanceTimersByTimeAsync(APPROVAL_FRESH_MS);
    // Due, but the wait is still fresh: a push now would say waiting, with nothing left to push again.
    expect(approvalWaitingChats()).toEqual(['chat']);
    await vi.advanceTimersByTimeAsync(20);
    expect(approvalWaitingChats()).toEqual([]);
    expect(pushed.at(-1)).toEqual([]);
    expect(pushed).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(APPROVAL_FRESH_MS);
    expect(pushed).toHaveLength(2);
  });
});

// The maintainer asked to answer the card from the app (2026-10-14). The app only ever relays a
// person's click, for the exact card it showed them; it never answers on its own.
describe('answering the card from the app', () => {
  let deps: ApprovalWaitDeps;
  const card = (id: string, allow = true) => ({ id, lines: ['Gmail', 'Allow ChatGPT to use Gmail?', 'Creates a draft.'], allow });
  beforeEach(() => {
    resetApprovalWaits();
    deps = { record: async () => ({ seq: 1, time: 1 }), notify: () => undefined, log: () => undefined };
  });
  it('keeps two simultaneous identical-word cards independent, including unseated CEO consent', async () => {
    const now=Date.now();
    const a={id:'card-independent-A',lines:['Chat Marks Core','Tool: exec_command','preservarei isTrusted+native'],
      allow:true,complete:false,raw:'identical action'};
    const b={...a,id:'card-independent-B'};
    await noteApprovalCards('chat-multicard',true,null,deps,now,[a,b]);
    routeApprovalCard('chat-multicard',a.id,'held',deps,now,'suspect_secrets');
    routeApprovalCard('chat-multicard',b.id,'held',deps,now,'unattributed');
    expect(approvalUnattributedChats(now)).toContain('chat-multicard');
    expect(approvalCardsView('chat-multicard',now).map(card=>card.id)).toEqual([a.id,b.id]);
    expect(approvalCardsView('chat-multicard',now)[1]).toMatchObject({route:'held',heldReason:'unattributed'});
    expect(requestApprovalAnswer('chat-multicard',b.id,'allow',now+1))
      .toMatchObject({ok:false,error:'suspicious_approval'});
    const approvedA=requestCeoConfirmedCardAnswer('chat-multicard',a,now+1);
    expect(approvedA.ok).toBe(true);
    const stillB=approvalCardsView('chat-multicard',now+2)[1];
    expect(stillB).toMatchObject({id:b.id,answer:null});
    const approvedB=requestCeoConfirmedCardAnswer('chat-multicard',b,now+3);
    expect(approvedB.ok).toBe(true);
    if(!approvedA.ok || !approvedB.ok)return;
    expect(approvedA.token).not.toBe(approvedB.token);
    const delivered=[approvalAnswerFor('chat-multicard',now+4),approvalAnswerFor('chat-multicard',now+5)];
    expect(delivered.map(item=>item?.cardId).sort()).toEqual([a.id,b.id]);
    expect(approvalAnswerFor('chat-multicard',now+6)).toBeNull();
    expect(settleApprovalAnswer('chat-multicard',approvedB.token,'dismissed')).toBe(true);
    expect(approvalDecisionStatus('chat-multicard',b.id,now+7)).toBe('dismissed');
    expect(approvalDecisionStatus('chat-multicard',a.id,now+7)).toBe('pending');
    expect(requestCeoConfirmedCardAnswer('chat-multicard',a,now+8))
      .toMatchObject({ok:false,error:'answer_pending'});
    expect(requestCeoConfirmedCardAnswer('chat-multicard',b,now+8))
      .toMatchObject({ok:false,error:'answer_pending'});
  });
  it('retains first-seen card order on reverse polls and never transfers a token to another ID',async()=>{
    const now=Date.now();
    const a={id:'card-poll-A',lines:['same visible words'],raw:'same visible words',allow:true,complete:false};
    const b={...a,id:'card-poll-B'};
    await noteApprovalCards('chat-two-polls',true,'worker-session',deps,now,[a,b]);
    await noteApprovalCards('chat-two-polls',true,'worker-session',deps,now+500,[b,a]);
    expect(approvalCardsView('chat-two-polls',now+500).map(card=>card.id)).toEqual([a.id,b.id]);
    const onlyB=requestApprovalAnswer('chat-two-polls',b.id,'deny',now+501);
    expect(onlyB.ok).toBe(true);
    if(!onlyB.ok)return;
    expect(approvalAnswerFor('chat-two-polls',now+502)).toMatchObject({token:onlyB.token,cardId:b.id,choice:'deny'});
    expect(approvalCardsView('chat-two-polls',now+503)[0]).toMatchObject({id:a.id,answer:null});
    expect(settleApprovalAnswer('chat-two-polls',onlyB.token,'dismissed')).toBe(true);
    expect(approvalCardsView('chat-two-polls',now+504)[0]).toMatchObject({id:a.id,answer:null});
  });
  it('does not flicker or discard either card when A and B alternate in consecutive one-card polls',async()=>{
    const now=Date.now();
    const a={id:'alternating-card-a',lines:['Same worker request'],raw:'Same worker request',allow:true,complete:false};
    const b={...a,id:'alternating-card-b'};
    await noteApprovalCards('chat-alternating',true,'worker-session',deps,now,[a]);
    await noteApprovalCards('chat-alternating',true,'worker-session',deps,now+900,[b]);
    expect(approvalCardsView('chat-alternating',now+901).map(item=>item.id)).toEqual([a.id,b.id]);
    await noteApprovalCards('chat-alternating',true,'worker-session',deps,now+1800,[a]);
    await noteApprovalCards('chat-alternating',true,'worker-session',deps,now+2700,[b]);
    expect(approvalCardsView('chat-alternating',now+2701).map(item=>item.id)).toEqual([a.id,b.id]);
    routeApprovalCard('chat-alternating',b.id,'held',deps,now+2702,'parallel_card');
    const approved=requestCeoConfirmedCardAnswer('chat-alternating',b,now+2703);
    expect(approved.ok).toBe(true);
    if(approved.ok){
      expect(approvalAnswerFor('chat-alternating',now+2704)).toMatchObject({cardId:b.id,token:approved.token});
      expect(approvalCardsView('chat-alternating',now+2705)[0]).toMatchObject({id:a.id,answer:null});
    }
  });
  it('does not let an earlier identical card block the independently observed survivor after its dismissal',async()=>{
    const now=Date.now();
    const a={id:'independent-first',lines:['Same worker instruction'],raw:'Same worker instruction',allow:true,complete:false};
    const b={...a,id:'independent-second'};
    await noteApprovalCards('chat-survivor',true,'worker-session',deps,now,[a,b]);
    routeApprovalCard('chat-survivor',a.id,'held',deps,now,'needs_ceo');
    routeApprovalCard('chat-survivor',b.id,'held',deps,now,'needs_ceo');
    const first=requestCeoConfirmedCardAnswer('chat-survivor',a,now+1);
    expect(first.ok).toBe(true);
    if(!first.ok)return;
    expect(approvalAnswerFor('chat-survivor',now+2)?.cardId).toBe(a.id);
    expect(settleApprovalAnswer('chat-survivor',first.token,'dismissed')).toBe(true);
    await noteApprovalCards('chat-survivor',true,'worker-session',deps,now+3,[b]);
    // While A is inside the React redraw grace, both identities remain stable.
    expect(approvalCardsView('chat-survivor',now+4).map(card=>card.id)).toEqual([a.id,b.id]);
    // A stayed absent beyond grace; B takes the primary slot and retains its own
    // firstSeenAt, and the CEO may still confirm B despite identical prose.
    const promotedAt=now+APPROVAL_GONE_MS+10;
    await noteApprovalCards('chat-survivor',true,'worker-session',deps,promotedAt,[b]);
    const survivor=approvalCardsView('chat-survivor',promotedAt+1);
    expect(survivor.map(card=>card.id)).toEqual([b.id]);
    expect(survivor[0]).toMatchObject({route:'held',answer:null});
    const second=requestCeoConfirmedCardAnswer('chat-survivor',b,promotedAt+2);
    expect(second.ok).toBe(true);
    if(second.ok)expect(approvalAnswerFor('chat-survivor',promotedAt+3)?.cardId).toBe(b.id);
  });
  it('deduplicates repeated CEO clicks across remounted, truncated worker cards', async () => {
    const now = Date.now();
    const clipped = { id: 'worker-render-1', allow: true, complete: false,
      lines: ['Chat Marks Core', 'Permitir usar o conector?', 'Finaliza um worker e envia um relatório ' + 'x'.repeat(255)] };
    expect(approvalActionKey(clipped)).toBeNull();
    await noteApprovalCard('worker', true, 'worker-session', deps, now, clipped);
    const first = requestApprovalAnswer('worker', clipped.id, 'allow', now + 1);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(settleApprovalAnswer('worker', first.token, 'clicked')).toBe(true);
    for (let step = 2; step < 12; step++) {
      const replacement = { ...clipped, id: `worker-render-${step}` };
      await noteApprovalCard('worker', true, 'worker-session', deps, now + step * 180, replacement);
      expect(requestApprovalAnswer('worker', replacement.id, 'allow', now + step * 180 + 1))
        .toEqual({ ok: false, error: 'answer_pending' });
    }
    expect(requestApprovalAnswer('worker', 'worker-render-11', 'allow', now + 20_000))
      .toEqual({ ok: false, error: 'answer_pending' });
  });
  it('never matches different actions by prose, and separates verified host dismissals', async () => {
    const now = Date.now();
    const c = { id: 'verified-one', allow: true, complete: true,
      lines: ['Chat Marks Core (marcos)', 'Tool: exec_command', 'cmd: git status'],
      raw: '{"cmd":"git status","workdir":"/repo/a"}' };
    expect(approvalActionKey(c)).toBe(approvalActionKey({ ...c, id: 'verified-two' }));
    expect(approvalActionKey(c)).not.toBe(approvalActionKey({ ...c, lines: [...c.lines, 'Summary changed'] }));
    expect(approvalActionKey(c)).not.toBe(approvalActionKey({ ...c, raw: '{"cmd":"git status","workdir":"/repo/b"}' }));
    expect(approvalActionKey({ ...c, raw: undefined })).toBeNull();
    expect(approvalActionKey({ ...c, lines: ['Chat Marks Core (marcos)', 'Tool: exec_command', 'cmd: rm -rf /'] })).toBeNull();
    expect(approvalActionKey({ ...c, lines: ['Other Connector', 'Tool: exec_command', 'cmd: git status'] })).toBeNull();
    const first = { ...c, complete: false };
    expect(approvalActionKey(first)).toBeNull();
    await noteApprovalCard('independent', true, 'session', deps, now, c);
    const answer = requestApprovalAnswer('independent', c.id, 'allow', now + 1);
    if (!answer.ok) throw new Error('missing initial consent');
    expect(settleApprovalAnswer('independent', answer.token, 'dismissed')).toBe(true);
    await noteApprovalCard('independent', false, 'session', deps, now + 2);
    await noteApprovalCard('independent', true, 'session', deps, now + 3, { ...c, id: 'verified-two' });
    expect(requestApprovalAnswer('independent', 'verified-two', 'allow', now + 4).ok).toBe(true);
  });

  it('never retries Allow after a different complete raw payload or workdir with the same command', async () => {
    const now = Date.now();
    const first = { id: 'workdir-a', allow: true, complete: true,
      lines: ['Chat Marks Core (marcos)', 'Tool: exec_command', 'cmd: git status'],
      raw: '{"cmd":"git status","workdir":"/repo/a"}' };
    await noteApprovalCard('different-workdir', true, 'session-a', deps, now, first);
    const answer = requestApprovalAnswer('different-workdir', first.id, 'allow', now + 1);
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(approvalAnswerFor('different-workdir', now + 2)?.token).toBe(answer.token);
    expect(settleApprovalAnswer('different-workdir', answer.token, 'card_changed')).toBe(true);
    const other = { ...first, id: 'workdir-b', raw: '{"cmd":"git status","workdir":"/repo/b"}' };
    await noteApprovalCard('different-workdir', true, 'session-a', deps, now + 4_000, other);
    expect(approvalAnswerFor('different-workdir', now + 4_001)).toBeNull();
    expect(approvalCardView('different-workdir', now + 4_001)?.answer).toBeNull();
    expect(requestApprovalAnswer('different-workdir', other.id, 'allow', now + 4_002).ok).toBe(true);
  });

  it('publishes the first card before the initial session-list update, so approval works without opening chat', async () => {
    const snapshots: Array<ReturnType<typeof approvalCardView>> = [];
    deps.changed = () => { snapshots.push(approvalCardView('chat', 1_000)); };
    await noteApprovalCard('chat', true, 'worker-session', deps, 1_000, card('first-card'));
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({ id: 'first-card', answer: null });
    const asked = requestApprovalAnswer('chat', 'first-card', 'allow', 1_010);
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;
    expect(approvalAnswerFor('chat', 1_020)).toMatchObject({ token: asked.token, choice: 'allow' });
  });

  it('notifies the interface of a replaced card before its old approval can be replayed', async () => {
    const snapshots: Array<ReturnType<typeof approvalCardView>> = [];
    deps.changed = () => { snapshots.push(approvalCardView('chat', 1_050)); };
    await noteApprovalCard('chat', true, 'worker-session', deps, 1_000, card('first-card'));
    const first = requestApprovalAnswer('chat', 'first-card', 'allow', 1_010);
    if (!first.ok) throw new Error('initial card missing');
    await noteApprovalCard('chat', true, 'worker-session', deps, 1_050, card('replacement-card'));
    expect(snapshots.map(view => view?.id)).toEqual(['first-card', 'replacement-card']);
    expect(approvalAnswerFor('chat', 1_060)).toBeNull();
    expect(approvalDecisionStatus('chat', 'first-card', 1_060)).toBe('card_changed');
    expect(requestApprovalAnswer('chat', 'first-card', 'allow', 1_060)).toEqual({ ok: false, error: 'card_changed' });
  });

  it('FAIL-FIRST: invalidates an answer when the same card id changes words or Allow capability', async () => {
    const original = card('same-dom-id');
    await noteApprovalCard('chat', true, 'session', deps, 1_000, original);
    const answer = requestApprovalAnswer('chat', original.id, 'allow', 1_010);
    if (!answer.ok) throw new Error('initial answer not filed');
    await noteApprovalCard('chat', true, 'session', deps, 1_020,
      { ...original, lines: [...original.lines, 'Different operation'] });
    expect(approvalAnswerFor('chat', 1_030)).toBeNull();
    expect(approvalDecisionStatus('chat', original.id, 1_030)).toBe('card_changed');
    const replacement = { ...original, allow: false };
    await noteApprovalCard('chat', true, 'session', deps, 1_040, replacement);
    expect(approvalCardView('chat', 1_040)).toMatchObject({ id: original.id, allow: false, answer: null });
    expect(requestApprovalAnswer('chat', original.id, 'allow', 1_050).ok).toBe(false);
  });

  it('FAIL-FIRST: clears the last readable card when the page reports an unreadable waiting card', async () => {
    const original = card('readable-card');
    await noteApprovalCard('chat', true, 'worker-session', deps, 1_000, original);
    const answer = requestApprovalAnswer('chat', original.id, 'allow', 1_010);
    if (!answer.ok) throw new Error('initial card missing');
    await noteApprovalCard('chat', true, 'worker-session', deps, 1_050, null);
    expect(approvalCardView('chat', 1_060)).toBeNull();
    expect(approvalAnswerFor('chat', 1_060)).toBeNull();
    expect(approvalDecisionStatus('chat', original.id, 1_060)).toBe('card_changed');
  });

  it('isolates concurrent worker approvals, refusals, reconnection and cancellation', async () => {
    const a = card('worker-a'), b = card('worker-b');
    await Promise.all([
      noteApprovalCard('chat-a', true, 'session-a', deps, 1_000, a),
      noteApprovalCard('chat-b', true, 'session-b', deps, 1_000, b)
    ]);
    const first = requestApprovalAnswer('chat-a', a.id, 'deny', 1_100);
    const second = requestApprovalAnswer('chat-b', b.id, 'allow', 1_100);
    if (!first.ok || !second.ok) throw new Error('Concurrent requests were not created');
    expect(requestApprovalAnswer('chat-a', a.id, 'allow', 1_150)).toEqual({ ok: false, error: 'answer_pending' });
    expect(approvalAnswerFor('chat-a', 1_200)?.token).toBe(first.token);
    expect(approvalAnswerFor('chat-b', 1_200)?.token).toBe(second.token);
    expect(settleApprovalAnswer('chat-a', second.token, 'dismissed')).toBe(false);
    expect(settleApprovalAnswer('chat-a', first.token, 'dismissed')).toBe(true);
    await noteApprovalCard('chat-a', false, 'session-a', deps, 1_300);
    expect(approvalAnswerFor('chat-a', 1_310)).toBeNull();
    expect(approvalAnswerFor('chat-b', 1_310)).toBeNull();
    // A reconnect sees the same pending request but never receives the already-exposed token again.
    await noteApprovalCard('chat-b', true, 'session-b', deps, 1_400, b);
    expect(approvalAnswerFor('chat-b', 1_410)).toBeNull();
    // A new page/session cannot inherit the prior delivery after the wait is reset.
    resetApprovalWaits();
    await noteApprovalCard('chat-b', true, 'session-b', deps, 2_000, card('new-session-card'));
    expect(approvalAnswerFor('chat-b', 2_010)).toBeNull();
    expect(settleApprovalAnswer('chat-b', second.token, 'dismissed')).toBe(false);
  });

  it('shows the card the page reported and relays one answer for exactly that card', async () => {
    await noteApprovalCard('chat', true, 'session', deps, 1_000, card('c1'));
    expect(approvalCardView('chat', 1_000)).toMatchObject({ id: 'c1', lines: ['Gmail', 'Allow ChatGPT to use Gmail?', 'Creates a draft.'], allow: true, answer: null });
    expect(approvalAnswerFor('chat', 1_000)).toBeNull();
    const asked = requestApprovalAnswer('chat', 'c1', 'deny', 1_100);
    expect(asked).toMatchObject({ ok: true });
    const token = asked.ok ? asked.token : '';
    expect(approvalAnswerFor('chat', 1_200)).toEqual({ token, cardId: 'c1', choice: 'deny' });
    expect(approvalAnswerFor('chat', 1_201)).toBeNull();
    // A second click while the first is on its way changes nothing.
    expect(requestApprovalAnswer('chat', 'c1', 'allow', 1_300)).toEqual({ ok: false, error: 'answer_pending' });
    expect(settleApprovalAnswer('chat', 'not-the-token', 'clicked')).toBe(false);
    expect(settleApprovalAnswer('chat', token, 'clicked')).toBe(true);
    expect(approvalAnswerFor('chat', 1_500)).toBeNull();
    expect(approvalCardView('chat', 1_500)?.answer).toMatchObject({ choice: 'deny', outcome: 'clicked' });
    expect(approvalDecisionStatus('chat', 'c1', 1_500)).toBe('clicked');
    await noteApprovalCard('chat', false, 'session', deps, 1_600);
    expect(approvalDecisionStatus('chat', 'c1', 1_700)).toBe('clicked');
  });

  it('refuses a stale card, a missing card and Allow where ChatGPT itself disabled it', async () => {
    expect(requestApprovalAnswer('chat', 'c1', 'deny', 1_000)).toEqual({ ok: false, error: 'no_card' });
    await noteApprovalCard('chat', true, 'session', deps, 1_000, card('c1', false));
    expect(requestApprovalAnswer('chat', 'c1', 'allow', 1_100)).toEqual({ ok: false, error: 'allow_unavailable' });
    expect(requestApprovalAnswer('chat', 'old-card', 'deny', 1_100)).toEqual({ ok: false, error: 'card_changed' });
    expect(requestApprovalAnswer('chat', 'c1', 'always' as never, 1_100)).toEqual({ ok: false, error: 'bad_choice' });
  });

  it('drops an answer for a card that was replaced or one the page never took', async () => {
    await noteApprovalCard('chat', true, 'session', deps, 1_000, card('c1'));
    const first = requestApprovalAnswer('chat', 'c1', 'allow', 1_100);
    expect(first.ok).toBe(true);
    // ChatGPT shows a different card: the answer for the old one must never reach it.
    await noteApprovalCard('chat', true, 'session', deps, 1_200, card('c2'));
    expect(approvalAnswerFor('chat', 1_200)).toBeNull();
    expect(approvalCardView('chat', 1_200)).toMatchObject({ id: 'c2', answer: null });
    const second = requestApprovalAnswer('chat', 'c2', 'deny', 1_300);
    expect(second.ok).toBe(true);
    expect(approvalAnswerFor('chat', 1_300 + APPROVAL_ANSWER_MS)).toBeNull();
    expect(approvalCardView('chat', 1_300 + APPROVAL_ANSWER_MS)?.answer).toMatchObject({ choice: 'deny', outcome: 'expired' });
  });
});

describe('the page detector', () => {
  const source = readFileSync(new URL('../extension/chatgpt-dom.js', import.meta.url), 'utf8');
  let dom: JSDOM;
  let api: { approvalWaiting(): boolean; approvalCard(): null | { node: Element; lines: string[]; allow: boolean }; answerApprovalCard(node: Element, choice: string): string | Promise<string> };
  beforeEach(() => {
    dom = new JSDOM('<main></main>', { url: 'https://chatgpt.com/c/chat', runScripts: 'outside-only', pretendToBeVisual: true });
    Object.defineProperty(dom.window.HTMLElement.prototype, 'getClientRects', {
      value(this: HTMLElement) { return this.closest('[hidden]') ? [] : [{ width: 10, height: 10 }]; }
    });
    dom.window.eval(source);
    api = (dom.window as unknown as { CLF_DOM: typeof api }).CLF_DOM;
  });
  afterEach(() => { dom.window.close(); vi.restoreAllMocks(); });

  // The live card's shape on 2026-10-06 (German UI), reduced to its structure.
  const card = (buttons = '<button>Ablehnen</button><button>Einmal zulassen</button>') =>
    `<div data-codex-approval-surface="true"><div role="alert"><p>ChatGPT erlauben, Chat Marks Core zu verwenden?</p></div>${buttons}</div>`;

  it('sees a waiting card in any language and nothing without one', () => {
    expect(api.approvalWaiting()).toBe(false);
    dom.window.document.querySelector('main')!.innerHTML = card();
    expect(api.approvalWaiting()).toBe(true);
  });

  // The live card's buttons on 2026-10-14 (German UI, Gmail): Deny carries an Esc key hint, Allow
  // once a Return hint, with a menu of further options beside it. No label is read.
  const liveCard = (allowDisabled = false) => `<div data-codex-approval-surface="true"><div role="alert" aria-atomic="true">
    <div><div><svg></svg><span>Gmail</span></div><div><div>ChatGPT erlauben, Gmail zu verwenden?</div>
    <div>Erstellt einen Entwurf. <button aria-haspopup="dialog">Details anzeigen</button></div></div></div></div>
    <div><div><button>Ablehnen<span><kbd>Esc</kbd></span></button>
    <div><button ${allowDisabled ? 'disabled' : ''}><span>Einmal zulassen</span><span><kbd>⏎</kbd></span></button><button aria-haspopup="menu" aria-label="Genehmigungsoptionen"></button></div></div></div></div>`;

  it('reads the card\'s words without its buttons, and whether Allow once can be pressed', () => {
    const main = dom.window.document.querySelector('main')!;
    main.innerHTML = liveCard();
    expect(api.approvalCard()).toMatchObject({ lines: ['Gmail', 'ChatGPT erlauben, Gmail zu verwenden?', 'Erstellt einen Entwurf.'], allow: true });
    main.innerHTML = liveCard(true);
    expect(api.approvalCard()?.allow).toBe(false);
    main.innerHTML = '';
    expect(api.approvalCard()).toBeNull();
  });

  // Rows the live card may also produce: a term or value wrapped in its own div, two terms in a row,
  // a term and a value in different rows, and a value too long to share a line with its label.
  it('pairs a label only with the value of its own row, keeps wrapped parts together and never cuts a value', () => {
    const long = 'v'.repeat(290);
    dom.window.document.querySelector('main')!.innerHTML = `<div data-codex-approval-surface="true"><div role="alert"><dl>
      <div class="grid"><dt><div>Ordner</div></dt><dd><div>C:/demo</div></dd></div>
      <div class="grid"><dt>Schlüssel</dt><dd><div>Access</div><div>key</div></dd></div>
      <div class="grid"><dt>Erster</dt><dt>Zweiter</dt><dd>Wert</dd></div>
      <div class="grid"><dt>Allein</dt></div><div class="grid"><dd>Fremd</dd></div>
      <div class="grid"><dt>Beschreibung lang</dt><dd>${long}</dd></div></dl></div>
      <button>Ablehnen<kbd>Esc</kbd></button><button>Einmal zulassen<kbd>⏎</kbd></button></div>`;
    expect(api.approvalCard()?.lines).toEqual(['Ordner: C:/demo', 'Schlüssel: Access key', 'Erster', 'Zweiter: Wert', 'Allein', 'Fremd', 'Beschreibung lang', long]);
  });

  // The live card on 2026-10-25 (German UI, a key-shaped value in the request) lists the shared data
  // as a <dl>: a label and its value in one grid row. Read as one block they ran together into
  // "Zugangsschlüsselsk-proj-…" in the app's copy of the card.
  it('keeps a shared-data label and its value apart', () => {
    dom.window.document.querySelector('main')!.innerHTML = `<div data-codex-approval-surface="true"><div role="alert">
      <div>ChatGPT erlauben, Chat On Steroids Core zu verwenden?</div><div>Zu den geteilten Daten gehören:</div>
      <dl class="@container"><div class="grid"><dt>Zugangsschlüssel</dt><dd><span class="min-w-0"><span>sk-proj-FAKE0123</span></span></dd></div>
      <div class="grid"><dt>Befehl</dt><dd><span>echo test</span></dd></div>
      <div class="grid"><dd>ohne Label</dd></div><div class="grid"><dt>Nur Label</dt></div></dl></div>
      <button>Ablehnen<kbd>Esc</kbd></button><button>Einmal zulassen<kbd>⏎</kbd></button></div>`;
    expect(api.approvalCard()?.lines).toEqual(['ChatGPT erlauben, Chat On Steroids Core zu verwenden?', 'Zu den geteilten Daten gehören:',
      'Zugangsschlüssel: sk-proj-FAKE0123', 'Befehl: echo test', 'ohne Label', 'Nur Label']);
  });

  it('presses Deny or Allow once by their key hints, never the options menu, and only on that card', async () => {
    vi.useFakeTimers();
    try {
    const main = dom.window.document.querySelector('main')!;
    main.innerHTML = liveCard();
    const clicks: string[] = [];
    for (const button of main.querySelectorAll('button')) button.addEventListener('click', () => clicks.push(button.textContent!.replace(/\s+/g, ' ').trim() || button.getAttribute('aria-label')!));
    const found = api.approvalCard()!;
    const deny = api.answerApprovalCard(found.node, 'deny');
    const allow = api.answerApprovalCard(found.node, 'allow');
    await vi.advanceTimersByTimeAsync(9_000);
    expect(await deny).toBe('not_confirmed');
    expect(await allow).toBe('not_confirmed');
    expect(clicks).toEqual(['AblehnenEsc', 'Einmal zulassen⏎']);
    expect(await api.answerApprovalCard(found.node, 'always')).toBe('unavailable');
    main.innerHTML = liveCard(true);
    expect(await api.answerApprovalCard(api.approvalCard()!.node, 'allow')).toBe('unavailable');
    // A card that is gone, or another one, is never answered by the old reference.
    const old = api.approvalCard()!.node;
    main.innerHTML = liveCard();
    expect(await api.answerApprovalCard(old, 'deny')).toBe('card_changed');
    } finally { vi.useRealTimers(); }
  });

  it('does not confuse an ignored React click with host acceptance', async () => {
    vi.useFakeTimers();
    try {
      const main = dom.window.document.querySelector('main')!;
      main.innerHTML = liveCard();
      let clicks = 0;
      main.querySelectorAll('button')[2]!.addEventListener('click', () => { clicks++; });
      const attempt = api.answerApprovalCard(api.approvalCard()!.node, 'allow');
      await vi.advanceTimersByTimeAsync(9_000);
      expect(await attempt).toBe('not_confirmed');
      expect(clicks).toBe(1);
      expect(api.approvalWaiting()).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('recognizes removal of the pressed card when a different worker card replaces it immediately', async () => {
    vi.useFakeTimers();
    try {
      const main = dom.window.document.querySelector('main')!;
      main.innerHTML = liveCard();
      const first = api.approvalCard()!;
      let firstClicks = 0;
      let nextClicks = 0;
      const allow = [...main.querySelectorAll('button')].find(button => button.textContent.includes('⏎'))!;
      allow.addEventListener('click', () => {
        firstClicks++;
        main.innerHTML = liveCard().replace('Erstellt einen Entwurf.', 'Erstellt um segundo pedido diferente.');
        const nextAllow = [...main.querySelectorAll('button')].find(button => button.textContent.includes('⏎'))!;
        nextAllow.addEventListener('click', () => { nextClicks++; });
      });
      const outcome = api.answerApprovalCard(first.node, 'allow');
      await vi.advanceTimersByTimeAsync(9_000);
      expect(await outcome).toBe('dismissed');
      expect(firstClicks).toBe(1);
      expect(nextClicks).toBe(0);
      expect(api.approvalWaiting()).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('reports only the pressed node removal, without confusing an identical replacement with that node', async () => {
    try {
      const main = dom.window.document.querySelector('main')!;
      main.innerHTML = liveCard();
      const first = [...main.querySelectorAll('button')].find(b => b.textContent.includes('Esc'))!;
      first.addEventListener('click', () => { main.innerHTML = ''; });
      const attempt = api.answerApprovalCard(api.approvalCard()!.node, 'deny');
      expect(await attempt).toBe('dismissed');
      expect(api.approvalWaiting()).toBe(false);
      main.innerHTML = liveCard();
      [...main.querySelectorAll('button')].find(b => b.textContent.includes('Esc'))!.addEventListener('click', () => {
        main.innerHTML = '';
        setTimeout(() => { main.innerHTML = liveCard(); }, 1_200);
      });
      const redrawn = api.answerApprovalCard(api.approvalCard()!.node, 'deny');
      // A different node is an independent request even when the words match.
      // The pressed node is gone; the new node must remain untouched.
      expect(await redrawn).toBe('dismissed');
      expect(api.approvalWaiting()).toBe(true);
    } finally { vi.useRealTimers(); }
  }, 20_000);

  it('does not invent a persistent action when a native options menu is present but its choices are not exposed', async () => {
    const main = dom.window.document.querySelector('main')!;
    main.innerHTML = liveCard();
    const menu = main.querySelector('button[aria-haspopup="menu"]')!;
    let menuClicks = 0;
    menu.addEventListener('click', () => { menuClicks++; });
    const found = api.approvalCard()!;
    expect(found).toMatchObject({ allow: true });
    expect(await api.answerApprovalCard(found.node, 'always')).toBe('unavailable');
    expect(menuClicks).toBe(0);
    main.innerHTML = liveCard(true);
    expect(await api.answerApprovalCard(api.approvalCard()!.node, 'always')).toBe('unavailable');
    expect(menuClicks).toBe(0);
  });

  it('ignores an answered card, a hidden one and one on a kept page', () => {
    const main = dom.window.document.querySelector('main')!;
    main.innerHTML = card('<button disabled>Ablehnen</button><button disabled>Einmal zulassen</button>');
    expect(api.approvalWaiting()).toBe(false);
    main.innerHTML = `<div hidden>${card()}</div>`;
    expect(api.approvalWaiting()).toBe(false);
    main.innerHTML = `<div data-app-shell-page-surface style="display:none">${card()}</div>`;
    expect(api.approvalWaiting()).toBe(false);
  });
});
