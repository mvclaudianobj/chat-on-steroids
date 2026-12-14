/**
 * The app's one CoS browser, running while it is the selected ChatGPT browser. Load it through
 * selection.ts: this module installs app hooks as it loads, and the default path never loads it.
 */
import { app, ipcMain, Notification, type WebContents } from 'electron';
import { markspanelAccessBlocked } from '../markspanel-auth.js';
import path from 'node:path';
import { bridgeStatus, onBridgeChange, tabEvictable } from '../bridge.js';
import { getConfig, updateConfig } from '../config.js';
import { logWarn } from '../logger.js';
import { mainText } from '../main-texts.js';
import { shouldShowTrayIcon } from '../window-lifecycle.js';
import { liveConversations, onSessionChange } from '../session/recorder.js';
import { pendingBrowserInputs } from '../session/input.js';
import { approvalWaitingChats } from '../approval-wait.js';
import { runningToolCalls } from '../mcp/call-context.js';
import { CosBrowser, HOME_URL } from './host.js';
import { getConfiguredSlotBrowserConfig, getSlotRoutingConfig, owningSlot, slotRoutingReady } from '../slot-routing.js';
import { observedEmbeddedSlotConnection } from '../bridge.js';

// From the app root, not this file: loaded on demand, this module is a chunk in out/main/chunks,
// where `../preload` would name a folder that does not exist.
const out = path.join(app.getAppPath(), 'out');

export const cosBrowser = new CosBrowser({
  preloadDir: path.join(out, 'preload'),
  rendererDir: path.join(out, 'renderer'),
  rendererUrl: () => process.env.ELECTRON_RENDERER_URL ?? null,
  onUserHide: showTrayHint,
  minimizeTo: () => {
    const { cosBrowserMinimize, showTrayIcon } = getConfig().ui;
    return cosBrowserMinimize === 'tray' && shouldShowTrayIcon(process.platform, showTrayIcon) ? 'tray' : 'taskbar';
  }
});

cosBrowser.setTabPolicy({
  max: () => getSlotRoutingConfig(1)?.tabsToKeepOpen ?? 16,
  idleMs: () => Math.max(120_000, (getSlotRoutingConfig(1)?.closeIdleTabsMinutes ?? 5) * 60_000),
  workIdle: async () => {
    if (liveConversations().some(chat => chat.generating || chat.activeTurnId) ||
        approvalWaitingChats().length > 0 || runningToolCalls(null) > 0 ||
        (await pendingBrowserInputs()).length > 0) return false;
    return true;
  },
  evictable: tabEvictable
});

/** Created only AFTER native CEO consent. Never started by sync, a worker or
 * loading the module. Each object owns a separate partition, model and worker. */
const extraBrowsers = new Map<2 | 3, CosBrowser>();

function activeBrowsers(): CosBrowser[] {
  return [cosBrowser, ...extraBrowsers.values()];
}

export function loadedAdditionalCosBrowser(slot: 2 | 3): CosBrowser | null {
  return extraBrowsers.get(slot) ?? null;
}

/** Only an already-opened extra slot may authorize its exact HTTPS login navigation chain. */
export function allowsAdditionalSlotNavigation(contents: WebContents, url: string, redirect: boolean): boolean {
  return [...extraBrowsers.values()].some(browser => browser.usesSlotPopupNavigationGuard(contents) ||
    browser.allowsSlotLoginNavigation(contents, url, redirect));
}

/** Main-process operation reached only after a trusted native UI gesture and
 * CEO confirmation. It is never exposed as a direct renderer or model API. */
export async function openConfirmedSlotBrowser(slot: 2 | 3, stillAllowed: () => boolean | Promise<boolean> = () => true,
  initialUrl?: string): Promise<void> {
  if (!(await stillAllowed())) throw new Error('Application is shutting down');
  if (!slotRoutingReady())
    throw new Error(mainText('Slot routing is unavailable; the isolated browser will remain closed.'));
  const configured = getConfiguredSlotBrowserConfig(slot);
  if (!configured || configured.browser !== 'cos')
    throw new Error(mainText('Configure this slot to use the built-in browser before opening it.'));
  let browser = extraBrowsers.get(slot);
  if (!browser) {
    browser = new CosBrowser({
      slot,
      preloadDir: path.join(out, 'preload'),
      rendererDir: path.join(out, 'renderer'),
      rendererUrl: () => process.env.ELECTRON_RENDERER_URL ?? null,
      onUserHide: showTrayHint,
      minimizeTo: () => getConfig().ui.cosBrowserMinimize === 'tray' ? 'tray' : 'taskbar'
    });
    browser.setTabPolicy({
      max: () => getSlotRoutingConfig(slot)?.tabsToKeepOpen ?? 16,
      idleMs: () => Math.max(120_000, (getSlotRoutingConfig(slot)?.closeIdleTabsMinutes ?? 5) * 60_000),
      workIdle: async () => {
        if (liveConversations().some(chat => chat.generating || chat.activeTurnId) ||
            approvalWaitingChats().length > 0 || runningToolCalls(null) > 0 ||
            (await pendingBrowserInputs()).length > 0) return false;
        return true;
      },
      evictable: tabEvictable
    });
    extraBrowsers.set(slot, browser);
  }
  if (!(await stillAllowed())) throw new Error('Application is shutting down');
  browser.activateByOwner();
  await browser.open(initialUrl ?? HOME_URL, { reveal: true, stillAllowed }); // Explicit native-confirmed action, never startup.
  paintCompanion();
  paintGenerating();
}

/** Opens a URL only in the already activated host for its owning slot. */
export async function openAdditionalSlotUrl(slot: 2 | 3, url: string, reveal: boolean,
  stillAllowed: () => boolean | Promise<boolean> = () => true): Promise<void> {
  if (!(await stillAllowed())) throw new Error('Application is shutting down');
  const browser = extraBrowsers.get(slot);
  if (!browser?.running()) throw new Error(`Slot ${slot} browser is not running`);
  await browser.open(url, { reveal, stillAllowed });
}

/**
 * The first time the user closes or minimizes the CoS browser, says where it went: it hides to the
 * tray and its chats go on, which a closed window does not suggest. Once per install.
 */
function showTrayHint(): void {
  const { cosBrowserTrayHint, showTrayIcon } = getConfig().ui;
  if (cosBrowserTrayHint === true || !shouldShowTrayIcon(process.platform, showTrayIcon)) return;
  void updateConfig(config => {
    const { cosBrowserTrayHint, showTrayIcon } = config.ui;
    if (cosBrowserTrayHint === true || !shouldShowTrayIcon(process.platform, showTrayIcon) || !Notification.isSupported()) return config;
    return { ...config, ui: { ...config.ui, cosBrowserTrayHint: true } };
  }, (next, previous) => {
    if (next.ui.cosBrowserTrayHint !== true || previous.ui.cosBrowserTrayHint === true) return;
    new Notification({
      title: mainText('The Chat Marks browser is still running'),
      body: mainText(process.platform === 'darwin'
        ? 'Your chats keep going. Choose Show browser in the menu bar icon’s menu to bring it back.'
        : 'Your chats keep going. Choose Show browser in the tray icon’s menu to bring it back.')
    }).show();
  }).catch(error => logWarn(`cos browser: tray notice: ${error instanceof Error ? error.message : String(error)}`));
}

/** The dot on the toolbar's companion button: does its extension reach the app right now. */
function paintCompanion(): void {
  void bridgeStatus().then(status => cosBrowser.setAppConnected(status.present === true)).catch(() => undefined);
  for (const [slot, browser] of extraBrowsers) {
    if (browser.running()) browser.setAppConnected(observedEmbeddedSlotConnection(slot).state === 'connected');
  }
}

/** The pulse on a tab whose chat is answering. */
function paintGenerating(): void {
  const live = liveConversations().filter(chat => chat.generating);
  // Slot 1 keeps its historical projection until canonical store integration.
  if (!slotRoutingReady()) {
    cosBrowser.setGeneratingConversations(new Set(live.map(chat => chat.conversationId)));
    return;
  }
  void Promise.all(live.map(async row => ({
    row, slot: await owningSlot(row.sessionId)
  }))).then(rows => {
    for (const browser of activeBrowsers()) {
      if (!browser.running()) continue;
      browser.setGeneratingConversations(new Set(rows.filter(({ slot }) => slot === browser.slot)
        .map(({ row }) => row.conversationId)));
    }
  }).catch(() => undefined);
}

// Hooks for the running browser only; while it is stopped they do no work.
onBridgeChange(() => { if (activeBrowsers().some(browser => browser.running())) paintCompanion(); });
onSessionChange(() => { if (activeBrowsers().some(browser => browser.running())) paintGenerating(); });
ipcMain.on('cos-browser:toolbar', (event, action: unknown, tabId: unknown) => {
  if (markspanelAccessBlocked()) return;
  if (typeof action === 'string') for (const browser of activeBrowsers())
    if (browser.running()) browser.toolbarAction(event.sender, action, tabId);
});
ipcMain.on('cos-browser:sign-in', (event, action: unknown, value: unknown) => {
  if (markspanelAccessBlocked()) return;
  if (action === 'choose' || action === 'reopen' || action === 'back' || action === 'cancel')
    for (const browser of activeBrowsers())
      if (browser.running()) browser.signInAction(event.sender, action, value);
});

/** Starts the CoS browser when it is the selected browser and stops it when it no longer is. */
export function syncCosBrowser(): void {
  if (markspanelAccessBlocked()) return;
  if (getConfig().ui.chatBrowser === 'cos') {
    // Started with what is already true, not with what changes next: ready the moment it shows.
    void cosBrowser.start().then(() => { paintCompanion(); paintGenerating(); })
      .catch(error => logWarn(`cos browser: could not start: ${error instanceof Error ? error.message : String(error)}`));
  } else if (cosBrowser.running()) cosBrowser.stop();
}
