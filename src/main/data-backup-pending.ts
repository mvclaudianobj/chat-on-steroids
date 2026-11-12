/**
 * Restore is scheduled while the normal runtime is alive and applied only in
 * the next process, before any userData stores or writers are initialized.
 * A failed/ambiguous restore is never retried automatically.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { restoreBackup } from './data-backup-restore.js';
import { isBackupName } from './data-backup.js';

export const PENDING_DATA_RESTORE = '.pending-data-restore.json';
const pendingSchema = z.object({
  version: z.literal(1), userData: z.string().min(1), folder: z.string().min(1),
  name: z.string().refine(isBackupName), sha256: z.string().regex(/^[0-9a-f]{64}$/),
  appVersion: z.string().min(1), requestedAt: z.number().int().nonnegative(),
  status: z.enum(['pending', 'attempted'])
}).strict();
type Pending = z.infer<typeof pendingSchema>;

export async function hashBackupArchive(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function publish(file: string, payload: Pending): Promise<void> {
  const tmp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const handle = await fs.open(tmp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(payload)); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(tmp, file);
  } finally { await fs.rm(tmp, { force: true }); }
}

/** Call only after native CEO/user confirmation and a verified archive preview. */
export async function scheduleDataRestore(userData: string, folder: string, name: string,
  appVersion: string, expectedSha256?: string): Promise<void> {
  if (!isBackupName(name)) throw new Error('Invalid data backup name');
  const pending = path.join(userData, PENDING_DATA_RESTORE);
  if (await fs.lstat(pending).then(() => true, error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  })) throw new Error('Another data restore requires recovery before starting a new one');
  const archive = path.join(folder, name);
  const stat = await fs.lstat(archive);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Backup archive is not a regular file');
  const sha256 = await hashBackupArchive(archive);
  if (expectedSha256 && sha256 !== expectedSha256)
    throw new Error('The confirmed backup changed before it could be scheduled');
  await publish(pending, {
    version: 1, userData: path.resolve(userData), folder: path.resolve(folder), name, sha256,
    appVersion, requestedAt: Date.now(), status: 'pending'
  });
}

/** Must run before initLogFile, initConfigPath, initSessionStore, initBrain and any other writer. */
export async function applyPendingDataRestoreAtStartup(userData: string): Promise<boolean> {
  const file = path.join(userData, PENDING_DATA_RESTORE);
  let raw: string;
  try { raw = await fs.readFile(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const state = pendingSchema.parse(JSON.parse(raw));
  if (state.status !== 'pending' || state.userData !== path.resolve(userData))
    throw new Error('Previous restore was interrupted; original data must be recovered manually');
  const archive = path.join(state.folder, state.name);
  const stat = await fs.lstat(archive);
  if (!stat.isFile() || stat.isSymbolicLink() || await hashBackupArchive(archive) !== state.sha256)
    throw new Error('The confirmed restore archive changed before restart');
  // On any crash from this point on, the attempted marker blocks normal boot
  // instead of replaying a partially completed swap over userData.
  await publish(file, { ...state, status: 'attempted' });
  const result = await restoreBackup({
    userData, folder: state.folder, name: state.name, appVersion: state.appVersion,
    now: new Date(), confirm: async () => true
  });
  if (!result.restored) throw new Error('Confirmed restore unexpectedly declined');
  await fs.rm(file);
  return true;
}
