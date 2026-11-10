import { $, el } from './dom.js';
import { t } from './i18n.js';
import type { PerfSnapshot } from '../shared/perf.js';

type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
interface PerfApi {
  perfSnapshot(): Promise<Reply<PerfSnapshot>>;
  perfCloseHeaviestIdle(): Promise<Reply<import('../shared/perf.js').PerfCloseResult>>;
}

/** The text of one tab's state; the process label is the window or tab title, shown as it is. */
export function perfStateText(state: 'closable' | 'busy' | 'kept' | null): string {
  return state === 'closable' ? t('Idle: can be closed') : state === 'busy' ? t('In use: kept open') : state === 'kept' ? t('Kept open') : '';
}

/**
 * Settings: CPU and memory of this window and of each ChatGPT tab, the page churn of the last hour, and
 * one button that asks the idle-tab policy to release the heaviest quiet tab. It reads only while it is
 * on screen, every three seconds, so a closed Settings costs nothing.
 */
export function initPerformancePanel(api: PerfApi, toast: (message: string) => void): void {
  const panel = document.getElementById('perfPanel');
  if (!panel) return;
  let busy = false;
  const paint = (snapshot: PerfSnapshot): void => {
    const rows = $('perfRows');
    rows.replaceChildren(...snapshot.rows.slice(0, 40).map(row => {
      const line = el('tr');
      const cells = [row.label, `${row.cpuPercent}%`, `${row.rssMb} MB`, perfStateText(row.state)];
      cells.forEach((text, index) => { const cell = el('td', index === 0 ? 'perf-label' : 'perf-num'); cell.textContent = text; line.append(cell); });
      return line;
    }));
    const stats = snapshot.tabStats;
    $('perfSummary').textContent = t('Total memory: {0} MB', [snapshot.totalRssMb]) + (stats
      ? ' · ' + t('Tabs open: {0}', [stats.alive]) + ' · ' + t('Last hour: {0} opened, {1} reopened, {2} reused, {3} closed', [stats.lastHour.opened, stats.lastHour.reopened, stats.lastHour.reused, stats.lastHour.closed + stats.lastHour.evicted])
      : '');
    $('perfBrowserNote').hidden = snapshot.tabsAvailable;
    $<HTMLButtonElement>('perfCloseHeaviest').disabled = busy || !snapshot.heaviestIdle;
  };
  const refresh = async (): Promise<void> => {
    const reply = await api.perfSnapshot().catch(() => null);
    if (!reply?.ok) { $('perfSummary').textContent = t('Could not read the process list.'); return; }
    paint(reply.data);
  };
  $('perfRefresh').addEventListener('click', () => void refresh());
  $('perfCloseHeaviest').addEventListener('click', async () => {
    if (busy) return;
    busy = true; $<HTMLButtonElement>('perfCloseHeaviest').disabled = true;
    try {
      const reply = await api.perfCloseHeaviestIdle().catch(() => null);
      if (!reply?.ok) toast(t('Could not read the process list.'));
      else if (reply.data.requested) toast(t('Closing {0} ({1} MB) as soon as it is safe.', [reply.data.label, reply.data.rssMb]));
      else toast(reply.data.reason === 'none-idle' ? t('No idle tab can be closed right now.') : t('That tab cannot be closed safely now.'));
    } finally { busy = false; await refresh(); }
  });
  window.setInterval(() => { if (document.visibilityState === 'visible' && panel.checkVisibility?.()) void refresh(); }, 3_000);
}
