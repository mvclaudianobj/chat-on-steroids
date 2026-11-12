import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { TIME_PATTERN } from './data-backup-schedule.js';

/**
 * The backup's own preferences, in a small file of their own next to config.json. They belong to
 * this computer (a folder path, a clock time), so they are not part of the settings form, the
 * settings export or the backup itself, and a restore leaves them as they are.
 */
export const SETTINGS_FILE = 'data-backup-settings.json';
export const DEFAULT_RETENTION = 14;
export const MAX_RETENTION = 365;

export const dataBackupSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  time: z.string().regex(TIME_PATTERN).default('02:00'),
  /** Parent folder chosen by the person; empty means the default (Documents). Backups go in a sub-folder of it. */
  directory: z.string().max(4096).default(''),
  retention: z.number().int().min(1).max(MAX_RETENTION).default(DEFAULT_RETENTION)
}).strict();
export type DataBackupSettings = z.infer<typeof dataBackupSettingsSchema>;

export const defaultDataBackupSettings = (): DataBackupSettings => dataBackupSettingsSchema.parse({});

export async function loadDataBackupSettings(userData: string): Promise<DataBackupSettings> {
  try {
    const parsed = dataBackupSettingsSchema.safeParse(JSON.parse(await fs.readFile(path.join(userData, SETTINGS_FILE), 'utf8')));
    return parsed.success ? parsed.data : defaultDataBackupSettings();
  } catch { return defaultDataBackupSettings(); }
}

export async function saveDataBackupSettings(userData: string, next: unknown): Promise<DataBackupSettings> {
  const settings = dataBackupSettingsSchema.parse(next);
  if (settings.directory && !path.isAbsolute(settings.directory)) throw new Error('Choose a folder by its full path.');
  const target = path.join(userData, SETTINGS_FILE);
  const temporary = `${target}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(settings, null, 2), { mode: 0o600 });
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  return settings;
}
