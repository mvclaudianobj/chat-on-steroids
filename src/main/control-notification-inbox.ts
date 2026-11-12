/**
 * Small durable inbox of notification EVENTS, not outbound delivery receipts.
 * The event owner calls noteNotificationEvent before attempting phone delivery.
 * Nothing here stores messages, contact addresses, approval cards or secrets.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { NotificationEvent } from '../shared/notification-center.js';
import { NOTIFICATION_EVENTS } from '../shared/notification-center.js';
import { readDurable, writeDurableNow } from './durable.js';
import { RequestError } from './control-request-error.js';

const STATE = 'control-notification-inbox';
const MAX_ITEMS = 500;
const MAX_AGE_MS = 14 * 24 * 60 * 60_000;
const recordSchema = z.object({
  id: z.string().uuid(), event: z.enum(NOTIFICATION_EVENTS), createdAt: z.number().int().nonnegative(),
  acknowledgedAt: z.number().int().nonnegative().nullable()
}).strict();
const schema = z.object({ version: z.literal(1), notifications: z.array(recordSchema).max(MAX_ITEMS) }).strict();
export type InboxNotification = z.infer<typeof recordSchema>;
let writes: Promise<unknown> = Promise.resolve();

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const result = writes.then(work);
  writes = result.catch(() => undefined);
  return result;
}

async function load(): Promise<InboxNotification[]> {
  const raw = await readDurable<unknown>(STATE, { strict: true });
  const result = schema.safeParse(raw ?? { version: 1, notifications: [] });
  if (!result.success) throw new RequestError(409, 'inbox_unreadable');
  return result.data.notifications;
}

/** One factual event per invocation; call only at an actual notice source. */
export function noteNotificationEvent(event: NotificationEvent, at = Date.now()): Promise<void> {
  return serialize(async () => {
    const previous = await load();
    const now = Math.max(0, Math.floor(at));
    const next = [...previous.filter(row => row.createdAt >= now - MAX_AGE_MS),
      { id: randomUUID(), event, createdAt: now, acknowledgedAt: null }].slice(-MAX_ITEMS);
    await writeDurableNow(STATE, { version: 1, notifications: next });
  });
}

export function listNotificationInbox(limit = 50): Promise<{ notifications: InboxNotification[]; total: number }> {
  return serialize(async () => {
    const notifications = await load();
    return { notifications: notifications.slice(-limit).reverse(), total: notifications.length };
  });
}

export function acknowledgeNotification(id: string, at = Date.now()): Promise<{ notification: InboxNotification; replayed: boolean }> {
  return serialize(async () => {
    const records = await load();
    const index = records.findIndex(row => row.id === id);
    if (index < 0) throw new RequestError(404, 'notification_not_found');
    const existing = records[index]!;
    if (existing.acknowledgedAt !== null) return { notification: existing, replayed: true };
    const notification = { ...existing, acknowledgedAt: Math.max(existing.createdAt, Math.floor(at)) };
    records[index] = notification;
    await writeDurableNow(STATE, { version: 1, notifications: records });
    return { notification, replayed: false };
  });
}
