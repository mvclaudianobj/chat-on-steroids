import { afterEach, expect, it, vi } from 'vitest';
import { approvalAnswerFor, resetApprovalWaits } from '../src/main/approval-wait.js';
import { APPROVAL_REREAD_TIMEOUT_MS, completeApprovalReread, offerApprovalReread,
  requestApprovalReread, requestApprovalResync, resetApprovalRereadsForTests } from '../src/main/approval-reread.js';

const chat = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const cardId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const otherCard = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

afterEach(() => {
  resetApprovalRereadsForTests();
  resetApprovalWaits();
  vi.useRealTimers();
});

it('a missing ChatGPT tab returns no_tab immediately without dispatching a wake or approval', async () => {
  const wake = vi.fn();
  expect(await requestApprovalReread(chat, cardId, () => false, wake)).toMatchObject({ state: 'no_tab' });
  expect(wake).not.toHaveBeenCalled();
  expect(offerApprovalReread(chat, [cardId])).toBeNull();
  expect(approvalAnswerFor(chat)).toBeNull();
});

it('only the exact card seen by the origin activity poll receives the reread command', async () => {
  const wake = vi.fn();
  const pending = requestApprovalReread(chat, cardId, () => true, wake);
  expect(wake).toHaveBeenCalledExactlyOnceWith(chat);
  expect(offerApprovalReread(chat, [otherCard])).toBeNull();
  const offered = offerApprovalReread(chat, [otherCard, cardId]);
  expect(offered).toMatchObject({ cardId, nonce: expect.any(String) });
  expect(offerApprovalReread(chat, [cardId])).toBeNull();
  expect(completeApprovalReread(chat, '00000000-0000-4000-8000-000000000000',
    [{ id: cardId, complete: true, allow: true }])).toBe(false);
  expect(completeApprovalReread(chat, offered!.nonce,
    [{ id: otherCard, complete: true, allow: true },
      { id: cardId, complete: true, allow: true, nativeRequestId: 'provider-1234' }])).toBe(true);
  expect(await pending).toMatchObject({ state: 'updated' });
  expect(approvalAnswerFor(chat)).toBeNull(); // the reread did not grant Allow
  expect(completeApprovalReread(chat, offered!.nonce, [{ id: cardId }])).toBe(false);
});

it('an incomplete DOM scan reports the precise reason and timestamp without changing the card id', async () => {
  const started = Date.now();
  const pending = requestApprovalReread(chat, cardId, () => true, () => undefined);
  const command = offerApprovalReread(chat, [cardId])!;
  expect(completeApprovalReread(chat, command.nonce,
    [{ id: cardId, complete: false, allow: false }])).toBe(true);
  expect(await pending).toMatchObject({ state: 'incomplete', reason: 'content_incomplete', attemptedAt: expect.any(Number) });
  expect((await pending).attemptedAt).toBeGreaterThanOrEqual(started);
  expect(approvalAnswerFor(chat)).toBeNull();
});

it('a replaced or removed card cannot take the original reread request or implicit permission', async () => {
  const pending = requestApprovalReread(chat, cardId, () => true, () => undefined);
  const offer = offerApprovalReread(chat, [cardId])!;
  expect(completeApprovalReread(chat, offer.nonce, [{ id: otherCard, complete: true, allow: true }])).toBe(true);
  expect((await pending).state).toBe('changed');
  expect(approvalAnswerFor(chat)).toBeNull();
});

it('times out a tab that never returns an authenticated second DOM scan', async () => {
  vi.useFakeTimers();
  const pending = requestApprovalReread(chat, cardId, () => true, () => undefined);
  const offered = offerApprovalReread(chat, [cardId]);
  expect(offered).not.toBeNull();
  await vi.advanceTimersByTimeAsync(APPROVAL_REREAD_TIMEOUT_MS + 1);
  expect((await pending).state).toBe('timeout');
  expect(completeApprovalReread(chat, offered!.nonce, [{ id: cardId, complete: true, allow: true }])).toBe(false);
});

it('same-card double click is single-flight; another card cannot claim the outstanding nonce', async () => {
  const wake = vi.fn();
  const first = requestApprovalReread(chat, cardId, () => true, wake);
  expect(requestApprovalReread(chat, cardId, () => true, wake)).toBe(first);
  expect((await requestApprovalReread(chat, otherCard, () => true, wake)).state).toBe('changed');
  const offered = offerApprovalReread(chat, [cardId])!;
  expect(completeApprovalReread(chat, offered.nonce, [{ id: cardId, complete: true, allow: false }])).toBe(true);
  expect(await first).toMatchObject({ state: 'updated' });
  expect(wake).toHaveBeenCalledTimes(1);
});

it('a stale approval click can request a fresh card inventory without carrying its choice', async () => {
  const wake = vi.fn();
  const pending = requestApprovalResync(chat, null, () => true, wake);
  expect(wake).toHaveBeenCalledExactlyOnceWith(chat);
  expect(offerApprovalReread(chat, [])).toBeNull();
  const offered = offerApprovalReread(chat, [otherCard]);
  expect(offered).toMatchObject({ cardId: '*', nonce: expect.any(String) });
  expect(completeApprovalReread(chat, offered!.nonce,
    [{ id: otherCard, complete: true, allow: true }])).toBe(true);
  expect(await pending).toMatchObject({ state: 'updated' });
  expect(approvalAnswerFor(chat)).toBeNull();
});
