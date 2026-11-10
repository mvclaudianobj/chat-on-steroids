/** The Performance panel's contract: one read of what each Chat Marks process costs right now. */

/**
 * `closable`: quiet for two minutes and app-owned, so the idle-tab policy may release it.
 * `busy`: a running turn, approval card, queued or unsent message, tool or goal keeps it open.
 * `kept`: quiet or not app-owned (the person's own chat); never offered for closing.
 */
export type PerfTabState = 'closable' | 'busy' | 'kept';

export interface PerfProcessRow {
  pid: number;
  kind: 'ui' | 'tab' | 'other';
  /** Window title or process type; never a message, path or account name. */
  label: string;
  conversationId: string | null;
  cpuPercent: number;
  rssMb: number;
  state: PerfTabState | null;
}

export interface PerfSnapshot {
  at: number;
  rows: PerfProcessRow[];
  totalRssMb: number;
  /** The tab "Close the heaviest idle tab" would release, or null when none is eligible. */
  heaviestIdle: { conversationId: string; pid: number; label: string; rssMb: number } | null;
  /** The built-in browser owns the tabs; an external browser's processes are not Chat Marks'. */
  tabsAvailable: boolean;
  /** Pages alive and the last hour's churn; null while the built-in browser is not running. */
  tabStats: { alive: number; lastHour: { opened: number; reopened: number; reused: number; evicted: number; closed: number } } | null;
}

export type PerfCloseResult = { requested: true; label: string; rssMb: number } | { requested: false; reason: 'none-idle' | 'not-eligible' };

export interface PerfMetricInput { pid: number; type: string; cpuPercent: number; workingSetKb: number }
export interface PerfTabInput { pid: number; title: string; conversationId: string | null }
export interface PerfReleaseInput { reusable: ReadonlySet<string>; protectedChats: ReadonlySet<string>; managed: ReadonlySet<string> }

const mb = (kb: number): number => Math.round(kb / 1024);
const round1 = (value: number): number => Math.round(value * 10) / 10;

/** Pure: joins the OS process metrics with the window and tab owners and the release policy's view. */
export function buildPerfSnapshot(input: {
  now: number; metrics: readonly PerfMetricInput[]; uiPids: ReadonlyMap<number, string>;
  tabs: readonly PerfTabInput[]; release: PerfReleaseInput; tabsAvailable: boolean; tabStats?: PerfSnapshot['tabStats'];
}): PerfSnapshot {
  const tabByPid = new Map(input.tabs.map(tab => [tab.pid, tab]));
  const rows: PerfProcessRow[] = input.metrics.map(metric => {
    const tab = tabByPid.get(metric.pid);
    const ui = input.uiPids.get(metric.pid);
    let state: PerfTabState | null = null;
    if (tab) {
      const id = tab.conversationId;
      state = id && input.release.protectedChats.has(id) ? 'busy'
        : id && input.release.reusable.has(id) && input.release.managed.has(id) ? 'closable' : 'kept';
    }
    return {
      pid: metric.pid, kind: tab ? 'tab' : ui !== undefined ? 'ui' : 'other',
      label: tab ? tab.title.slice(0, 80) : ui ?? metric.type,
      conversationId: tab?.conversationId ?? null,
      cpuPercent: round1(metric.cpuPercent), rssMb: mb(metric.workingSetKb), state
    } satisfies PerfProcessRow;
  }).sort((a, b) => b.rssMb - a.rssMb);
  const heaviest = rows.find(row => row.kind === 'tab' && row.state === 'closable' && row.conversationId);
  return {
    at: input.now, rows, totalRssMb: rows.reduce((sum, row) => sum + row.rssMb, 0), tabsAvailable: input.tabsAvailable, tabStats: input.tabStats ?? null,
    heaviestIdle: heaviest ? { conversationId: heaviest.conversationId!, pid: heaviest.pid, label: heaviest.label, rssMb: heaviest.rssMb } : null
  };
}
