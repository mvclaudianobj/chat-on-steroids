/**
 * Only a click in the app's native dialog can authorize destructive Control API actions.
 * A loopback bearer token, MCP call or request body never supplies this consent.
 */
import { dialog, type BrowserWindow } from 'electron';
import { mainText } from './main-texts.js';
import { markspanelAccessBlocked } from './markspanel-auth.js';
import { RequestError } from './control-request-error.js';
import type { MainText } from '../shared/main-texts.js';

let currentWindow: (() => BrowserWindow | null) | null = null;

export function bindControlNativeConsent(getWindow: () => BrowserWindow | null): void {
  currentWindow = getWindow;
}

/** A successful browser API response cannot stand in for a CEO click. */
export async function confirmControlMutation(message: MainText, detail?: string): Promise<void> {
  const window = currentWindow?.();
  if (!window || window.isDestroyed() || markspanelAccessBlocked())
    throw new RequestError(409, 'native_confirmation_required');
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning', title: mainText('Confirm'), message: mainText(message),
    ...(detail ? { detail: detail.slice(0, 6000) } : {}),
    buttons: [mainText('Cancel'), mainText('Confirm')], defaultId: 0, cancelId: 0, noLink: true
  });
  if (response !== 1 || markspanelAccessBlocked() || window.isDestroyed() || currentWindow?.() !== window)
    throw new RequestError(409, 'native_confirmation_required');
}
