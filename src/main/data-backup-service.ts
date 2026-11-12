/**
 * Runs backups for the main process: resolves the folder from the person's settings, takes one
 * backup at a time, applies retention and drives the daily scheduler. Messages logged here name
 * counts and file names only, never the contents of any file.
 */
import { applyRetention, backupFolder, createBackup, listBackups, type BackupKind, type BackupMeta } from './data-backup.js';
import { BackupScheduler } from './data-backup-schedule.js';
import { loadDataBackupSettings, saveDataBackupSettings, type DataBackupSettings } from './data-backup-settings.js';

export interface BackupServiceEnv {
  userData: string;
  /** Where the default backup folder is made (the person's Documents folder). */
  defaultParent: string;
  appVersion: string;
  log: { info(message: string): void; warn(message: string): void };
  /** False while the app's access gate is closed (signed out, suspended): no automatic backup runs then. */
  allowed?: () => boolean;
  now?: () => Date;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class BackupBusyError extends Error {
  constructor() { super('Another backup or restore is in progress. Try again in a moment.'); this.name = 'BackupBusyError'; }
}

export class DataBackupService {
  private settings: DataBackupSettings | null = null;
  private busy = false;
  private readonly scheduler: BackupScheduler;

  constructor(private readonly env: BackupServiceEnv) {
    const now = env.now ?? (() => new Date());
    this.scheduler = new BackupScheduler({
      now,
      setTimer: env.setTimer ?? ((callback, ms) => { const handle = setTimeout(callback, ms); handle.unref?.(); return handle; }),
      clearTimer: env.clearTimer ?? (handle => clearTimeout(handle as NodeJS.Timeout)),
      settings: () => this.settings ?? { enabled: false, time: '02:00' },
      lastBackupAt: async () => {
        const latest = (await listBackups(this.folder())).find(item => item.kind !== 'prerestore');
        return latest ? new Date(latest.createdAt) : null;
      },
      run: async () => {
        if (env.allowed && !env.allowed()) throw new Error('Protected actions are blocked right now.');
        await this.backupNow('auto');
      },
      onError: error => env.log.warn(`data backup: scheduled backup failed: ${error instanceof Error ? error.message : String(error)}`)
    });
  }

  async getSettings(): Promise<DataBackupSettings> {
    this.settings ??= await loadDataBackupSettings(this.env.userData);
    return this.settings;
  }

  async saveSettings(next: unknown): Promise<DataBackupSettings> {
    this.settings = await saveDataBackupSettings(this.env.userData, next);
    this.scheduler.reconfigure();
    return this.settings;
  }

  /** The folder backups are written to for the current settings. */
  folder(): string {
    return backupFolder(this.settings?.directory, this.env.defaultParent);
  }

  async list(): Promise<BackupMeta[]> {
    await this.getSettings();
    return listBackups(this.folder());
  }

  /** Runs `work` unless another backup or restore is running; shared with the restore. */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy) throw new BackupBusyError();
    this.busy = true;
    try { return await work(); } finally { this.busy = false; }
  }

  get userData(): string { return this.env.userData; }
  get appVersion(): string { return this.env.appVersion; }
  get logger(): BackupServiceEnv['log'] { return this.env.log; }
  get clock(): () => Date { return this.env.now ?? (() => new Date()); }

  /** One backup now, then retention for automatic and manual ones. Safety copies made before a restore are pruned separately. */
  async backupNow(kind: Exclude<BackupKind, 'prerestore'>): Promise<BackupMeta> {
    const settings = await this.getSettings();
    return this.exclusive(async () => {
      const folder = this.folder();
      const meta = await createBackup({ userData: this.env.userData, folder, appVersion: this.env.appVersion, now: this.clock(), kind });
      this.env.log.info(`data backup: ${kind} backup ${meta.name} written (${meta.fileCount} files, ${meta.size} bytes)`);
      try {
        const removed = await applyRetention(folder, settings.retention, ['auto', 'manual']);
        if (removed.length) this.env.log.info(`data backup: retention removed ${removed.length} older backup${removed.length === 1 ? '' : 's'}`);
      } catch (error) {
        this.env.log.warn(`data backup: retention failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return meta;
    });
  }

  startScheduler(): void {
    void this.getSettings().then(() => this.scheduler.start()).catch(() => undefined);
  }

  stopScheduler(): void { this.scheduler.stop(); }
}
