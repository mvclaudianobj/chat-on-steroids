import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { getLog } from '../src/main/logger.js';
import { attributionTelemetrySnapshot, flushAttributionTelemetryForTests, noteAttributionCall, noteAttributionStage, noteUnattributedRequest, resetAttributionTelemetryForTests } from '../src/main/session/attribution-telemetry.js';

let baseline = 0;
beforeEach(() => { resetAttributionTelemetryForTests(); baseline = getLog().length; });
afterEach(() => { resetAttributionTelemetryForTests(); vi.useRealTimers(); });
it('coalesces one stateless request with thirty calls into exactly one warning', () => {
  for (let i = 0; i < 30; i++) { noteAttributionCall('wfr_thirty'); noteUnattributedRequest('wfr_thirty'); }
  flushAttributionTelemetryForTests();
  const warnings = getLog().slice(baseline).filter(row => row.message.includes('no page evidence for wfr_thirty'));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]!.message).toContain('calls=30');
  expect(attributionTelemetrySnapshot('wfr_thirty')).toMatchObject({ calls: 30, warned: true });
});
it('does not promote unknown requests, including when stages arrive late or from another page', () => {
  noteAttributionCall('wfr_unknown');
  noteUnattributedRequest('wfr_unknown');
  flushAttributionTelemetryForTests();
  noteAttributionStage('wfr_unknown', 'page-read', { visibility: 'hidden', build: '123456abcdef' });
  noteAttributionStage('wfr_unknown', 'ACK conflict', { failure: 'conflict' });
  expect(attributionTelemetrySnapshot('wfr_unknown')).toMatchObject({ calls: 1, warned: true });
  expect(attributionTelemetrySnapshot('wfr_unknown')?.stages).toEqual(['page-read', 'ACK conflict']);
  expect(getLog().slice(baseline).filter(row => row.message.includes('no page evidence for wfr_unknown'))).toHaveLength(1);
});
it('logs only validated nonsecret diagnostic dimensions, and deduplicates stages', () => {
  const malicious = 'secret=never-log-this';
  noteAttributionStage('wfr_clean', 'POST /correlations', { visibility: malicious, build: malicious });
  noteAttributionStage('wfr_clean', 'POST /correlations');
  const lines = getLog().slice(baseline).filter(row => row.message.includes('request telemetry: wfr_clean'));
  expect(lines).toHaveLength(1);
  expect(lines[0]?.message).toContain('build=unknown visibility=unknown');
  expect(lines[0]?.message).not.toContain(malicious);
});

it('does not rewarn an identical request after active cache eviction or expiry', async () => {
  vi.useFakeTimers();
  noteAttributionCall('wfr_same'); noteUnattributedRequest('wfr_same'); flushAttributionTelemetryForTests();
  for (let i = 0; i < 1030; i++) noteAttributionCall(`wfr_other_${i}`);
  await vi.advanceTimersByTimeAsync(3_600_001);
  noteAttributionCall('wfr_same'); noteUnattributedRequest('wfr_same'); flushAttributionTelemetryForTests();
  expect(getLog().slice(baseline).filter(row => row.message.includes('no page evidence for wfr_same'))).toHaveLength(1);
});

it('updates the aggregate after calls arrive later without repeating the warning', async () => {
  vi.useFakeTimers();
  noteAttributionCall('wfr_late'); noteUnattributedRequest('wfr_late');
  await vi.advanceTimersByTimeAsync(150);
  for (let i = 0; i < 29; i++) noteAttributionCall('wfr_late');
  await vi.advanceTimersByTimeAsync(1_100);
  const lines = getLog().slice(baseline).filter(row => row.message.includes('wfr_late'));
  expect(lines.filter(row => row.message.includes('no page evidence'))).toHaveLength(1);
  expect(lines.some(row => row.message.includes('aggregate_calls=30'))).toBe(true);
});


it('keeps lifetime aggregate count monotonic across eviction after an initial 30-call warning', async () => {
  vi.useFakeTimers();
  for (let i = 0; i < 30; i++) noteAttributionCall('wfr_aggregate_evicted');
  noteUnattributedRequest('wfr_aggregate_evicted');
  flushAttributionTelemetryForTests();
  for (let i = 0; i < 1030; i++) noteAttributionCall(`wfr_eviction_pressure_${i}`);
  noteAttributionCall('wfr_aggregate_evicted');
  await vi.advanceTimersByTimeAsync(150);
  const logs = getLog().slice(baseline).map(entry => entry.message);
  expect(logs.filter(message => message.includes('no page evidence for wfr_aggregate_evicted'))).toHaveLength(1);
  expect(logs.filter(message => message.includes('request attribution aggregate: wfr_aggregate_evicted'))).toEqual([
    'request attribution aggregate: wfr_aggregate_evicted aggregate_calls=31'
  ]);
});

it('keeps lifetime aggregate count monotonic across a TTL reset after warning', async () => {
  vi.useFakeTimers();
  for (let i = 0; i < 30; i++) noteAttributionCall('wfr_aggregate_ttl');
  noteUnattributedRequest('wfr_aggregate_ttl');
  flushAttributionTelemetryForTests();
  await vi.advanceTimersByTimeAsync(3_600_001);
  noteAttributionCall('wfr_aggregate_ttl');
  await vi.advanceTimersByTimeAsync(150);
  const logs = getLog().slice(baseline).map(entry => entry.message);
  expect(logs.filter(message => message.includes('no page evidence for wfr_aggregate_ttl'))).toHaveLength(1);
  expect(logs.filter(message => message.includes('request attribution aggregate: wfr_aggregate_ttl'))).toEqual([
    'request attribution aggregate: wfr_aggregate_ttl aggregate_calls=31'
  ]);
});
