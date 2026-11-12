import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createBackup, verifyBackup } from '../src/main/data-backup.js';
import { applyPendingDataRestoreAtStartup, PENDING_DATA_RESTORE, scheduleDataRestore } from '../src/main/data-backup-pending.js';

let root: string;
let userData: string;
let folder: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-pending-'));
  userData = path.join(root, 'profile');
  folder = path.join(root, 'backups');
  await fs.mkdir(userData);
});
afterEach(async () => fs.rm(root, { recursive: true, force: true }));

function commitWalWithoutCheckpoint(file: string): void {
  // The writer is a different OS process and exits without closing SQLite:
  // this leaves a real committed WAL on disk, as after an unclean shutdown.
  const code = [
    "const { DatabaseSync } = require('node:sqlite');",
    "const db = new DatabaseSync(process.argv[1]);",
    "db.exec(\"PRAGMA wal_autocheckpoint=0; INSERT INTO records VALUES ('B');\");",
    "process.exit(0);"
  ].join('\n');
  const result = spawnSync(process.execPath, ['--no-warnings', '-e', code, file],
    { encoding: 'utf8', timeout: 10000 });
  if (result.error || result.status !== 0) throw new Error(`SQLite child failed: ${result.error?.message ?? result.stderr}`);
}

async function seedDatabase(rel: string): Promise<string> {
  const file = path.join(userData, ...rel.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try { db.exec("PRAGMA journal_mode=WAL; CREATE TABLE records(value TEXT); INSERT INTO records VALUES ('A');"); }
  finally { db.close(); }
  return file;
}

describe('offline restoration and writer cutover', () => {
  it('cold-start restores only A despite later committed WAL B, for Brain and another SQLite DB', async () => {
    const brain = await seedDatabase('brain/brain.sqlite');
    const other = await seedDatabase('state/ledger.db');
    const archive = await createBackup({ userData, folder, appVersion: '2.1.51',
      now: new Date(2026, 10, 10, 3), kind: 'manual' });
    const checked = await verifyBackup(path.join(folder, archive.name));
    expect(checked.ok).toBe(true);
    expect(checked.manifest?.files.map(item => item.path)).toEqual(['brain/brain.sqlite', 'state/ledger.db']);
    commitWalWithoutCheckpoint(brain);
    commitWalWithoutCheckpoint(other);
    expect(await fs.stat(brain + '-wal').then(stat => stat.size)).toBeGreaterThan(0);
    expect(await fs.stat(other + '-wal').then(stat => stat.size)).toBeGreaterThan(0);
    await scheduleDataRestore(userData, folder, archive.name, '2.1.51');
    expect(await applyPendingDataRestoreAtStartup(userData)).toBe(true);
    for (const file of [brain, other]) {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        expect(await fs.lstat(file + suffix).then(() => true, () => false)).toBe(false);
      }
      // A cold reader must never replay B from the old WAL after restore.
      const connection = new DatabaseSync(file, { readOnly: true });
      try { expect(connection.prepare('SELECT value FROM records ORDER BY rowid').all()).toEqual([{ value: 'A' }]); }
      finally { connection.close(); }
    }
    expect(await applyPendingDataRestoreAtStartup(userData)).toBe(false);
  });

  it('applies only after a new process checks the request, retaining the backup of the previous epoch', async () => {
    const file = path.join(userData, 'config.json');
    await fs.writeFile(file, '{"epoch":"A"}');
    const archive = await createBackup({ userData, folder, appVersion: '2.1.51', now: new Date(), kind: 'manual' });
    await fs.writeFile(file, '{"epoch":"B"}');
    await scheduleDataRestore(userData, folder, archive.name, '2.1.51');
    // The live process still writes the old epoch while its ordinary shutdown drains.
    await fs.writeFile(file, '{"epoch":"C"}');
    expect(await fs.readFile(file, 'utf8')).toBe('{"epoch":"C"}');
    expect(await applyPendingDataRestoreAtStartup(userData)).toBe(true);
    expect(await fs.readFile(file, 'utf8')).toBe('{"epoch":"A"}');
    expect(await fs.stat(path.join(userData, PENDING_DATA_RESTORE)).then(() => true, () => false)).toBe(false);
    expect(await applyPendingDataRestoreAtStartup(userData)).toBe(false);
    const backups = await fs.readdir(folder);
    expect(backups.some(item => item.includes('prerestore'))).toBe(true);
  });

  it('fails closed if the archive changes after scheduling and before restart', async () => {
    const file = path.join(userData, 'config.json');
    await fs.writeFile(file, '{"current":true}');
    const archive = await createBackup({ userData, folder, appVersion: '1', now: new Date(), kind: 'manual' });
    await scheduleDataRestore(userData, folder, archive.name, '1');
    await fs.appendFile(path.join(folder, archive.name), 'change');
    await expect(applyPendingDataRestoreAtStartup(userData)).rejects.toThrow(/changed/);
    expect(await fs.readFile(file, 'utf8')).toBe('{"current":true}');
  });

  it('rejects an interrupted restore on every following boot instead of replaying it', async () => {
    const file = path.join(userData, 'config.json');
    await fs.writeFile(file, '{"current":true}');
    const archive = await createBackup({ userData, folder, appVersion: '1', now: new Date(), kind: 'manual' });
    await scheduleDataRestore(userData, folder, archive.name, '1');
    const pending = path.join(userData, PENDING_DATA_RESTORE);
    const saved = JSON.parse(await fs.readFile(pending, 'utf8'));
    await fs.writeFile(pending, JSON.stringify({ ...saved, status: 'attempted' }));
    await expect(applyPendingDataRestoreAtStartup(userData)).rejects.toThrow(/interrupted/);
    await expect(applyPendingDataRestoreAtStartup(userData)).rejects.toThrow(/interrupted/);
    expect(await fs.readFile(file, 'utf8')).toBe('{"current":true}');
  });
});
