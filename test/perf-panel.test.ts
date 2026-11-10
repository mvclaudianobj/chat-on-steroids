import { describe, expect, it } from 'vitest';
import { buildPerfSnapshot } from '../src/shared/perf.js';

const metrics = [
  { pid: 10, type: 'Tab', cpuPercent: 99.96, workingSetKb: 2_600_000 },
  { pid: 20, type: 'Tab', cpuPercent: 0.04, workingSetKb: 900_000 },
  { pid: 21, type: 'Tab', cpuPercent: 1, workingSetKb: 650_000 },
  { pid: 22, type: 'Tab', cpuPercent: 2, workingSetKb: 800_000 },
  { pid: 23, type: 'Tab', cpuPercent: 0, workingSetKb: 700_000 },
  { pid: 30, type: 'GPU', cpuPercent: 3, workingSetKb: 100_000 }
];
const base = {
  now: 1, metrics, uiPids: new Map([[10, 'Chat Marks']]), tabsAvailable: true,
  tabs: [
    { pid: 20, title: 'Idle heavy', conversationId: 'c-idle' },
    { pid: 21, title: 'Running turn', conversationId: 'c-run' },
    { pid: 22, title: 'Not app-owned', conversationId: 'c-own' },
    { pid: 23, title: 'Unknown url', conversationId: null }
  ]
};
const release = {
  reusable: new Set(['c-idle', 'c-run', 'c-own']),
  protectedChats: new Set(['c-run']),
  managed: new Set(['c-idle', 'c-run'])
};

describe('performance panel snapshot', () => {
  it('lists the window, tabs and helpers by memory and picks the heaviest releasable tab', () => {
    const snapshot = buildPerfSnapshot({ ...base, release });
    expect(snapshot.rows.map(row => row.pid)).toEqual([10, 20, 22, 23, 21, 30]);
    expect(snapshot.rows[0]).toMatchObject({ kind: 'ui', label: 'Chat Marks', rssMb: 2539, cpuPercent: 100 });
    expect(snapshot.heaviestIdle).toEqual({ conversationId: 'c-idle', pid: 20, label: 'Idle heavy', rssMb: 879 });
    expect(snapshot.totalRssMb).toBe(snapshot.rows.reduce((sum, row) => sum + row.rssMb, 0));
  });

  it('never offers a tab the policy protects, one the app does not own, or one without a conversation', () => {
    const snapshot = buildPerfSnapshot({ ...base, release });
    const state = Object.fromEntries(snapshot.rows.filter(row => row.kind === 'tab').map(row => [row.pid, row.state]));
    expect(state).toEqual({ 20: 'closable', 21: 'busy', 22: 'kept', 23: 'kept' });
  });

  it('offers nothing when the release policy is stale or empty, or a running tab is the heaviest', () => {
    const empty = new Set<string>();
    expect(buildPerfSnapshot({ ...base, release: { reusable: empty, protectedChats: empty, managed: empty } }).heaviestIdle).toBeNull();
    const heavyRun = buildPerfSnapshot({
      ...base, tabs: [{ pid: 20, title: 'x', conversationId: 'c-run' }],
      release: { reusable: new Set(['c-run']), protectedChats: new Set(['c-run']), managed: new Set(['c-run']) }
    });
    expect(heavyRun.heaviestIdle).toBeNull();
    expect(heavyRun.rows.find(row => row.pid === 20)?.state).toBe('busy');
  });
});
