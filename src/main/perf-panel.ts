/**
 * Performance panel: per-process CPU and memory for the main window and every ChatGPT tab of the
 * built-in browser, and the one action it offers, releasing the heaviest quiet tab. Nothing here
 * closes a page: the request goes to the bridge's idle-tab policy, which keeps every protection
 * (running turn, approval card, queued or unsent message) and waits for the extension's own proof.
 */
import { app, BrowserWindow } from 'electron';
import { buildPerfSnapshot, type PerfCloseResult, type PerfSnapshot } from '../shared/perf.js';
import { requestIdleTabClose, tabReleaseView } from './bridge.js';
import { loadedCosBrowser } from './cos-browser/selection.js';

export function collectPerfSnapshot(): PerfSnapshot {
  const uiPids = new Map<number, string>();
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
    const pid = window.webContents.getOSProcessId();
    if (pid > 0 && !uiPids.has(pid)) uiPids.set(pid, window.getTitle().slice(0, 80) || 'Chat Marks');
  }
  const cos = loadedCosBrowser();
  const tabs = cos?.running() ? cos.tabProcesses().map(tab => ({ pid: tab.pid, title: tab.title || 'ChatGPT', conversationId: tab.conversationId })) : [];
  return buildPerfSnapshot({
    now: Date.now(),
    metrics: app.getAppMetrics().map(metric => ({ pid: metric.pid, type: metric.type, cpuPercent: metric.cpu.percentCPUUsage, workingSetKb: metric.memory.workingSetSize })),
    uiPids, tabs, release: tabReleaseView(), tabsAvailable: !!cos?.running(), tabStats: cos?.running() ? cos.tabStats() : null
  });
}

/** Asks the idle-tab policy to release the heaviest eligible tab; the policy and the extension decide. */
export function closeHeaviestIdleTab(): PerfCloseResult {
  const heaviest = collectPerfSnapshot().heaviestIdle;
  if (!heaviest) return { requested: false, reason: 'none-idle' };
  return requestIdleTabClose(heaviest.conversationId)
    ? { requested: true, label: heaviest.label, rssMb: heaviest.rssMb }
    : { requested: false, reason: 'not-eligible' };
}
