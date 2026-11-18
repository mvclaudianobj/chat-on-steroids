/**
 * The built-in browser's one way in. It is opt-in: its module, and every hook that module installs,
 * load only once the built-in browser is the selected ChatGPT browser, so the default extension
 * path never loads it. A module cannot be unloaded; after switching away the browser is stopped
 * and its hooks do nothing.
 */
import { getConfig } from '../config.js';
import { logWarn } from '../logger.js';
import type { Event as ElectronEvent, WebContents } from 'electron';
import type { CosBrowser } from './host.js';

type CosBrowserModule = typeof import('./index.js');

let loaded: CosBrowserModule | null = null;
let loading: Promise<CosBrowserModule> | null = null;
const listeners = new Set<(browser: CosBrowser) => void>();
const additionalListeners = new Map<2 | 3, Set<() => void>>();
const additionalUnsubscribe = new Map<2 | 3, () => void>();

/** The built-in browser if it was ever selected in this process, else null without loading it. */
export function loadedCosBrowser(): CosBrowser | null {
  return loaded?.cosBrowser ?? null;
}

/** App-wide navigation lockdown exception, consulted only after the primary host check. */
export function guardAdditionalSlotNavigation(
  event: ElectronEvent, contents: WebContents, url: string, redirect: boolean
): void {
  if ((event as ElectronEvent & { isMainFrame?: boolean }).isMainFrame === false) {
    event.preventDefault();
    return;
  }
  if (loaded?.allowsAdditionalSlotNavigation(contents, url, redirect) === true) return;
  event.preventDefault();
}

/** Install the shell lockdown for every navigation entry point, including subframes. */
export function guardAdditionalSlotNavigations(contents: WebContents): void {
  contents.on('will-navigate', (event, url) => guardAdditionalSlotNavigation(event, contents, url, false));
  contents.on('will-redirect', (event, url) => guardAdditionalSlotNavigation(event, contents, url, true));
  contents.on('will-frame-navigate', event =>
    guardAdditionalSlotNavigation(event, contents, event.url, false));
}

/** Runs once the module loads, or at once if it already has. */
export function onCosBrowserLoaded(listener: (browser: CosBrowser) => void): () => void {
  listeners.add(listener);
  if (loaded) listener(loaded.cosBrowser);
  return () => listeners.delete(listener);
}

function load(): Promise<CosBrowserModule> {
  loading ??= import('./index.js').then(module => {
    loaded = module;
    for (const listener of listeners) listener(module.cosBrowser);
    return module;
  }).catch(error => {
    loading = null;
    throw error;
  });
  return loading;
}

/** For callers acting on the selected built-in browser: loads it when it is not loaded yet. */
export async function loadCosBrowser(): Promise<CosBrowser> {
  return (await load()).cosBrowser;
}

/** Do not use from startup, worker routing or automation: the one caller is the
 * main window's trusted real-click IPC after native CEO consent. */
export async function openConfirmedSlotBrowser(slot: 2 | 3, stillAllowed: () => boolean | Promise<boolean> = () => true,
  initialUrl?: string): Promise<void> {
  const module = await load();
  if (!stillAllowed()) throw new Error('Application is shutting down');
  await module.openConfirmedSlotBrowser(slot, stillAllowed, initialUrl);
  const browser = module.loadedAdditionalCosBrowser(slot);
  if (browser && !additionalUnsubscribe.has(slot))
    additionalUnsubscribe.set(slot, browser.onChange(() => {
      for (const listener of additionalListeners.get(slot) ?? []) listener();
    }));
  for (const listener of additionalListeners.get(slot) ?? []) listener();
}

/** Opens an existing conversation in its exact, already consented slot host. */
export async function openAdditionalSlotUrl(slot: 2 | 3, url: string, reveal: boolean,
  stillAllowed: () => boolean | Promise<boolean> = () => true): Promise<void> {
  const module = await load();
  if (!(await stillAllowed())) throw new Error('Application is shutting down');
  await module.openAdditionalSlotUrl(slot, url, reveal, stillAllowed);
}

/** Read-only lifecycle query; unlike `loadCosBrowser`, this never loads or starts a host. */
export function additionalSlotBrowserRunning(slot: 2 | 3): boolean {
  return loaded?.loadedAdditionalCosBrowser(slot)?.running() === true;
}

export function additionalSlotBrowserVisible(slot: 2 | 3): boolean {
  return loaded?.loadedAdditionalCosBrowser(slot)?.visible() === true;
}

/** Subscribe to lifecycle/visibility changes without loading or starting a browser. */
export function onAdditionalSlotBrowserChange(slot: 2 | 3, listener: () => void): () => void {
  const set = additionalListeners.get(slot) ?? new Set<() => void>();
  set.add(listener); additionalListeners.set(slot, set);
  return () => { set.delete(listener); if (!set.size) additionalListeners.delete(slot); };
}

/**
 * Starts the built-in browser when it is selected and stops it when it is not. Choosing it loads
 * and starts it right away, so it is ready to use; the other browsers never load it just to stop it.
 */
export async function syncCosBrowser(): Promise<void> {
  if (getConfig().ui.chatBrowser !== 'cos') {
    loaded?.syncCosBrowser();
    return;
  }
  try { (await load()).syncCosBrowser(); }
  catch (error) { logWarn(`cos browser: could not load: ${error instanceof Error ? error.message : String(error)}`); }
}
