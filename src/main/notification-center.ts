/** Outbound notification channels. The renderer never reads credentials or message excerpts. */
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { readDurable, writeDurableNow } from './durable.js';
import { notificationCredentialPresence, storeNotificationCredential, withNotificationCredential, requireNotificationReauthorization } from './notification-credentials.js';
import { CERTIFICATE_FINGERPRINT, NOTIFICATION_CHANNELS, NOTIFICATION_EVENTS, type ApprovalNoticePolicy, type NotificationChannel, type NotificationEvent, type NotificationCenterSettings, type NotificationCenterView, type NotificationFailureCode } from '../shared/notification-center.js';
import { sendWhatsAppWeb } from './notification-whatsapp-web.js';
import { sendSmtp } from './notification-smtp.js';
import { deliveryFailure, describeFailure, failureOf, networkFailureCode, NotificationDeliveryError } from './notification-failure.js';
import { logInfo, logWarn } from './logger.js';
import { approvalNoticeRetryDelay, reserveApprovalNotice } from './approval-notice-cooldown.js';
import { noteNotificationEvent } from './control-notification-inbox.js';

const STATE = 'marks-notification-center';
const DEFAULT_EVENTS = Object.fromEntries(NOTIFICATION_EVENTS.map(e => [e, false])) as Record<NotificationEvent, boolean>;
const channelSchema = z.object({
  enabled: z.boolean(),
  events: z.object(Object.fromEntries(NOTIFICATION_EVENTS.map(e => [e, z.boolean()])) as Record<NotificationEvent, z.ZodBoolean>).strict(),
  destinations: z.array(z.string().trim().min(1).max(254)).max(20),
  titleTemplate: z.string().max(300), bodyTemplate: z.string().max(1000),
  includeExcerpt: z.boolean(), config: z.record(z.string().max(64), z.string().max(700)).refine(v => Object.keys(v).length <= 16)
}).strict();
const approvalNoticeSchema = z.object({
  enabled: z.boolean(), windowSeconds: z.number().int().min(60).max(600),
  perDestinationMinutes: z.number().int().min(10).max(1440), dailyCap: z.number().int().min(1).max(24),
  suppressWhenVisible: z.boolean(), quietMode: z.boolean()
}).strict();
const schema = z.object({
  channels: z.object(Object.fromEntries(NOTIFICATION_CHANNELS.map(c => [c, channelSchema])) as Record<NotificationChannel, typeof channelSchema>).strict(),
  throttleMinutes: z.number().int().min(0).max(1440), batchWindowSeconds: z.number().int().min(0).max(300),
  approvalNotices: approvalNoticeSchema
}).strict();
const defaultChannel = () => ({ enabled: false, events: { ...DEFAULT_EVENTS }, destinations: [], titleTemplate: '{title}', bodyTemplate: '{project} — {event}', includeExcerpt: false, config: {} });
const defaultApprovalNoticePolicy = (): ApprovalNoticePolicy => ({
  enabled: true, windowSeconds: 300, perDestinationMinutes: 10, dailyCap: 12,
  suppressWhenVisible: true, quietMode: false
});
const defaults = (): NotificationCenterSettings => ({ channels: {
  smtp: defaultChannel(), telegram: defaultChannel(), 'whatsapp-web': defaultChannel(), 'whatsapp-cloud': defaultChannel(), 'whatsapp-evolution': defaultChannel()
}, throttleMinutes: 1, batchWindowSeconds: 10, approvalNotices: defaultApprovalNoticePolicy() });
let saved: NotificationCenterSettings | null = null;
let loadInFlight: Promise<NotificationCenterSettings> | null = null;
let queue: Promise<void> = Promise.resolve();
export async function notificationSettings(): Promise<NotificationCenterSettings> {
  if (saved) return saved;
  if (loadInFlight) return loadInFlight;
  const load = (async () => {
    let loaded: NotificationCenterSettings;
    try { loaded = checkSettings(await readDurable<unknown>(STATE)); }
    catch { loaded = defaults(); }
    return saved ?? (saved = loaded);
  })();
  loadInFlight = load;
  try { return await load; }
  finally { if (loadInFlight === load) loadInFlight = null; }
}
export async function notificationView(): Promise<NotificationCenterView> {
  return { settings: await notificationSettings(), credentials: await notificationCredentialPresence() };
}
function checkSettings(value: unknown): NotificationCenterSettings {
  // Existing 2.1.45 files predate local WhatsApp. Add the disabled channel without losing saved preferences.
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const channels = input.channels && typeof input.channels === 'object' && !Array.isArray(input.channels) ? input.channels as Record<string, unknown> : {};
  const migrated = {
    ...input,
    channels: Object.hasOwn(channels, 'whatsapp-web') ? channels : { ...channels, 'whatsapp-web': defaultChannel() },
    // A new opt-in policy must not rewrite any existing channel, event or delivery preference.
    approvalNotices: input.approvalNotices ?? defaultApprovalNoticePolicy()
  };
  const settings = schema.parse(migrated);
  for (const channel of NOTIFICATION_CHANNELS) {
    const { config, destinations } = settings.channels[channel];
    // Never accept arbitrary keys that could be mistaken for credentials in the durable settings.
    const names: Record<NotificationChannel, string[]> = {
      smtp: ['host', 'port', 'username', 'from', 'security', 'tlsFingerprint'], telegram: ['apiBase'], 'whatsapp-web': ['duplex'],
      'whatsapp-cloud': ['apiBase', 'phoneId', 'template', 'language', 'parameters'], 'whatsapp-evolution': ['baseUrl', 'instance']
    };
    for (const k of Object.keys(config)) if (!names[channel].includes(k)) throw new Error('Unsupported channel setting');
    if (channel === 'whatsapp-web' && config.duplex && !['on', 'off'].includes(config.duplex)) throw new Error('Invalid two-way WhatsApp setting');
    if (channel === 'smtp' && config.security && !['tls', 'starttls'].includes(config.security)) throw new Error('SMTP requires TLS or STARTTLS');
    // A pinned certificate is public data, but only the exact SHA-256 form is ever accepted.
    if (channel === 'smtp' && config.tlsFingerprint && !CERTIFICATE_FINGERPRINT.test(config.tlsFingerprint)) throw new Error('Invalid pinned certificate fingerprint');
    if (channel === 'whatsapp-cloud' && config.parameters) {
      const parameters = config.parameters.split(',').map(part => part.trim());
      if (parameters.length > 10 || parameters.some(part => !['title', 'body', 'project', 'event', 'excerpt'].includes(part))) throw new Error('Unsupported Meta template parameter');
    }
    if (destinations.length !== new Set(destinations).size) throw new Error('Duplicate destination');
  }
  return settings;
}
export function saveNotificationSettings(value: unknown): Promise<NotificationCenterView> {
  const next = checkSettings(value);
  const run = queue.then(async () => {
    await notificationSettings();
    await writeDurableNow(STATE, next);
    saved = next;
  });
  queue = run.catch(() => undefined);
  return run.then(notificationView);
}
export async function setNotificationCredential(channel: NotificationChannel, credential: string, masterPassword: string): Promise<NotificationCenterView> {
  if (!NOTIFICATION_CHANNELS.includes(channel)) throw new Error('Unknown channel');
  if (credential.length > 4096) throw new Error('Credential too long');
  await storeNotificationCredential(channel, credential, masterPassword);
  return notificationView();
}

export async function importNotificationSettings(value: unknown): Promise<NotificationCenterView> {
  const settings = checkSettings(value);
  // Revoke old credentials before any imported active channel becomes visible.
  await requireNotificationReauthorization();
  return saveNotificationSettings(settings);
}

/** An approval-pending notice names its exact cards, so a WhatsApp reply can answer one without picking a chat. */
export interface NoticeApproval { conversationId: string; cardId: string; allow: boolean }
export interface OutboundNotice { event: NotificationEvent; title: string; project: string; excerpt?: string; dedupeKey?: string; approvals?: NoticeApproval[]; }
type ApprovalCodeMinter = (number: string, conversationId: string, cardId: string) => Promise<string | null>;
let mintApprovalCode: ApprovalCodeMinter | null = null;
/** The two-way WhatsApp owner mints reply codes; null (duplex off, number not allowed) adds no reply line. */
export function setWhatsAppApprovalCodes(minter: ApprovalCodeMinter | null): void { mintApprovalCode = minter; }
async function approvalReplyLines(number: string, approvals: readonly NoticeApproval[] | undefined): Promise<string> {
  if (!mintApprovalCode || !approvals?.length) return '';
  const lines: string[] = [];
  for (const card of approvals.slice(0, 5)) {
    // CLI requests are informational only; WhatsApp must never mint a reply code
    // that could be mistaken for authority over a native engine's permission.
    if (card.conversationId.startsWith('cli:')) continue;
    const code = await mintApprovalCode(number, card.conversationId, card.cardId).catch(() => null);
    if (code) lines.push(card.allow ? `Responda: aprovar ${code} ou negar ${code}` : `Responda: negar ${code} (este cartão não permite aprovar)`);
  }
  return lines.length ? `\n${lines.join('\n')}\nVale por 10 minutos, só para este cartão.` : '';
}
const lastSent = new Map<string, number>();
const counts = new Map<string, { at: number; count: number }>();
const inFlight = new Set<string>();
/** A bounded, content-free at-most-once receipt for approval delivery across app restarts. */
const APPROVAL_DELIVERY_STATE = 'marks-approval-delivery';
const APPROVAL_DIGEST_STATE = 'marks-approval-digest';
const APPROVAL_LIMIT_STATE = 'marks-approval-digest-limits';
const APPROVAL_DELIVERY_TTL_MS = 48 * 60 * 60_000;
let approvalDeliveryQueue: Promise<void> = Promise.resolve();
let approvalAppVisible = false;
let approvalDigest: { notices: OutboundNotice[]; timer: ReturnType<typeof setTimeout> | null } | null = null;
let approvalDigestQueue: Promise<void> = Promise.resolve();
type ApprovalLimitRow = { sentAt: number; day: string; count: number };
export function setApprovalNoticeAppVisible(visible: boolean): void { approvalAppVisible = visible; }
export function resetNotificationStateForTests(): void {
  approvalAppVisible = false; lastSent.clear(); counts.clear(); inFlight.clear();
  saved = null; loadInFlight = null;
  if (approvalDigest?.timer) clearTimeout(approvalDigest.timer);
  approvalDigest = null;
}
export async function restoreApprovalDigest(): Promise<void> {
  const settings = await notificationSettings();
  if (!settings.approvalNotices.enabled) return;
  const raw = await readDurable<unknown>(APPROVAL_DIGEST_STATE, { strict: true }).catch(() => null);
  const parsed = z.array(z.object({ event: z.literal('approval-pending'), title: z.string(), project: z.string(), dedupeKey: z.string().optional(), approvals: z.array(z.object({ conversationId: z.string(), cardId: z.string(), allow: z.boolean() })).max(100).optional() }).strict()).max(500).safeParse(raw ?? []);
  if (!parsed.success || !parsed.data.length) return;
  approvalDigest = { notices: parsed.data, timer: null };
  approvalDigest.timer = setTimeout(() => { void flushApprovalDigest().catch(error => logWarn(`Approval digest failed (${describeFailure(failureOf(error))})`)); }, settings.approvalNotices.windowSeconds * 1000);
  approvalDigest.timer.unref();
}
function utcDay(now: number): string { return new Date(now).toISOString().slice(0, 10); }
function approvalSummary(notices: readonly OutboundNotice[]): OutboundNotice {
  const cards = new Map<string, NoticeApproval>();
  const chats = new Set<string>();
  for (const notice of notices) for (const approval of notice.approvals ?? []) {
    const key = `${approval.conversationId}\0${approval.cardId}`;
    cards.set(key, approval); chats.add(approval.conversationId);
  }
  const seats = [...chats].slice(0, 7).map(id => id.slice(0, 24));
  return { event: 'approval-pending', title: `${cards.size || notices.length} approvals waiting`, project: `${chats.size} chat(s): ${seats.join(', ')}${chats.size > seats.length ? ', …' : ''}`,
    excerpt: `${chats.size} chat(s) waiting`,
    dedupeKey: `approval-digest:${utcDay(Date.now())}:${[...cards.keys()].sort().join('|').slice(0, 500)}`,
    approvals: [...cards.values()].slice(0, 5) };
}
type ApprovalStillPending = (conversationId: string, cardId: string) => boolean;
let approvalStillPending: ApprovalStillPending | null = null;
/** Optional liveness probe: a deferred card that was answered meanwhile is dropped, never announced. */
export function setApprovalStillPendingProbe(probe: ApprovalStillPending | null): void { approvalStillPending = probe; }
const DIGEST_RETRY_MAX_MS = 70 * 60_000;
function durableDigestRows(notices: readonly OutboundNotice[]) {
  return notices.map(item => ({
    event: item.event, title: 'Approval pending', project: 'Chat Marks', dedupeKey: item.dedupeKey,
    approvals: item.approvals?.map(card => ({ conversationId: card.conversationId, cardId: card.cardId, allow: card.allow })) ?? []
  }));
}
function armApprovalDigest(batch: NonNullable<typeof approvalDigest>, delayMs: number): void {
  if (batch.timer) return;
  batch.timer = setTimeout(() => { void flushApprovalDigest().catch(error => logWarn(`Approval digest failed (${describeFailure(failureOf(error))})`)); }, delayMs);
  batch.timer.unref();
}
/** Keep notices whose push was coalesced: they stay durable and are announced after the cooldown. */
async function deferApprovalNotices(notices: readonly OutboundNotice[], delayMs: number): Promise<void> {
  const current = approvalDigest;
  if (current) {
    for (const notice of notices) {
      const key = notice.dedupeKey ?? '';
      if (!current.notices.some(item => (item.dedupeKey ?? '') === key)) current.notices.unshift(notice);
    }
    await writeDurableNow(APPROVAL_DIGEST_STATE, durableDigestRows(current.notices));
    return;
  }
  if (!notices.length) { await writeDurableNow(APPROVAL_DIGEST_STATE, []); return; }
  approvalDigest = { notices: [...notices], timer: null };
  await writeDurableNow(APPROVAL_DIGEST_STATE, durableDigestRows(approvalDigest.notices));
  armApprovalDigest(approvalDigest, Math.min(DIGEST_RETRY_MAX_MS, Math.max(1000, delayMs)));
}
async function flushApprovalDigest(now = Date.now()): Promise<void> {
  const batch = approvalDigest;
  if (!batch?.notices.length) return;
  if (batch.timer) clearTimeout(batch.timer);
  approvalDigest = null;
  const settings = await notificationSettings();
  const policy = settings.approvalNotices;
  if (!policy.enabled || policy.quietMode || (policy.suppressWhenVisible && approvalAppVisible)) {
    await writeDurableNow(APPROVAL_DIGEST_STATE, []);
    return;
  }
  const windowMs = policy.windowSeconds * 1000;
  // Fail closed on the limits ledger: unreadable or corrupt state must not mean "no caps".
  const rawLimits = await readDurable<unknown>(APPROVAL_LIMIT_STATE, { strict: true }).then(value => ({ ok: true as const, value }), () => ({ ok: false as const, value: null }));
  const parsedLimits = rawLimits.ok ? z.record(z.string().max(400), z.object({ sentAt: z.number().finite(), day: z.string(), count: z.number().int().nonnegative() })).safeParse(rawLimits.value ?? {}) : null;
  if (!parsedLimits?.success) {
    logWarn('Approval digest limits ledger unreadable; keeping the batch for a later attempt');
    await deferApprovalNotices(batch.notices, windowMs);
    return;
  }
  // Notices about cards that are no longer waiting are not announced.
  const live = batch.notices.map(notice => ({ ...notice, approvals: (notice.approvals ?? []).filter(card => !approvalStillPending || approvalStillPending(card.conversationId, card.cardId)) }))
    .filter(notice => notice.approvals.length);
  // One durable reservation per chat across all outbound channels. A different card in
  // a chat that was already announced is coalesced as a push but is never dropped.
  const chats = new Map<string, string>();
  const observed = new Map<string, Set<string>>();
  for (const notice of live) {
    for (const card of notice.approvals ?? []) {
      if (!chats.has(card.conversationId)) chats.set(card.conversationId, card.cardId);
      const group = observed.get(card.conversationId) ?? new Set<string>();
      group.add(card.cardId);
      observed.set(card.conversationId, group);
    }
  }
  const allowed = new Set<string>();
  for (const [conversationId, cardId] of chats) {
    if (await reserveApprovalNotice('outbound', conversationId, cardId, now)) allowed.add(conversationId);
  }
  for (const [conversationId, cards] of observed)
    for (const cardId of cards)
      if (cardId !== chats.get(conversationId))
        await reserveApprovalNotice('outbound', conversationId, cardId, now);
  const held = live.map(notice => ({ ...notice, approvals: (notice.approvals ?? []).filter(card => !allowed.has(card.conversationId)) }))
    .filter(notice => notice.approvals.length);
  let retry = windowMs;
  if (held.length) {
    const delays = await Promise.all([...new Set(held.flatMap(notice => notice.approvals.map(card => card.conversationId)))]
      .map(conversationId => approvalNoticeRetryDelay('outbound', conversationId, now)));
    retry = Math.max(windowMs, Math.min(...delays));
  }
  // Persist what is still owed BEFORE any dispatch (at-most-once for what is sent now).
  await deferApprovalNotices(held, retry);
  if (!allowed.size) return;
  const digest = approvalSummary(live.map(notice => ({
    ...notice, approvals: notice.approvals.filter(card => allowed.has(card.conversationId))
  })).filter(notice => notice.approvals.length));
  const operation = approvalDigestQueue.then(async () => {
    const rows: Record<string, ApprovalLimitRow> = { ...parsedLimits.data };
    for (const channel of NOTIFICATION_CHANNELS) {
      const choice = settings.channels[channel];
      if (!choice.enabled || !choice.events['approval-pending']) continue;
      const allowed = choice.destinations.filter(destination => {
        const key = `${channel}:${destination}`;
        const row = rows[key];
        return !row || (now >= row.sentAt && now - row.sentAt >= policy.perDestinationMinutes * 60_000 &&
          (row.day !== utcDay(now) || row.count < policy.dailyCap));
      });
      if (!allowed.length) continue;
      // Reserve per destination durably before contacting the provider. An ambiguous
      // transport failure may lose this digest, but a restart can never flood by replaying it.
      for (const destination of allowed) {
        const key = `${channel}:${destination}`; const previous = rows[key];
        rows[key] = { sentAt: now, day: utcDay(now), count: previous?.day === utcDay(now) ? previous.count + 1 : 1 };
      }
      const trimmed = Object.fromEntries(Object.entries(rows).filter(([, row]) => now - row.sentAt < 48 * 60 * 60_000).slice(-500));
      await writeDurableNow(APPROVAL_LIMIT_STATE, trimmed);
      // Dispatch through the same provider owner, with the selected channel and destination subset.
      await dispatchNotice(digest, { channel, now, destinations: allowed });
    }
  });
  approvalDigestQueue = operation.catch(() => undefined);
  await operation;
}
export async function flushApprovalDigestForTests(now = Date.now()): Promise<void> { await flushApprovalDigest(now); }
async function queueApprovalDigest(notice: OutboundNotice): Promise<void> {
  const settings = await notificationSettings();
  const policy = settings.approvalNotices;
  if (!policy.enabled) {
    const chat = notice.approvals?.[0];
    if (chat && await reserveApprovalNotice('outbound', chat.conversationId, chat.cardId)) await dispatchNotice(notice);
    return;
  }
  if (policy.quietMode || (policy.suppressWhenVisible && approvalAppVisible)) return;
  if (!approvalDigest) approvalDigest = { notices: [], timer: null };
  const batch = approvalDigest;
  const fingerprint = notice.dedupeKey ?? `${notice.approvals?.[0]?.conversationId ?? ''}:${notice.approvals?.[0]?.cardId ?? ''}`;
  if (!batch.notices.some(item => (item.dedupeKey ?? '') === fingerprint)) batch.notices.push(notice);
  await writeDurableNow(APPROVAL_DIGEST_STATE, batch.notices.map(item => ({
    event: item.event, title: 'Approval pending', project: 'Chat Marks', dedupeKey: item.dedupeKey,
    approvals: item.approvals?.map(card => ({ conversationId: card.conversationId, cardId: card.cardId, allow: card.allow })) ?? []
  })));
  if (!batch.timer) { batch.timer = setTimeout(() => { void flushApprovalDigest().catch(error => logWarn(`Approval digest failed (${describeFailure(failureOf(error))})`)); }, policy.windowSeconds * 1000); batch.timer.unref(); }
}
function reserveApprovalDelivery(fingerprint: string, now: number): Promise<boolean> {
  const receiptId = createHash('sha256').update(fingerprint).digest('hex');
  const operation = approvalDeliveryQueue.then(async () => {
    // Strict read: an unreadable ledger must not be treated as an empty one
    // and accidentally replay previously sent external notifications.
    const previous = await readDurable<unknown>(APPROVAL_DELIVERY_STATE, { strict: true });
    const parsed = z.record(z.string().regex(/^[a-f0-9]{64}$/), z.number().finite()).safeParse(previous ?? {});
    if (!parsed.success) return false;
    // A persisted receipt can be ahead of the wall clock after NTP/manual
    // rollback. Preserve its ORIGINAL anchor: rebasing to the earlier clock
    // would shorten the 48h deadline once the clock recovers. A slow but
    // advancing clock eventually reaches the original finite deadline.
    // No wall-clock-only algorithm can measure elapsed time if the clock is
    // frozen forever across restarts. Keep storage bounded to 500 receipts.
    const entries = Object.entries(parsed.data)
      .filter(([, at]) => at > now || now - at < APPROVAL_DELIVERY_TTL_MS)
    if (entries.some(([key]) => key === receiptId)) return false;
    // Reserve BEFORE contacting a provider. Ambiguous provider failures can
    // lose a notice, but never resend an action/reply code after a restart.
    const retained = Object.fromEntries([...entries.slice(-499), [receiptId, now]]);
    await writeDurableNow(APPROVAL_DELIVERY_STATE, retained);
    return true;
  });
  approvalDeliveryQueue = operation.then(() => undefined, () => undefined);
  return operation;
}
const LIMIT_PER_HOUR = 30;
/** Single bounded aggregation owner for bursts of many simultaneous turn completions. */
const batches = new Map<NotificationEvent, { notices: OutboundNotice[]; timer: ReturnType<typeof setTimeout> }>();
export async function queueOutboundNotice(notice: OutboundNotice): Promise<void> {
  await noteNotificationEvent(notice.event).catch(() => logWarn('Notification inbox: event could not be recorded'));
  if (notice.event === 'approval-pending') { await queueApprovalDigest(notice); return; }
  const windowSeconds = (await notificationSettings()).batchWindowSeconds;
  if (!windowSeconds) { await dispatchNotice(notice); return; }
  const current = batches.get(notice.event);
  if (current) {
    if (current.notices.length < 100) current.notices.push(notice);
    return;
  }
  const entry = { notices: [notice], timer: setTimeout(() => {
    batches.delete(notice.event);
    const count = entry.notices.length;
    const payload = count === 1 ? entry.notices[0]! : {
      event: notice.event,
      title: `${count} Chat Marks events`, project: 'Chat Marks',
      ...(entry.notices.some(item => item.approvals?.length) ? { approvals: entry.notices.flatMap(item => item.approvals ?? []).slice(0, 5) } : {})
    };
    void dispatchNotice(payload).catch(error => logWarn(`Notification ${notice.event}: delivery failed (${describeFailure(failureOf(error))})`));
  }, windowSeconds * 1000) };
  entry.timer.unref();
  batches.set(notice.event, entry);
}
function fill(pattern: string, values: Record<string, string>): string {
  return pattern.replace(/\{(title|project|event|excerpt)\}/g, (_, k: string) => values[k] ?? '').slice(0, 1200);
}
async function postJson(channel: NotificationChannel, url: string, headers: Record<string, string>, body: unknown, fetcher: typeof fetch): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    let response: Response;
    try { response = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: controller.signal }); }
    catch (error) {
      const code = networkFailureCode(error);
      // Fetch errors may carry the endpoint URL (Telegram's holds the token): only the code leaves.
      throw deliveryFailure(code === 'unknown' ? 'connection_closed' : code);
    }
    if (!response.ok) {
      const text = await response.text().then(value => value.slice(0, 4096), () => '');
      throw deliveryFailure(httpFailureCode(channel, response.status, text), { httpStatus: response.status });
    }
  } finally { clearTimeout(timeout); }
}
/** Classifies a provider's HTTP refusal; the response text is read here only and never kept. */
export function httpFailureCode(channel: NotificationChannel, status: number, text: string): NotificationFailureCode {
  if (status === 429) return 'rate_limited';
  let metaCode = 0;
  try { metaCode = Number((JSON.parse(text) as { error?: { code?: unknown } }).error?.code ?? 0); } catch { /* not JSON */ }
  if (channel === 'telegram') {
    if (status === 401 || status === 404) return 'invalid_token';
    if ((status === 400 || status === 403) && /chat not found|user not found|bot was blocked|bot was kicked|PEER_ID_INVALID|chat_id is empty|not a member|have no rights/i.test(text)) return 'unknown_destination';
  } else if (channel === 'whatsapp-cloud') {
    if (metaCode === 190 || status === 401) return 'invalid_token';
    if ([4, 80007, 130429, 131048, 131056].includes(metaCode)) return 'rate_limited';
    if ([131026, 131030, 131021, 133010].includes(metaCode)) return 'unknown_destination';
  } else if (channel === 'whatsapp-evolution') {
    if (status === 401 || status === 403) return 'invalid_token';
    if ((status === 400 || status === 404) && /"exists"\s*:\s*false|not exists?|does not exist/i.test(text)) return 'unknown_destination';
  }
  if (status === 401 || status === 403) return 'invalid_token';
  return status >= 500 ? 'http_server_error' : 'http_client_error';
}
function secureBase(base: string, fallback: string): URL {
  let url: URL;
  try { url = new URL(base || fallback); } catch { throw deliveryFailure('config_incomplete'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw deliveryFailure('config_incomplete');
  if (url.username || url.password || url.search || url.hash) throw deliveryFailure('config_incomplete');
  return url;
}
export async function dispatchNotice(notice: OutboundNotice, options: { channel?: NotificationChannel; fetcher?: typeof fetch; now?: number; test?: boolean; destinations?: string[] } = {}): Promise<number> {
  const settings = await notificationSettings();
  const now = options.now ?? Date.now();
  const fetcher = options.fetcher ?? fetch;
  let delivered = 0;
  for (const channel of NOTIFICATION_CHANNELS) {
    if (options.channel && options.channel !== channel) continue;
    const choice = settings.channels[channel];
    if (!options.test && !choice.enabled) { logInfo(`Notification ${channel}: skipped ${notice.event} (channel disabled)`); continue; }
    if (!options.test && !choice.events[notice.event]) { logInfo(`Notification ${channel}: skipped ${notice.event} (event unsubscribed)`); continue; }
    const destinations = options.destinations ?? choice.destinations;
    if (!destinations.length) { logInfo(`Notification ${channel}: skipped ${notice.event} (no destinations)`); continue; }
    // Do not suppress another conversation's completion merely because the
    // first delivery has the same event type. Never log the conversation key.
    const fingerprint = `${channel}:${notice.event}:${notice.dedupeKey ?? ''}`;
    if (!options.test && inFlight.has(fingerprint)) continue;
    if (!options.test && notice.event === 'approval-pending' && notice.dedupeKey) {
      if (!await reserveApprovalDelivery(fingerprint, now)) continue;
    }
    const bucket = counts.get(channel);
    if (!options.test && notice.event !== 'approval-pending' && bucket && now - bucket.at < 3600000 && bucket.count + choice.destinations.length > LIMIT_PER_HOUR) {
      logInfo(`Notification ${channel}: skipped ${notice.event} (hourly limit)`);
      continue;
    }
    if (!options.test && notice.event !== 'approval-pending' && now - (lastSent.get(fingerprint) ?? -Infinity) < settings.throttleMinutes * 60000) {
      logInfo(`Notification ${channel}: skipped ${notice.event} (throttled)`);
      continue;
    }
    if (!options.test) inFlight.add(fingerprint);
    try {
    const values = { title: notice.title.slice(0, 180), project: notice.project.slice(0, 160), event: notice.event, excerpt: choice.includeExcerpt ? (notice.excerpt ?? '').slice(0, 160) : '' };
    const title = fill(choice.titleTemplate, values);
    const body = fill(choice.bodyTemplate, values);
    const cfg = choice.config;
    if (channel !== 'whatsapp-web' && !(await notificationCredentialPresence())[channel]) throw deliveryFailure('credential_missing', { channel });
    let reachedProvider = false;
    try {
    const deliver = async (secret: string) => {
    reachedProvider = true;
    if (channel === 'smtp') {
      if (!cfg.host || !cfg.from) throw deliveryFailure('config_incomplete');
      for (const to of destinations) {
        await sendSmtp({ host: cfg.host, port: Number(cfg.port || (cfg.security === 'tls' ? 465 : 587)), security: cfg.security === 'tls' ? 'tls' : 'starttls', username: cfg.username ?? '', password: secret, from: cfg.from, to, subject: title, body, ...(cfg.tlsFingerprint ? { pinnedFingerprint: cfg.tlsFingerprint } : {}) });
        delivered++;
      }
    } else if (channel === 'telegram') {
      const base = secureBase(cfg.apiBase ?? '', 'https://api.telegram.org');
      for (const chat_id of destinations) {
        const url = new URL(`/bot${encodeURIComponent(secret)}/sendMessage`, base);
        await postJson(channel, url.toString(), {}, { chat_id, text: `${title}\n${body}` }, fetcher); delivered++;
      }
    } else if (channel === 'whatsapp-web') {
      for (const number of destinations) {
        const replies = await approvalReplyLines(number, notice.approvals);
        try { await sendWhatsAppWeb(number, `${title}\n${body}${replies}`); }
        catch { throw deliveryFailure('whatsapp_disconnected'); }
        delivered++;
      }
    } else if (channel === 'whatsapp-cloud') {
      if (!cfg.phoneId || !/^\d{3,30}$/.test(cfg.phoneId) || !cfg.template) throw deliveryFailure('config_incomplete');
      const base = secureBase(cfg.apiBase ?? '', 'https://graph.facebook.com');
      const parameters = (cfg.parameters || '').split(',').map(part => part.trim()).filter(Boolean);
      const template = {
        name: cfg.template,
        language: { code: cfg.language || 'pt_BR' },
        ...(parameters.length ? { components: [{ type: 'body', parameters: parameters.map(name => ({ type: 'text', text: ({ ...values, body } as Record<string, string>)[name] ?? '' })) }] } : {})
      };
      for (const to of destinations) {
        const version = /^\/v\d+\.\d+\/?$/.test(base.pathname) ? base.pathname.replace(/\/$/, '') : '/v22.0';
        if (base.pathname !== '/' && !/^\/v\d+\.\d+\/?$/.test(base.pathname)) throw deliveryFailure('config_incomplete');
        const url = new URL(`${version}/${cfg.phoneId}/messages`, base.origin);
        await postJson(channel, url.toString(), { Authorization: `Bearer ${secret}` }, { messaging_product: 'whatsapp', to, type: 'template', template }, fetcher); delivered++;
      }
    } else {
      if (!cfg.baseUrl || !cfg.instance) throw deliveryFailure('config_incomplete');
      const base = secureBase(cfg.baseUrl, 'https://localhost');
      for (const number of destinations) {
        const url = new URL(`message/sendText/${encodeURIComponent(cfg.instance)}`, base.toString().replace(/\/?$/, '/'));
        await postJson(channel, url.toString(), { apikey: secret }, { number, text: `${title}\n${body}` }, fetcher); delivered++;
      }
    }
    };
    if (channel === 'whatsapp-web') await deliver('');
    else await withNotificationCredential(channel, deliver);
    } catch (error) {
      if (error instanceof NotificationDeliveryError) throw new NotificationDeliveryError({ ...error.failure, channel });
      // Before the callback ran, Vault K could not open the stored credential.
      throw deliveryFailure(reachedProvider ? networkFailureCode(error) : 'credential_unavailable', { channel });
    }
    if (!options.test && delivered) {
      lastSent.set(fingerprint, now);
      counts.set(channel, { at: bucket && now - bucket.at < 3600000 ? bucket.at : now, count: (bucket && now - bucket.at < 3600000 ? bucket.count : 0) + destinations.length });
    }
    logInfo(`Notification ${channel}: ${options.test ? 'test' : notice.event} sent to ${destinations.length} destination(s)`);
    } finally {
      if (!options.test) inFlight.delete(fingerprint);
    }
  }
  return delivered;
}
export async function testNotificationChannel(channel: NotificationChannel): Promise<{ delivered: number }> {
  return { delivered: await dispatchNotice({ event: 'turn-completed', title: 'Chat Marks test', project: 'Chat Marks' }, { channel, test: true }) };
}
