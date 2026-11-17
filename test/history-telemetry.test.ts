import { beforeEach, describe, expect, it } from 'vitest';
import { historyTelemetrySnapshot, recordHistoryTelemetry, resetHistoryTelemetryForTests } from '../src/main/history-telemetry.js';

describe('passive history telemetry', () => {
  beforeEach(() => resetHistoryTelemetryForTests());

  it('keeps all existing totals while grouping slot observations without claiming account or IP identity', () => {
    recordHistoryTelemetry('provider-limit-observed', { at: 1000, slot: 2,
      conversationId: 'slot-2-chat', retryAtObserved: true });
    recordHistoryTelemetry('resume-opening-failed', { at: 1001, slot: 3, conversationId: 'slot-3-chat' });
    recordHistoryTelemetry('governor-admitted', { at: 1002, slot: 1, conversationId: 'slot-1-chat' });
    const snapshot = historyTelemetrySnapshot(1003);
    expect(snapshot.windows[0]!.provider.limitNotices).toBe(1);
    expect(snapshot.windows[0]!.resume.openingFailures).toBe(1);
    expect(snapshot.bySlot?.[1][0]!.governor.admitted).toBe(1);
    expect(snapshot.bySlot?.[2][0]!.provider.retryAtObserved).toBe(1);
    expect(snapshot.bySlot?.[2][0]!.provider.accountKnownEvents).toBe(0);
    expect(snapshot.bySlot?.[3][0]!.resume.openingFailures).toBe(1);
    expect(snapshot.bySlot?.[1][0]!.resume.openingFailures).toBe(0);
    expect(snapshot.bySlot?.[2][0]!.provider.http429StatusObserved).toBeNull();
  });

  it('keeps an observation without proven slot in global totals only', () => {
    recordHistoryTelemetry('provider-limit-observed', { at: 1000,
      conversationId: 'unattributed', retryAtObserved: true });
    const snapshot = historyTelemetrySnapshot(1001);
    expect(snapshot.windows[0]!.provider.limitNotices).toBe(1);
    for (const slot of [1, 2, 3] as const) {
      expect(snapshot.bySlot?.[slot][0]!.provider.limitNotices).toBe(0);
      expect(snapshot.bySlot?.[slot][0]!.provider.accountKnownEvents).toBe(0);
    }
  });

  it('keeps governor decisions separate from provider notices and network facts', () => {
    recordHistoryTelemetry('governor-admitted', { at: 10_000, conversationId: 'chat-a' });
    recordHistoryTelemetry('provider-limit-observed', { at: 11_000, conversationId: 'chat-a', retryAtObserved: true,
      browserId: 'abcdefghijklmnop', browserKind: 'external' });
    const minute = historyTelemetrySnapshot(12_000).windows[0]!;
    expect(minute.governor.admitted).toBe(1);
    expect(minute.provider.limitNotices).toBe(1);
    expect(minute.provider.retryAtObserved).toBe(1);
    expect(minute.provider.externalBrowserEvents).toBe(1);
    expect(minute.provider.accountUnknownEvents).toBe(1);
    expect(minute.provider.ipUnknownEvents).toBe(1);
    expect(minute.provider.http429StatusObserved).toBeNull();
    expect(minute.provider.providerGetRequestsObserved).toBeNull();
  });

  it('uses fixed windows and bounds retained events', () => {
    recordHistoryTelemetry('provider-limit-observed', { at: 1, conversationId: 'old' });
    recordHistoryTelemetry('provider-limit-observed', { at: 3_600_001, conversationId: 'new' });
    const snapshot = historyTelemetrySnapshot(3_600_002);
    expect(snapshot.windows.map(row => row.minutes)).toEqual([1, 5, 15, 60]);
    expect(snapshot.windows[3]!.provider.limitNotices).toBe(1);
    expect(snapshot.retainedEvents).toBe(1);
  });

  it('reports unknown browser, account and IP provenance when absent', () => {
    recordHistoryTelemetry('provider-limit-observed', { at: 5_000, conversationId: 'chat' });
    const provider = historyTelemetrySnapshot(5_000).windows[0]!.provider;
    expect(provider.unknownBrowserEvents).toBe(1);
    expect(provider.accountUnknownEvents).toBe(1);
    expect(provider.ipUnknownEvents).toBe(1);
    expect(provider.windowUnknownEvents).toBe(1);
  });
});
