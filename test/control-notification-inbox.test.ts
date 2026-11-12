import { afterAll, beforeAll, expect, it } from 'vitest';
import { initDurableStore, flushDurable, resetDurableForTests } from '../src/main/durable.js';
import { acknowledgeNotification, listNotificationInbox, noteNotificationEvent } from '../src/main/control-notification-inbox.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let directory: string;
beforeAll(async () => {
  directory = await makeTempDir('marks-notification-inbox-');
  initDurableStore(directory);
});
afterAll(async () => {
  await flushDurable();
  resetDurableForTests();
  await removeTempDir(directory);
});

it('records events without content, survives a storage reload and acknowledges once', async () => {
  await noteNotificationEvent('turn-completed', 1700000000000);
  await noteNotificationEvent('turn-failed', 1700000000001);
  const first = await listNotificationInbox();
  expect(first.total).toBe(2);
  expect(first.notifications.map(row => row.event)).toEqual(['turn-failed', 'turn-completed']);
  expect(Object.keys(first.notifications[0]!).sort()).toEqual(['acknowledgedAt', 'createdAt', 'event', 'id']);
  const id = first.notifications[0]!.id;
  expect((await acknowledgeNotification(id, 1700000000010)).replayed).toBe(false);
  expect((await acknowledgeNotification(id, 1700000001000)).replayed).toBe(true);
  expect((await listNotificationInbox()).notifications[0]?.acknowledgedAt).toBe(1700000000010);
  await expect(acknowledgeNotification('00000000-0000-4000-8000-000000000001')).rejects.toMatchObject({ code: 'notification_not_found', status: 404 });
});
