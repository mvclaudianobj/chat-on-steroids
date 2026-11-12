import { beforeEach, describe, expect, it } from 'vitest';
import { historyTelemetrySnapshot, recordHistoryTelemetry, resetHistoryTelemetryForTests } from '../src/main/history-telemetry.js';

describe('passive history telemetry', () => {
  beforeEach(() => resetHistoryTelemetryForTests());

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
