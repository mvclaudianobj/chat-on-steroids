import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ secret: 'synthetic-test-token', snapshot: null as unknown, receipts: null as unknown, digest: null as unknown, limits: null as unknown, cooldown: null as unknown }));
vi.mock('../src/main/notification-credentials.js', () => ({
  notificationCredentialPresence: vi.fn(async () => ({ smtp: true, telegram: true, 'whatsapp-cloud': true, 'whatsapp-evolution': true })),
  storeNotificationCredential: vi.fn(async (_channel, value) => { state.secret = value; }),
  withNotificationCredential: vi.fn(async (_channel, fn) => fn(state.secret)),
  requireNotificationReauthorization: vi.fn(async () => undefined)
}));
vi.mock('../src/main/durable.js', () => ({
  readDurable: vi.fn(async key => key === 'marks-approval-delivery' ? state.receipts : key === 'marks-approval-digest' ? state.digest : key === 'marks-approval-digest-limits' ? state.limits : key === 'marks-approval-notice-cooldown' ? state.cooldown : state.snapshot),
  writeDurableNow: vi.fn(async (key, next) => { if (key === 'marks-approval-delivery') state.receipts = next; else if (key === 'marks-approval-digest') state.digest = next; else if (key === 'marks-approval-digest-limits') state.limits = next; else if (key === 'marks-approval-notice-cooldown') state.cooldown = next; else state.snapshot = next; })
}));
vi.mock('../src/main/notification-smtp.js', () => ({ sendSmtp: vi.fn(async () => undefined) }));
vi.mock('../src/main/notification-whatsapp-web.js', () => ({ sendWhatsAppWeb: vi.fn(async () => { throw new Error('synthetic disconnected socket'); }) }));
import { dispatchNotice, flushApprovalDigestForTests, notificationSettings, queueOutboundNotice, resetNotificationStateForTests, saveNotificationSettings, setApprovalNoticeAppVisible, setNotificationCredential, setWhatsAppApprovalCodes } from '../src/main/notification-center.js';
import { sendSmtp } from '../src/main/notification-smtp.js';
import { sendWhatsAppWeb } from '../src/main/notification-whatsapp-web.js';
import { writeDurableNow } from '../src/main/durable.js';
import { approvalNoticeStatus, resetApprovalNoticeCooldownForTests } from '../src/main/approval-notice-cooldown.js';

const event = { event: 'turn-completed' as const, title: 'Finished', project: 'Synthetic project', excerpt: 'Synthetic private conversation' };
describe('notification center outbound channels', () => {
  beforeEach(() => { vi.clearAllMocks(); resetNotificationStateForTests(); resetApprovalNoticeCooldownForTests(); setApprovalNoticeAppVisible(false); vi.mocked(sendWhatsAppWeb).mockResolvedValue(undefined); state.secret = 'synthetic-test-token'; state.snapshot = null; state.receipts = null; state.digest = null; state.limits = null; state.cooldown = null; });

  it('coalesces 50 cards from several chats into one email and one WhatsApp digest, with restart-safe limits', async () => {
    const settings = structuredClone(await notificationSettings());
    settings.approvalNotices = { enabled: true, windowSeconds: 300, perDestinationMinutes: 10, dailyCap: 12, suppressWhenVisible: true, quietMode: false };
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels.smtp = { ...settings.channels.smtp, enabled: true, events: { ...settings.channels.smtp.events, 'approval-pending': true }, destinations: ['ceo@example.test'], config: { host: 'localhost', port: '587', security: 'starttls', from: 'marks@example.test' } };
    settings.channels['whatsapp-web'] = { ...settings.channels['whatsapp-web'], enabled: true, events: { ...settings.channels['whatsapp-web'].events, 'approval-pending': true }, destinations: ['5511999999999'] };
    await saveNotificationSettings(settings);
    vi.mocked(sendWhatsAppWeb).mockResolvedValue(undefined);
    for (let index = 0; index < 50; index++) await queueOutboundNotice({ event: 'approval-pending', title: 'Approval pending', project: 'Chat Marks',
      dedupeKey: `chat-${index % 7}:card-${index}`, approvals: [{ conversationId: `chat-${index % 7}`, cardId: `card-${index}`, allow: true }] });
    expect(sendSmtp).not.toHaveBeenCalled();
    expect(sendWhatsAppWeb).not.toHaveBeenCalled();
    expect(state.digest).toHaveLength(50);
    await flushApprovalDigestForTests(1_800_000_000_000);
    expect(sendSmtp).toHaveBeenCalledTimes(1);
    expect(sendWhatsAppWeb).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendWhatsAppWeb).mock.calls[0]![1]).toContain('50 approvals waiting');
    expect(vi.mocked(sendWhatsAppWeb).mock.calls[0]![1]).toContain('7 chat(s)');
    expect((await approvalNoticeStatus(1_800_000_000_000)).distinctDuringCooldown).toBe(43);
    expect(state.digest).toEqual([]);
    // A later card in an already-announced chat is suppressed as a push, but remains
    // visible in the durable distinct-card counter after the process restarts.
    await queueOutboundNotice({ event: 'approval-pending', title: 'Another', project: 'Chat Marks', dedupeKey: 'chat-0:card-50', approvals: [{ conversationId: 'chat-0', cardId: 'card-50', allow: true }] });
    await flushApprovalDigestForTests(1_800_000_000_001);
    expect(sendSmtp).toHaveBeenCalledTimes(1);
    expect(sendWhatsAppWeb).toHaveBeenCalledTimes(1);
    expect((await approvalNoticeStatus(1_800_000_000_001)).distinctDuringCooldown).toBe(44);
    vi.resetModules();
    const restarted = await import('../src/main/notification-center.js');
    await restarted.restoreApprovalDigest();
    expect((await approvalNoticeStatus(1_800_000_000_001)).distinctDuringCooldown).toBe(44);
    expect(await restarted.notificationSettings()).toMatchObject({ approvalNotices: { enabled: true, dailyCap: 12 } });
    const cleanup = structuredClone(await restarted.notificationSettings());
    for (const channel of Object.values(cleanup.channels)) channel.enabled = false;
    await restarted.saveNotificationSettings(cleanup);
  });

  it('keeps a different card B in the same chat after card A was announced, across restart (no information loss)', async () => {
    const settings = structuredClone(await notificationSettings());
    settings.approvalNotices = { enabled: true, windowSeconds: 60, perDestinationMinutes: 10, dailyCap: 12, suppressWhenVisible: true, quietMode: false };
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = { ...settings.channels['whatsapp-web'], enabled: true, events: { ...settings.channels['whatsapp-web'].events, 'approval-pending': true }, destinations: ['5511999999999'] };
    await saveNotificationSettings(settings);
    const T = 1_820_000_000_000;
    const notice = (card: string) => ({ event: 'approval-pending' as const, title: 'Approval pending', project: 'Chat Marks',
      dedupeKey: `chat-x:${card}`, approvals: [{ conversationId: 'chat-x', cardId: card, allow: true }] });
    await queueOutboundNotice(notice('card-A'));
    await flushApprovalDigestForTests(T);
    expect(sendWhatsAppWeb).toHaveBeenCalledTimes(1);
    await queueOutboundNotice(notice('card-B'));
    await flushApprovalDigestForTests(T + 1000);
    // Push coalesced, but B is not lost: it stays durable for the next allowed digest.
    expect(sendWhatsAppWeb).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(state.digest)).toContain('card-B');
    expect(JSON.stringify(state.digest)).not.toContain('card-A');
    vi.resetModules();
    const restarted = await import('../src/main/notification-center.js');
    const wa = (await import('../src/main/notification-whatsapp-web.js')).sendWhatsAppWeb;
    await restarted.restoreApprovalDigest();
    await restarted.flushApprovalDigestForTests(T + 2000);
    expect(wa).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(state.digest)).toContain('card-B');
    await restarted.flushApprovalDigestForTests(T + 11 * 60_000);
    expect(wa).toHaveBeenCalledTimes(2);
    expect(vi.mocked(wa).mock.calls[1]![1]).toContain('1 approvals waiting');
    expect(state.digest).toEqual([]);
    const cleanup = structuredClone(await restarted.notificationSettings());
    for (const channel of Object.values(cleanup.channels)) channel.enabled = false;
    await restarted.saveNotificationSettings(cleanup);
  });
  it('fails closed (no push, batch kept) when the limits ledger is unreadable or corrupt', async () => {
    const settings = structuredClone(await notificationSettings());
    settings.approvalNotices = { enabled: true, windowSeconds: 60, perDestinationMinutes: 10, dailyCap: 12, suppressWhenVisible: true, quietMode: false };
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = { ...settings.channels['whatsapp-web'], enabled: true, events: { ...settings.channels['whatsapp-web'].events, 'approval-pending': true }, destinations: ['5511999999999'] };
    await saveNotificationSettings(settings);
    state.limits = 'corrupt';
    await queueOutboundNotice({ event: 'approval-pending', title: 'Approval pending', project: 'Chat Marks',
      dedupeKey: 'chat-y:card-1', approvals: [{ conversationId: 'chat-y', cardId: 'card-1', allow: true }] });
    await flushApprovalDigestForTests(1_830_000_000_000);
    expect(sendWhatsAppWeb).not.toHaveBeenCalled();
    expect(JSON.stringify(state.digest)).toContain('card-1');
    settings.channels['whatsapp-web'].enabled = false;
    await saveNotificationSettings(settings);
  });
  it('suppresses while visible or quiet, and honors the opt-in daily cap', async () => {
    const settings = structuredClone(await notificationSettings());
    settings.approvalNotices = { enabled: true, windowSeconds: 60, perDestinationMinutes: 10, dailyCap: 1, suppressWhenVisible: true, quietMode: false };
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = { ...settings.channels['whatsapp-web'], enabled: true, events: { ...settings.channels['whatsapp-web'].events, 'approval-pending': true }, destinations: ['5511999999999'] };
    await saveNotificationSettings(settings);
    vi.mocked(sendWhatsAppWeb).mockResolvedValue(undefined);
    setApprovalNoticeAppVisible(true);
    await queueOutboundNotice({ event: 'approval-pending', title: 'Visible', project: 'Chat Marks', dedupeKey: 'visible' });
    await flushApprovalDigestForTests(1_810_000_000_000);
    expect(sendWhatsAppWeb).not.toHaveBeenCalled();
    setApprovalNoticeAppVisible(false);
    settings.approvalNotices.quietMode = true;
    await saveNotificationSettings(settings);
    await queueOutboundNotice({ event: 'approval-pending', title: 'Quiet', project: 'Chat Marks', dedupeKey: 'quiet' });
    await flushApprovalDigestForTests(1_810_000_000_001);
    expect(sendWhatsAppWeb).not.toHaveBeenCalled();
    settings.approvalNotices.quietMode = false;
    await saveNotificationSettings(settings);
    await queueOutboundNotice({ event: 'approval-pending', title: 'Allowed', project: 'Chat Marks', dedupeKey: 'allowed',
      approvals: [{ conversationId: 'synthetic-allowed-chat', cardId: 'card-1', allow: true }] });
    await flushApprovalDigestForTests(1_810_000_000_000 + 11 * 60_000);
    expect(sendWhatsAppWeb).toHaveBeenCalledTimes(1);
    settings.channels['whatsapp-web'].enabled = false;
    await saveNotificationSettings(settings);
  });
  it('keeps two-way WhatsApp commands disabled unless the explicit validated flag is saved', async () => {
    const settings = structuredClone(await notificationSettings());
    expect(settings.channels['whatsapp-web'].config.duplex).toBeUndefined();
    settings.channels['whatsapp-web'].config.duplex = 'on';
    const saved = await saveNotificationSettings(settings);
    expect(saved.settings.channels['whatsapp-web'].config.duplex).toBe('on');
    settings.channels['whatsapp-web'].config.duplex = 'insecure';
    expect(() => saveNotificationSettings(settings)).toThrow('Invalid two-way WhatsApp setting');
  });
  it('migrates saved 2.1.45 settings by adding disabled WhatsApp Web', async () => {
    const settings = structuredClone(await notificationSettings());
    settings.channels.telegram.destinations = ['original-id'];
    delete (settings.channels as Partial<typeof settings.channels>)['whatsapp-web'];
    const result = await saveNotificationSettings(settings);
    expect(result.settings.channels.telegram.destinations).toEqual(['original-id']);
    expect(result.settings.channels['whatsapp-web'].enabled).toBe(false);
    expect(result.settings.channels['whatsapp-web'].destinations).toEqual([]);
  });
  it('puts a reply code bound to the exact approval card into the WhatsApp approval-pending notice', async () => {
    const settings = structuredClone(await notificationSettings());
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = {
      ...settings.channels['whatsapp-web'], enabled: true,
      events: { ...settings.channels['whatsapp-web'].events, 'approval-pending': true },
      destinations: ['5511999999999']
    };
    await saveNotificationSettings(settings);
    vi.mocked(sendWhatsAppWeb).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    const minted = vi.fn(async (_number: string, _conversation: string, _card: string) => '4821');
    setWhatsAppApprovalCodes(minted);
    try {
      expect(await dispatchNotice({ event: 'approval-pending', title: 'Approval pending', project: 'Chat Marks',
        approvals: [{ conversationId: 'chat-alpha', cardId: 'card-1', allow: true }] }, { now: 50_000_000 })).toBe(1);
      expect(minted).toHaveBeenCalledExactlyOnceWith('5511999999999', 'chat-alpha', 'card-1');
      expect(vi.mocked(sendWhatsAppWeb).mock.calls.at(-1)![1]).toContain('Responda: aprovar 4821 ou negar 4821');
      // Duplex off: the minter declines and the notice carries no reply line.
      minted.mockResolvedValue(null as unknown as string);
      await dispatchNotice({ event: 'approval-pending', title: 'Approval pending', project: 'Chat Marks', dedupeKey: 'other',
        approvals: [{ conversationId: 'chat-alpha', cardId: 'card-2', allow: true }] }, { now: 60_000_000 });
      expect(vi.mocked(sendWhatsAppWeb).mock.calls.at(-1)![1]).not.toContain('Responda');
    } finally {
      setWhatsAppApprovalCodes(null);
      settings.channels['whatsapp-web'].enabled = false;
      await saveNotificationSettings(settings);
    }
  });
  it('reports a disconnected WhatsApp socket without a misleading SMTP/TLS error or duplicate delivery', async () => {
    const settings = structuredClone(await notificationSettings());
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = {
      ...settings.channels['whatsapp-web'], enabled: true,
      events: { ...settings.channels['whatsapp-web'].events, 'turn-completed': true },
      destinations: ['5511999999999']
    };
    await saveNotificationSettings(settings);
    vi.mocked(sendWhatsAppWeb).mockRejectedValueOnce(new Error('synthetic disconnected socket'));
    await expect(dispatchNotice(event, { now: 110000 })).rejects.toMatchObject({ failure: { code: 'whatsapp_disconnected', channel: 'whatsapp-web' } });
    expect(sendWhatsAppWeb).toHaveBeenCalledTimes(1);
    expect(sendSmtp).not.toHaveBeenCalled();
    settings.channels['whatsapp-web'].enabled = false;
    await saveNotificationSettings(settings);
  });
  it('does not duplicate a WhatsApp notice while an identical delivery is still in flight', async () => {
    const settings = structuredClone(await notificationSettings());
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = {
      ...settings.channels['whatsapp-web'], enabled: true,
      events: { ...settings.channels['whatsapp-web'].events, 'turn-completed': true },
      destinations: ['5511999999999']
    };
    await saveNotificationSettings(settings);
    let finishSend: () => void = () => undefined;
    const pending = new Promise<void>(resolve => { finishSend = resolve; });
    vi.mocked(sendWhatsAppWeb).mockImplementation(async () => pending);
    const first = dispatchNotice(event, { now: 9_000_000 });
    await vi.waitFor(() => expect(sendWhatsAppWeb).toHaveBeenCalledTimes(1));
    const second = dispatchNotice(event, { now: 9_000_001 });
    try {
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(sendWhatsAppWeb).toHaveBeenCalledTimes(1);
    } finally {
      finishSend();
      await Promise.allSettled([first, second]);
    }
    expect(await Promise.all([first, second])).toEqual([1, 0]);
  });
  it('delivers independent conversations of the same event type while one WhatsApp notice is pending', async () => {
    const settings = structuredClone(await notificationSettings());
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = {
      ...settings.channels['whatsapp-web'], enabled: true,
      events: { ...settings.channels['whatsapp-web'].events, 'turn-completed': true },
      destinations: ['5511999999999']
    };
    await saveNotificationSettings(settings);
    let release: () => void = () => undefined;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(sendWhatsAppWeb).mockImplementation(async () => pending);
    const first = dispatchNotice({ ...event, dedupeKey: 'synthetic-conversation-A' }, { now: 9_100_000 });
    await vi.waitFor(() => expect(sendWhatsAppWeb).toHaveBeenCalledTimes(1));
    const second = dispatchNotice({ ...event, dedupeKey: 'synthetic-conversation-B' }, { now: 9_100_001 });
    try {
      await vi.waitFor(() => expect(sendWhatsAppWeb).toHaveBeenCalledTimes(2));
    } finally {
      release();
      await Promise.allSettled([first, second]);
    }
    expect(await Promise.all([first, second])).toEqual([1, 1]);
  });
  it('releases a failed WhatsApp delivery for another attempt', async () => {
    const settings = structuredClone(await notificationSettings());
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = {
      ...settings.channels['whatsapp-web'], enabled: true,
      events: { ...settings.channels['whatsapp-web'].events, 'turn-completed': true },
      destinations: ['5511888888888']
    };
    await saveNotificationSettings(settings);
    vi.mocked(sendWhatsAppWeb).mockRejectedValueOnce(new Error('synthetic socket failure')).mockResolvedValueOnce(undefined);
    await expect(dispatchNotice(event, { now: 10_000_000 })).rejects.toMatchObject({ failure: { code: 'whatsapp_disconnected' } });
    expect(await dispatchNotice(event, { now: 10_000_001 })).toBe(1);
    expect(sendWhatsAppWeb).toHaveBeenCalledTimes(2);
  });
  it('uses per-channel events and excludes chat excerpts by default', async () => {
    const settings = structuredClone(await notificationSettings());
    settings.channels.telegram = { ...settings.channels.telegram, enabled: true, events: { ...settings.channels.telegram.events, 'turn-completed': true }, destinations: ['1234', '2345'], titleTemplate: '{title}', bodyTemplate: '{project} {excerpt}' };
    await saveNotificationSettings(settings);
    const calls: Array<{ url: string; body: string }> = [];
    const fetcher = vi.fn(async (url, opts) => { calls.push({ url: String(url), body: String(opts.body) }); return { ok: true } as Response; });
    expect(await dispatchNotice(event, { fetcher: fetcher as unknown as typeof fetch, now: 100000 })).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls.every(item => !item.body.includes('Synthetic private conversation'))).toBe(true);
    expect(calls[0]?.url).toContain('sendMessage');
    expect(await dispatchNotice(event, { fetcher: fetcher as unknown as typeof fetch, now: 100001 })).toBe(0);
  });
  it('uses bearer header for Meta and an apikey header for Evolution', async () => {
    const settings = structuredClone(await notificationSettings());
    settings.channels.telegram.enabled = false;
    settings.channels['whatsapp-cloud'] = { ...settings.channels['whatsapp-cloud'], enabled: true, events: { ...settings.channels['whatsapp-cloud'].events, 'turn-completed': true }, destinations: ['5511999999999'], config: { phoneId: '123456', template: 'synthetic_notice' } };
    settings.channels['whatsapp-evolution'] = { ...settings.channels['whatsapp-evolution'], enabled: true, events: { ...settings.channels['whatsapp-evolution'].events, 'turn-completed': true }, destinations: ['5511999999999'], config: { baseUrl: 'http://127.0.0.1:4000/', instance: 'synthetic' } };
    await saveNotificationSettings(settings);
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetcher = vi.fn(async (url, opts) => { calls.push({ url: String(url), headers: opts.headers }); return { ok: true } as Response; });
    expect(await dispatchNotice(event, { fetcher: fetcher as unknown as typeof fetch, now: 500000 })).toBe(2);
    expect(calls[0]?.headers.Authorization).toBe('Bearer synthetic-test-token');
    expect(calls[1]?.headers.apikey).toBe('synthetic-test-token');
    expect(calls[1]?.url).toContain('message/sendText/synthetic');
  });
  it('routes SMTP using the encrypted credential API and disallows arbitrary config keys', async () => {
    const settings = structuredClone(await notificationSettings());
    settings.channels.telegram.enabled = false;
    settings.channels['whatsapp-cloud'].enabled = false;
    settings.channels['whatsapp-evolution'].enabled = false;
    settings.channels.smtp = { ...settings.channels.smtp, enabled: true, events: { ...settings.channels.smtp.events, 'turn-completed': true }, destinations: ['example@example.org'], config: { host: 'localhost', port: '587', security: 'starttls', from: 'sender@example.org', username: 'synthetic' } };
    await saveNotificationSettings(settings);
    expect(await dispatchNotice(event, { now: 800000 })).toBe(1);
    expect(vi.mocked(sendSmtp)).toHaveBeenCalledWith(expect.objectContaining({ password: 'synthetic-test-token', security: 'starttls' }));
    await setNotificationCredential('smtp', 'replacement-synthetic', 'synthetic-master-password');
    expect(state.secret).toBe('replacement-synthetic');
    settings.channels.smtp.config.password = 'forbidden';
    expect(() => saveNotificationSettings(settings)).toThrow();
  });
  it('FAIL-FIRST: never drops approval-pending notices at the hourly limit or merges away distinct cards', async () => {
    const settings = structuredClone(await notificationSettings());
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = {
      ...settings.channels['whatsapp-web'], enabled:true,
      events:{ ...settings.channels['whatsapp-web'].events, 'approval-pending':true, 'turn-completed':true },
      destinations:['5511999999999']
    };
    await saveNotificationSettings(settings);
    vi.mocked(sendWhatsAppWeb).mockResolvedValue(undefined);
    const now = 2_000_000_000;
    for (let i=0;i<30;i++) {
      await dispatchNotice({ ...event, dedupeKey:`nonapproval-${i}` }, { now:now+i });
    }
    expect(vi.mocked(sendWhatsAppWeb).mock.calls.length).toBeGreaterThanOrEqual(29);
    for (let i=0;i<3;i++) {
      expect(await dispatchNotice({ event:'approval-pending', title:'Approval pending', project:'Chat Marks',
        dedupeKey:`card-${i}`, approvals:[{ conversationId:'chat-alpha', cardId:`approval-${i}`, allow:true }] },
      { now:now+40+i })).toBe(1);
    }
    expect(vi.mocked(sendWhatsAppWeb).mock.calls.length).toBeGreaterThanOrEqual(32);
    settings.channels['whatsapp-web'].enabled = false;
    await saveNotificationSettings(settings);
  });

  it('persists a content-free one-time approval receipt before delivery and suppresses replay after restart', async () => {
    const settings = structuredClone(await notificationSettings());
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = {
      ...settings.channels['whatsapp-web'], enabled: true,
      events: { ...settings.channels['whatsapp-web'].events, 'approval-pending': true },
      destinations: ['5511999999999']
    };
    await saveNotificationSettings(settings);
    vi.mocked(sendWhatsAppWeb).mockResolvedValue(undefined);
    const message = { event: 'approval-pending' as const, title: 'Approval pending', project: 'Chat Marks',
      dedupeKey: 'synthetic-conversation:card-id:fingerprint' };
    expect(await dispatchNotice(message, { now: 17_000_000 })).toBe(1);
    expect(await dispatchNotice(message, { now: 17_000_001 })).toBe(0);
    expect(sendWhatsAppWeb).toHaveBeenCalledTimes(1);
    const retained = state.receipts as Record<string, number>;
    expect(Object.keys(retained)).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
    expect(JSON.stringify(retained)).not.toContain('synthetic-conversation');

    // Re-import like a fresh process, retaining only the durable test state.
    vi.resetModules();
    const restored = await import('../src/main/notification-center.js');
    const restoredTransport = await import('../src/main/notification-whatsapp-web.js');
    vi.mocked(restoredTransport.sendWhatsAppWeb).mockResolvedValue(undefined);
    vi.mocked(restoredTransport.sendWhatsAppWeb).mockClear();
    expect(await restored.dispatchNotice(message, { now: 17_000_002 })).toBe(0);
    expect(restoredTransport.sendWhatsAppWeb).not.toHaveBeenCalled();
  });

  it('FAIL-FIRST: prevents approval replay after clock rollback and restart, then expires after 48h', async () => {
    const settings = structuredClone(await notificationSettings());
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = {
      ...settings.channels['whatsapp-web'], enabled: true,
      events: { ...settings.channels['whatsapp-web'].events, 'approval-pending': true },
      destinations: ['5511999999999']
    };
    await saveNotificationSettings(settings);
    vi.mocked(sendWhatsAppWeb).mockResolvedValue(undefined);
    const message = { event: 'approval-pending' as const, title: 'Clock rollback test', project: 'Chat Marks',
      dedupeKey: 'synthetic-rollback:card-1:changed-fingerprint' };
    const firstTime = 200_000_000;
    const rollbackTime = firstTime - 2 * 60 * 60_000;
    const ttl = 48 * 60 * 60_000;
    expect(await dispatchNotice(message, { now: firstTime })).toBe(1);

    // Restart process; wall clock reports an earlier time than the stored receipt.
    vi.resetModules();
    const restarted = await import('../src/main/notification-center.js');
    const transport = await import('../src/main/notification-whatsapp-web.js');
    vi.mocked(transport.sendWhatsAppWeb).mockResolvedValue(undefined);
    vi.mocked(transport.sendWhatsAppWeb).mockClear();
    expect(await restarted.dispatchNotice(message, { now: rollbackTime })).toBe(0);
    expect(transport.sendWhatsAppWeb).not.toHaveBeenCalled();

    // The original anchor must survive rollback, even across process restart.
    expect(Object.values(state.receipts as Record<string, number>)).toEqual([firstTime]);
    vi.resetModules();
    const later = await import('../src/main/notification-center.js');
    const laterTransport = await import('../src/main/notification-whatsapp-web.js');
    vi.mocked(laterTransport.sendWhatsAppWeb).mockResolvedValue(undefined);
    vi.mocked(laterTransport.sendWhatsAppWeb).mockClear();
    // The system clock recovered: T0+46h must still suppress this receipt.
    expect(await later.dispatchNotice(message, { now: firstTime + ttl - 2 * 60 * 60_000 })).toBe(0);
    expect(await later.dispatchNotice(message, { now: firstTime + ttl - 1 })).toBe(0);
    expect(await later.dispatchNotice(message, { now: firstTime + ttl })).toBe(1);
    expect(laterTransport.sendWhatsAppWeb).toHaveBeenCalledTimes(1);
  });

  it('keeps the original deadline with persistently slow but advancing clock and bounds receipts to 500', async () => {
    const settings = structuredClone(await notificationSettings());
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = { ...settings.channels['whatsapp-web'], enabled: true,
      events: { ...settings.channels['whatsapp-web'].events, 'approval-pending': true }, destinations: ['5511999999999'] };
    await saveNotificationSettings(settings);
    const at = 500_000_000, ttl = 48 * 60 * 60_000, twoHours = 2 * 60 * 60_000;
    const message = { event: 'approval-pending' as const, title: 'Synthetic slow clock', project: 'Chat Marks', dedupeKey: 'slow-clock' };
    expect(await dispatchNotice(message, { now: at })).toBe(1);
    vi.resetModules();
    const restarted = await import('../src/main/notification-center.js');
    expect(await restarted.dispatchNotice(message, { now: at - twoHours })).toBe(0);
    expect(await restarted.dispatchNotice(message, { now: at + ttl - twoHours })).toBe(0);
    expect(await restarted.dispatchNotice(message, { now: at + ttl })).toBe(1);
    for (let i = 0; i < 510; i++) {
      await restarted.dispatchNotice({ ...message, dedupeKey: `unique-${i}` }, { now: at + ttl + i + 1 });
    }
    expect(Object.keys(state.receipts as Record<string, number>).length).toBeLessThanOrEqual(500);
  });

  it('fails closed if a receipt cannot be persisted before provider delivery', async () => {
    const settings = structuredClone(await notificationSettings());
    for (const channel of Object.values(settings.channels)) channel.enabled = false;
    settings.channels['whatsapp-web'] = { ...settings.channels['whatsapp-web'], enabled: true,
      events: { ...settings.channels['whatsapp-web'].events, 'approval-pending': true }, destinations: ['5511999999999'] };
    await saveNotificationSettings(settings);
    vi.mocked(sendWhatsAppWeb).mockClear();
    vi.mocked(writeDurableNow).mockRejectedValueOnce(new Error('synthetic ENOSPC'));
    await expect(dispatchNotice({ event: 'approval-pending', title: 'Blocked', project: 'Synthetic',
      dedupeKey: 'receipt-write-failure' }, { now: 700_000_000 })).rejects.toThrow('synthetic ENOSPC');
    expect(sendWhatsAppWeb).not.toHaveBeenCalled();
  });
});
