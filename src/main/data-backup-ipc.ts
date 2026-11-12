/**
 * The window's side of the data backup: Settings > Backup and restore. These channels are
 * registered for the app's own main window only (sender and frame checked) and exist nowhere else:
 * no agent tool, Company broker, control API or MCP route reaches them. Restoring needs the
 * person's yes in a native dialog that this process shows, so a compromised page cannot skip it.
 */
import { app, dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { z } from 'zod';
import { type BackupMeta, verifyListed } from './data-backup.js';
import { RestoreError, previewRestore, type RestorePreview } from './data-backup-restore.js';
import { hashBackupArchive, scheduleDataRestore } from './data-backup-pending.js';
import { DataBackupService } from './data-backup-service.js';
import { dataBackupSettingsSchema, type DataBackupSettings } from './data-backup-settings.js';
import { logInfo, logWarn } from './logger.js';
import { dialogLabel, mainText } from './main-texts.js';
import { registerMarkspanelProtectedIpc, requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { markspanelAccessBlocked } from './markspanel-auth.js';

let service: DataBackupService | null = null;

export function initDataBackup(env: { userData: string; defaultParent: string; appVersion: string }): DataBackupService {
  service = new DataBackupService({ ...env, log: { info: logInfo, warn: logWarn }, allowed: () => !markspanelAccessBlocked() });
  return service;
}
export const startDataBackupScheduler = (): void => service?.startScheduler();
export const stopDataBackupScheduler = (): void => service?.stopScheduler();

export interface DataBackupState {
  settings: DataBackupSettings;
  /** The folder backups are really written to. */
  folder: string;
  defaultParent: string;
  backups: BackupMeta[];
}

const fill = (text: string, args: readonly string[]): string => text.replace(/\{(\d+)\}/g, (match, index: string) => args[Number(index)] ?? match);
const nameOnly = z.object({ name: z.string().min(1).max(200) }).strict();

/** The text of the native confirmation for a restore. Shows dates and versions only, nothing from the backup's files. */
export function restoreDialogText(preview: RestorePreview, when: string): { message: string; detail: string } {
  const parts = [mainText('Your current data will be replaced by this backup. A safety copy of the current data is made first, so you can undo this.')];
  if (preview.versionRelation === 'newer') parts.push(fill(mainText('This backup was made by a newer version ({0}) than yours ({1}). Some data may not be understood.'), [preview.appVersion, preview.currentVersion]));
  if (preview.versionRelation === 'older') parts.push(fill(mainText('This backup was made by an older version ({0}); yours is {1}.'), [preview.appVersion, preview.currentVersion]));
  if (preview.hasVault) parts.push(mainText('The vault and saved keys come from this same backup. They open only with the same key or master password as when it was made.'));
  parts.push(mainText('Chat Marks restarts when the restore ends.'));
  return { message: fill(mainText('Restore the backup from {0}?'), [when]), detail: parts.join('\n\n') };
}

export function registerDataBackupIpc(getWindow: () => BrowserWindow | null): void {
  const requireCurrentWindow = (event: IpcMainInvokeEvent, expected?: BrowserWindow): BrowserWindow => {
    requireMarkspanelAccess();
    const window = getWindow();
    if (!window || window.isDestroyed() || (expected && window !== expected) ||
        event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('Window not authorized');
    return window;
  };
  const guarded = (channel: string, work: (payload: unknown, window: BrowserWindow, event: IpcMainInvokeEvent) => Promise<unknown>) => {
    registerMarkspanelProtectedIpc(channel, async (event, payload: unknown) => {
      try {
        const window = requireCurrentWindow(event);
        if (!service) throw new Error('Backups are not ready yet.');
        return { ok: true as const, data: await work(payload, window, event) };
      } catch (error) {
        // Messages are sentences the page translates; never anything read from a file.
        return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
      }
    });
  };
  const state = async (): Promise<DataBackupState> => {
    const current = service!;
    const settings = await current.getSettings();
    return { settings, folder: current.folder(), defaultParent: app.getPath('documents'), backups: await current.list() };
  };

  guarded('dataBackup:state', async payload => { if (payload !== undefined) throw new Error('Invalid input'); return state(); });
  guarded('dataBackup:save', async payload => { await service!.saveSettings(dataBackupSettingsSchema.parse(payload)); return state(); });
  guarded('dataBackup:chooseFolder', async (payload, window) => {
    if (payload !== undefined) throw new Error('Invalid input');
    const settings = await service!.getSettings();
    const chosen = await dialog.showOpenDialog(window, { ...dialogLabel('Choose the folder for backups'), properties: ['openDirectory', 'createDirectory'],
      defaultPath: settings.directory || app.getPath('documents') });
    if (!chosen.canceled && chosen.filePaths[0]) await service!.saveSettings({ ...settings, directory: chosen.filePaths[0] });
    return state();
  });
  guarded('dataBackup:now', async payload => { if (payload !== undefined) throw new Error('Invalid input'); await service!.backupNow('manual'); return state(); });
  guarded('dataBackup:verify', async payload => {
    const { name } = nameOnly.parse(payload);
    const result = await service!.exclusive(() => verifyListed(service!.folder(), name));
    return { ok: result.ok, state: await state() };
  });
  guarded('dataBackup:restore', async (payload, window, event) => {
    const { name } = nameOnly.parse(payload);
    const current = service!;
    const scheduled = await current.exclusive(async () => {
      try {
        const { preview, manifest } = await previewRestore(current.folder(), name, current.appVersion);
        const expectedSha256 = await hashBackupArchive(path.join(current.folder(), name));
        const when = new Intl.DateTimeFormat(app.getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(preview.createdAt));
        const text = restoreDialogText(preview, when);
        const choice = await dialog.showMessageBox(window, { type: 'warning', title: mainText('Restore this backup?'),
          message: text.message, detail: text.detail,
          buttons: [mainText('Cancel'), mainText('Restore')], defaultId: 0, cancelId: 0, noLink: true });
        // A dialog is not a durable authorization: sign-out, frame navigation or
        // window replacement during this await must invalidate the pending consent.
        requireCurrentWindow(event, window);
        if (choice.response !== 1) return false;
        // The archive is validated AGAIN after the dialog, before recording consent.
        const checked = await previewRestore(current.folder(), name, current.appVersion);
        if (JSON.stringify(checked.manifest) !== JSON.stringify(manifest))
          throw new RestoreError('verify-failed', 'Backup changed after confirmation.');
        // The second archive read is asynchronous. Recheck immediately before the
        // first durable mutation; the protected IPC wrapper only checks after effects.
        requireCurrentWindow(event, window);
        await scheduleDataRestore(current.userData, current.folder(), name, current.appVersion, expectedSha256);
        return true;
      } catch (error) {
        if (error instanceof RestoreError) logWarn(`data backup: restore refused (${error.code}${error.problems.length ? `: ${error.problems.join(', ')}` : ''})`);
        throw error;
      }
    });
    if (!scheduled) return { restored: false };
    logInfo(`data backup: confirmed restore ${path.basename(name)}; applying on the next process before userData is opened`);
    // Restart only after the regular shutdown drains accepted work and flushes
    // its writers. The NEXT process applies the restore before any store loads.
    app.relaunch();
    setImmediate(() => app.quit());
    return { restored: false };
  });
}
