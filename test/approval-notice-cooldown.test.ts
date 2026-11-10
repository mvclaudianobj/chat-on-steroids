import { beforeEach, describe, expect, it, vi } from 'vitest';
const persisted = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../src/main/durable.js', () => ({
  readDurable: vi.fn(async () => persisted.value),
  writeDurableNow: vi.fn(async (_name, value) => { persisted.value = structuredClone(value); })
}));
import { reserveApprovalNotice, silenceApprovalNoticesForHour, approvalNoticesSilenced,
  approvalNoticeStatus, unsilenceApprovalNotices, approvalNoticeRetryDelay,
  resetApprovalNoticeCooldownForTests } from '../src/main/approval-notice-cooldown.js';

describe('approval notices after a process restart', () => {
  beforeEach(() => { persisted.value = null; resetApprovalNoticeCooldownForTests(); });
  it('seven waiting chats get one notice each, none repeated for ten minutes after restart', async () => {
    const t = 1_800_000_000_000;
    for (let i = 0; i < 7; i++) {
      expect(await reserveApprovalNotice('desktop', `chat-${i}`, 'original card', t)).toBe(true);
      expect(await reserveApprovalNotice('desktop', `chat-${i}`, 'original card', t + 20)).toBe(false);
    }
    resetApprovalNoticeCooldownForTests();
    for (let i = 0; i < 7; i++) {
      expect(await reserveApprovalNotice('desktop', `chat-${i}`, 'original card', t + 60_000)).toBe(false);
      expect(await reserveApprovalNotice('desktop', `chat-${i}`, 'different card', t + 120_000)).toBe(false);
    }
    expect(await reserveApprovalNotice('desktop', 'chat-0', 'different card', t + 10 * 60_000)).toBe(true);
  });
  it('applies the cooldown separately to the outbound surface and persists both', async () => {
    const t = 1_800_000_000_000;
    expect(await reserveApprovalNotice('desktop', 'chat', 'card', t)).toBe(true);
    expect(await reserveApprovalNotice('outbound', 'chat', 'card', t)).toBe(true);
    resetApprovalNoticeCooldownForTests();
    expect(await reserveApprovalNotice('outbound', 'chat', 'second card', t + 60_000)).toBe(false);
    expect(await reserveApprovalNotice('outbound', 'other-chat', 'card', t + 60_000)).toBe(true);
    expect(JSON.stringify(persisted.value)).not.toContain('second card');
  });
  it('offers silence for one hour, persistently and across both surfaces', async () => {
    const t = 1_800_000_000_000;
    await silenceApprovalNoticesForHour(t);
    resetApprovalNoticeCooldownForTests();
    expect(await approvalNoticesSilenced(t + 59 * 60_000)).toBe(true);
    expect(await reserveApprovalNotice('desktop', 'new-chat', 'card', t + 59 * 60_000)).toBe(false);
    expect(await reserveApprovalNotice('outbound', 'new-chat', 'card', t + 59 * 60_000)).toBe(false);
    expect(await reserveApprovalNotice('desktop', 'new-chat', 'card', t + 60 * 60_000)).toBe(true);
  });
  it('fails closed if durable state is corrupted', async () => {
    persisted.value = { version: 1, quietUntil: 'INVALID', recent: {} };
    expect(await reserveApprovalNotice('desktop', 'chat', 'card')).toBe(false);
  });
  it('counts distinct cards without storing their text or resetting their cooldown anchor', async () => {
    const t = 1_800_000_000_000;
    expect(await reserveApprovalNotice('outbound', 'chat-A', 'card A', t)).toBe(true);
    expect(await reserveApprovalNotice('outbound', 'chat-A', 'card B', t + 30_000)).toBe(false);
    expect(await reserveApprovalNotice('outbound', 'chat-A', 'card B', t + 40_000)).toBe(false);
    resetApprovalNoticeCooldownForTests();
    expect((await approvalNoticeStatus(t + 60_000)).distinctDuringCooldown).toBe(1);
    expect(JSON.stringify(persisted.value)).not.toContain('card B');
    expect(await reserveApprovalNotice('outbound', 'chat-A', 'card C', t + 9 * 60_000)).toBe(false);
    expect(await reserveApprovalNotice('outbound', 'chat-B', 'card A', t + 9 * 60_000)).toBe(true);
    expect(await reserveApprovalNotice('outbound', 'chat-A', 'card D', t + 10 * 60_000)).toBe(true);
  });
  it('CEO unsilence is durable after restart and applies to both notification surfaces', async () => {
    const t = 1_800_000_000_000;
    await silenceApprovalNoticesForHour(t);
    expect(await reserveApprovalNotice('desktop', 'chat-A', 'card A', t + 10)).toBe(false);
    await unsilenceApprovalNotices();
    resetApprovalNoticeCooldownForTests();
    expect(await approvalNoticesSilenced(t + 10)).toBe(false);
    expect(await reserveApprovalNotice('desktop', 'chat-A', 'card A', t + 20)).toBe(true);
    expect(await reserveApprovalNotice('outbound', 'chat-A', 'card A', t + 20)).toBe(true);
  });
  it('card A then different card B in one chat: both surfaces count B and say when it can be announced, across restart', async () => {
    const t = 1_800_000_000_000;
    for (const surface of ['desktop', 'outbound'] as const) {
      expect(await reserveApprovalNotice(surface, 'chat', 'card A', t)).toBe(true);
      expect(await reserveApprovalNotice(surface, 'chat', 'card B', t + 1000)).toBe(false);
    }
    resetApprovalNoticeCooldownForTests();
    expect((await approvalNoticeStatus(t + 2000)).distinctDuringCooldown).toBe(2);
    expect(await approvalNoticeRetryDelay('outbound', 'chat', t + 60_000)).toBe(9 * 60_000);
    expect(await approvalNoticeRetryDelay('outbound', 'other', t + 60_000)).toBe(0);
    await silenceApprovalNoticesForHour(t + 60_000);
    expect(await approvalNoticeRetryDelay('outbound', 'other', t + 60_000)).toBe(60 * 60_000);
  });
});
