import { registerMarkspanelProtectedIpc } from '../markspanel-ipc-guard.js';
/**
 * Renderer access to the Claude Code Router module (Settings > Modules > Claude Code Router):
 * status, install/update of the version the user confirmed, Start/Stop/Restart and Open router UI.
 * Sender and frame are checked; no key, token, configuration value or web UI address crosses.
 */
import { dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { hostMarksCompatibility, requireMarksFeature } from '../platform.js';
import { z } from 'zod';
import { markspanelAccessBlocked } from '../markspanel-auth.js';
import { requireMarkspanelAccess } from '../markspanel-ipc-guard.js';
import { mainText } from '../main-texts.js';
import { CCR_VERSION, type CcrInstallProgress } from '../../shared/ccr-module.js';
import { bindCcrRouting, ccrInstall, ccrOpenUi, ccrService, ccrStatus, setCcrAutoStart, startCcrOnLaunch } from './service.js';

const request = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status'), refresh: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('install'), mode: z.enum(['install', 'update', 'update-external']), version: z.string().regex(CCR_VERSION) }).strict(),
  z.object({ action: z.literal('service'), op: z.enum(['start', 'stop', 'restart']) }).strict(),
  z.object({ action: z.literal('autoStart'), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('openUi') }).strict()
]);

export function registerCcrIpc(getWindow: () => BrowserWindow | null): void {
  bindCcrRouting();
  if (hostMarksCompatibility().ccr.status !== 'unavailable') void startCcrOnLaunch().catch(() => undefined);
  const progress = (next: CcrInstallProgress): void => {
    const target = getWindow();
    if (target && !target.isDestroyed()) target.webContents.send('marksCcr:progress', next);
  };
  /** The main process owns the consent decision. Renderer IPC fields cannot attest to it. */
  const assertCaller = (event: IpcMainInvokeEvent, window: BrowserWindow): void => {
    requireMarkspanelAccess();
    if (window.isDestroyed() || getWindow() !== window || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame || event.senderFrame?.isDestroyed?.())
      throw new Error('Window not authorized');
  };
  const confirmProfileChange = async (event: IpcMainInvokeEvent, window: BrowserWindow, action: 'start' | 'restart' | 'autoStart'): Promise<void> => {
    const detail = action === 'autoStart'
      ? 'CCR can modify your Codex config.toml at each app startup. Chat Marks saves a private backup first. Enable automatic startup?'
      : 'CCR may rewrite Codex config.toml. Chat Marks saves a private backup before starting. Continue?';
    const { response } = await dialog.showMessageBox(window, {
      type: 'warning', title: mainText('Confirm'), message: mainText('Claude Code Router'),
      detail, buttons: [mainText('Cancel'), mainText('Confirm')],
      defaultId: 0, cancelId: 0, noLink: true
    });
    assertCaller(event, window);
    if (response !== 1)
      throw new Error('ccr_profile_consent_required');
  };
  registerMarkspanelProtectedIpc('marksCcr:request', async (event, payload: unknown) => {
    try {
      if (markspanelAccessBlocked()) throw new Error('MarksPanel is signing out');
      const target = getWindow();
      if (!target) throw new Error('Window not authorized');
      assertCaller(event, target);
      const input = request.parse(payload);
      if (input.action !== 'status' && !(input.action === 'autoStart' && !input.enabled) &&
          !(input.action === 'service' && input.op === 'stop')) requireMarksFeature('ccr');
      switch (input.action) {
        case 'status': {
          const data = await ccrStatus(input.refresh);
          assertCaller(event, target);
          return { ok: true, data };
        }
        case 'install': {
          assertCaller(event, target);
          const data = await ccrInstall(input.mode, input.version, progress);
          assertCaller(event, target);
          return { ok: true, data };
        }
        case 'service':
          if (input.op !== 'stop') await confirmProfileChange(event, target, input.op);
          assertCaller(event, target);
          {
            const data = await ccrService(input.op);
            assertCaller(event, target);
            return { ok: true, data };
          }
        case 'autoStart':
          if (input.enabled) await confirmProfileChange(event, target, 'autoStart');
          assertCaller(event, target);
          await setCcrAutoStart(input.enabled);
          assertCaller(event, target);
          {
            const data = await ccrStatus();
            assertCaller(event, target);
            return { ok: true, data };
          }
        case 'openUi': {
          await ccrOpenUi();
          assertCaller(event, target);
          const data = await ccrStatus();
          assertCaller(event, target);
          return { ok: true, data };
        }
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}
