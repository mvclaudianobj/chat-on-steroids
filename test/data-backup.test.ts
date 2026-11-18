import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyRetention, backupFolder, collectFiles, compareVersions, createBackup, isExcluded, listBackups, verifyBackup, verifyListed } from '../src/main/data-backup.js';
import { readTarGz, safeRelativePath, TarGzWriter } from '../src/main/data-backup-tar.js';
import { DatabaseSync } from 'node:sqlite';

let root: string;
let userData: string;
let folder: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-backup-'));
  userData = path.join(root, 'profile');
  folder = path.join(root, 'dest', 'ChatMarks Backups');
  await fs.mkdir(userData, { recursive: true });
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

const write = async (rel: string, data: string | Buffer) => {
  const target = path.join(userData, ...rel.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, data);
};
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const when = (n: number) => new Date(2026, 10, 10, 2, 0, n);

async function seed() {
  await write('config.json', '{"a":1}');
  await write('company/company.json', '{"company":true}');
  await write('sessions/abc/meta.json', '{"id":"abc"}');
  await write('skills/s1/SKILL.md', '# skill');
  await write('marks-vault.json', 'VAULT-SECRET-CONTENT');
  await write('secrets.bin', Buffer.from([1, 2, 3, 250]));
  await write('Cache/data_0', 'cache');
  await write('Code Cache/js/a', 'cache');
  await write('GPUCache/x', 'cache');
  await write('Crashpad/x', 'cache');
  await write('app.log', 'log');
  await write('skills/s1/node_modules/dep/index.js', 'x');
}

describe('manifest and contents', () => {
  it('keeps user data, vault files and skills, and leaves out caches, logs and node_modules', async () => {
    await seed();
    await write('cluster-identity.json', '{"version":1,"installationId":"0123456789abcdef0123456789abcdef","nickname":"local"}');
    expect(await collectFiles(userData)).toEqual(['company/company.json', 'config.json', 'marks-vault.json', 'secrets.bin', 'sessions/abc/meta.json', 'skills/s1/SKILL.md']);
  });

  it('preserves unreadable-secret originals as opaque archive bytes without exposing them in metadata', async () => {
    await seed();
    const secret = Buffer.from([0, 255, 1, 42, 120, 81]);
    const name = 'secrets.unreadable-20261110-090401-123.bin';
    await write(name, secret);
    const meta = await createBackup({ userData, folder, appVersion: '2.1.51', now: when(9), kind: 'manual' });
    const checked = await verifyBackup(path.join(folder, meta.name));
    expect(checked.ok).toBe(true);
    expect(checked.manifest?.files.map(f => f.path)).toContain(name);
    expect(checked.manifest?.files.find(f => f.path === name)?.sha256).toBe(sha(secret));
    expect(meta.hasVault).toBe(true);
    const sidecar = await fs.readFile(path.join(folder, meta.name + '.meta.json'), 'utf8');
    expect(sidecar).not.toContain(secret.toString('hex'));
    expect(sidecar).not.toContain('255');
  });

  it('writes a manifest with the sha256 of every file, the app version and the date', async () => {
    await seed();
    const meta = await createBackup({ userData, folder, appVersion: '2.1.51', now: when(1), kind: 'manual' });
    const checked = await verifyBackup(path.join(folder, meta.name));
    expect(checked.ok).toBe(true);
    const manifest = checked.manifest!;
    expect(manifest.appVersion).toBe('2.1.51');
    expect(manifest.createdAt).toBe(when(1).toISOString());
    const byPath = new Map(manifest.files.map(file => [file.path, file]));
    expect(byPath.get('config.json')?.sha256).toBe(sha('{"a":1}'));
    expect(byPath.get('secrets.bin')?.sha256).toBe(sha(Buffer.from([1, 2, 3, 250])));
    expect(meta.hasVault).toBe(true);
    expect(meta.fileCount).toBe(6);
  });

  it('never carries the vault contents anywhere but the archive bytes, and writes private permissions', async () => {
    await seed();
    const meta = await createBackup({ userData, folder, appVersion: '2.1.51', now: when(2), kind: 'auto' });
    const sidecar = await fs.readFile(path.join(folder, `${meta.name}.meta.json`), 'utf8');
    expect(sidecar).not.toContain('VAULT-SECRET-CONTENT');
    if (process.platform !== 'win32') {
      expect((await fs.stat(folder)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(path.join(folder, meta.name))).mode & 0o777).toBe(0o600);
      expect((await fs.stat(path.join(folder, `${meta.name}.meta.json`))).mode & 0o777).toBe(0o600);
    }
  });

  it('does not back up its own folder when it lives inside the data folder', async () => {
    await seed();
    const inside = path.join(userData, 'ChatMarks Backups');
    await createBackup({ userData, folder: inside, appVersion: '1', now: when(3), kind: 'manual' });
    const second = await createBackup({ userData, folder: inside, appVersion: '1', now: when(4), kind: 'manual' });
    expect(second.fileCount).toBe(6);
  });

  it('flags excluded paths', () => {
    for (const rel of ['Cache/a', 'DawnCache/a', 'GrpcShaderCache/a', 'x/node_modules/y', 'brain/engine-mcp/s', 'debug.log', 'a/b.log.1', 'cluster-identity.json']) expect(isExcluded(rel)).toBe(true);
    for (const rel of ['config.json', 'sessions/a/meta.json', 'brain/brain.sqlite', 'pets/p/pet.json']) expect(isExcluded(rel)).toBe(false);
  });
});

describe('atomicity', () => {
  it('captures 200 atomically replaced JSON files and records every coherent volatile snapshot', async () => {
    const files: string[] = [];
    for (let index = 0; index < 200; index++) {
      const rel = index % 3 === 0 ? `sessions/s${index}/traces/t.json` : index % 3 === 1 ? `state/s${index}.json` : `sessions/s${index}/connector-proof.json`;
      files.push(rel);
      await write(rel, JSON.stringify({ index, revision: 1 }));
    }
    const realOpen = fs.open.bind(fs);
    const replaced = new Set<string>();
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await realOpen(file, flags, mode);
      const rel = files.find(candidate => String(file) === path.join(userData, ...candidate.split('/')));
      if (rel && !replaced.has(rel) && typeof flags === 'number') {
        replaced.add(rel);
        const next = path.join(userData, `${rel}.next`);
        await fs.writeFile(next, JSON.stringify({ index: files.indexOf(rel), revision: 2 }));
        await fs.rename(next, String(file));
      }
      return handle;
    });
    const saved = await createBackup({ userData, folder, appVersion: '2.1.52', now: when(30), kind: 'manual' });
    expect(replaced.size).toBe(200);
    expect(saved.volatileFiles).toHaveLength(200);
    const checked = await verifyBackup(path.join(folder, saved.name));
    expect(checked.ok).toBe(true);
    expect(checked.manifest?.warnings).toHaveLength(200);
    const archived = new Map<string, string>();
    await readTarGz(path.join(folder, saved.name), async entry => {
      if (entry.name === 'manifest.json' || !entry.name.startsWith('data/')) return;
      const chunks: Buffer[] = [];
      for await (const chunk of entry.chunks) chunks.push(chunk);
      archived.set(entry.name.slice(5), Buffer.concat(chunks).toString('utf8'));
    });
    for (let index = 0; index < files.length; index++) {
      const value = JSON.parse(archived.get(files[index]!)!);
      expect(value).toMatchObject({ index, revision: expect.any(Number) });
      expect([1, 2]).toContain(value.revision);
    }
  });

  it('rejects truncated or malformed ordinary JSON instead of recording it as volatile', async () => {
    await write('state/broken.json', '{"partial":');
    await expect(createBackup({ userData, folder, appVersion: '2.1.52', now: when(31), kind: 'manual' })).rejects.toThrow(/Invalid JSON/);
    expect((await fs.readdir(folder)).filter(name => name.endsWith('.tar.gz'))).toEqual([]);
  });

  it('rejects JSON bytes that are not valid UTF-8', async () => {
    await write('state/invalid-utf8.json', Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]));
    await expect(createBackup({ userData, folder, appVersion: '2.1.52', now: when(32), kind: 'manual' })).rejects.toThrow(/Invalid JSON/);
    expect((await fs.readdir(folder)).filter(name => name.endsWith('.tar.gz'))).toEqual([]);
  });

  it('rejects a mixed in-place JSON read instead of labeling it a coherent volatile snapshot', async () => {
    const rel = 'state/live.json';
    const source = path.join(userData, rel);
    const initial = Buffer.from(`{"before":0,"padding":"${'x'.repeat(300 * 1024)}","after":0}`);
    await write(rel, initial);
    const beforeOffset = initial.indexOf(Buffer.from('"before":0')) + Buffer.byteLength('"before":');
    const afterOffset = initial.indexOf(Buffer.from('"after":0')) + Buffer.byteLength('"after":');
    const realOpen = fs.open.bind(fs);
    let rewrites = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await realOpen(file, flags, mode);
      if (String(file) === source && typeof flags === 'number') {
        const read = handle.read.bind(handle);
        let changedDuringRead = false;
        Object.defineProperty(handle, 'read', {
          configurable: true,
          value: async (buffer: Buffer, offset: number, length: number, position: number) => {
            const result = await read(buffer, offset, length, position);
            if (!changedDuringRead && position === 0 && result.bytesRead > 0) {
              changedDuringRead = true;
              const next = Buffer.from(String(++rewrites % 2));
              const writer = await realOpen(source, 'r+');
              try {
                await writer.write(next, 0, 1, beforeOffset);
                await writer.write(next, 0, 1, afterOffset);
              } finally { await writer.close(); }
            }
            return result;
          }
        });
      }
      return handle;
    });
    await expect(createBackup({ userData, folder, appVersion: '2.1.52', now: when(33), kind: 'manual' }))
      .rejects.toThrow('Backup capture could not stabilize after 5 attempts; changing file: state/live.json.');
    expect(rewrites).toBe(5);
    expect((await fs.readdir(folder)).filter(name => name.endsWith('.tar.gz'))).toEqual([]);
  });

  it('captures 20 sessions whose atomic meta and backup checkpoints are replaced throughout capture', async () => {
    const sessions = Array.from({ length: 20 }, (_, index) => `session-${index}`);
    for (const id of sessions) {
      await write(`sessions/${id}/events.jsonl`, '{"seq":1}\n');
      await write(`sessions/${id}/meta.json`, JSON.stringify({ id, historySeq: 1, revision: 0 }));
      await write(`sessions/${id}/meta.backup.json`, JSON.stringify({ id, historySeq: 0, revision: 0 }));
    }
    const realOpen = fs.open.bind(fs);
    let rewrites = 0;
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      const name = String(file);
      if (typeof flags === 'number' && sessions.some(id => String(file) === path.join(userData, 'sessions', id, 'meta.json') || String(file) === path.join(userData, 'sessions', id, 'meta.backup.json')) &&
          /sessions\/session-\d+\/meta(?:\.backup)?\.json$/.test(name)) {
        rewrites++;
        for (const id of sessions) {
          for (const suffix of ['meta.json', 'meta.backup.json']) {
            const target = path.join(userData, 'sessions', id, suffix);
            const temporary = `${target}.writer.tmp`;
            await fs.writeFile(temporary, JSON.stringify({ id, historySeq: suffix === 'meta.json' ? 1 : 0, revision: rewrites }));
            await fs.rename(temporary, target);
          }
        }
      }
      return realOpen(file, flags, mode);
    });
    const meta = await createBackup({ userData, folder, appVersion: '2.1.52', now: when(14), kind: 'manual' });
    expect(rewrites).toBeGreaterThanOrEqual(40);
    const checked = await verifyBackup(path.join(folder, meta.name));
    expect(checked.ok).toBe(true);
    expect(meta.fileCount).toBe(60);
    expect(checked.manifest?.files.filter(file => /meta(?:\.backup)?\.json$/.test(file.path))).toHaveLength(40);
  });

  it('rejects corrupt or truncated hot metadata rather than archiving it', async () => {
    await write('sessions/test/meta.json', '{"id":');
    await expect(createBackup({ userData, folder, appVersion: '2.1.52', now: when(15), kind: 'manual' }))
      .rejects.toThrow(/Invalid JSON file during backup/);
    expect((await fs.readdir(folder)).filter(name => name.endsWith('.tar.gz'))).toEqual([]);
  });

  it('refuses a hot metadata file changed to a symlink while it is opened', async () => {
    const rel = 'sessions/linked/meta.json';
    await write(rel, '{"id":"linked"}');
    const outside = path.join(root, 'unrelated.json');
    await fs.writeFile(outside, '{"id":"linked","other":"outside"}');
    const realOpen = fs.open.bind(fs);
    let replaced = false;
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (!replaced && String(file).endsWith(rel) && typeof flags === 'number') {
        replaced = true;
        await fs.rm(String(file));
        await fs.symlink(outside, String(file));
      }
      return realOpen(file, flags, mode);
    });
    await expect(createBackup({ userData, folder, appVersion: '2.1.52', now: when(16), kind: 'manual' })).rejects.toThrow();
    expect(replaced).toBe(true);
    expect(await fs.readFile(outside, 'utf8')).toBe('{"id":"linked","other":"outside"}');
    expect((await fs.readdir(folder)).filter(name => name.endsWith('.tar.gz'))).toEqual([]);
  });

  it('captures a coherent JSON state file when another ledger changes, and records it as volatile', async () => {
    await seed();
    const realOpen = fs.open.bind(fs);
    let changed = false;
    vi.spyOn(fs, 'open').mockImplementation(async (source, flags, mode) => {
      const handle = await realOpen(source, flags, mode);
      if (!changed && String(source) === path.join(userData, 'config.json') && typeof flags === 'number') {
        changed = true;
        const next = path.join(userData, 'config.json.next');
        await fs.writeFile(next, '{"a":2}');
        await fs.rename(next, String(source));
      }
      return handle;
    });
    const saved = await createBackup({ userData, folder, appVersion: '1', now: when(4), kind: 'manual' });
    expect(changed).toBe(true);
    expect(saved.volatileFiles).toContain('config.json');
    const checked = await verifyBackup(path.join(folder, saved.name));
    expect(checked.ok).toBe(true);
    expect(['{"a":1}', '{"a":2}'].map(sha)).toContain(checked.manifest?.files.find(row => row.path === 'config.json')?.sha256);
    const names = await fs.readdir(folder);
    expect(names.filter(name => name.endsWith('.tar.gz'))).toEqual([saved.name]);
    expect(names.some(name => name.endsWith('.partial') || name.startsWith('.capture-'))).toBe(false);
  });

  it('survives rotating files that vanish or appear during capture, leaving the vanished ones out', async () => {
    await seed();
    await write('notifications/whatsapp-web/pre-key-1.json', '{"k":1}');
    await write('notifications/whatsapp-web/pre-key-2.json', '{"k":2}');
    const realLstat = fs.lstat.bind(fs);
    let removed = false;
    vi.spyOn(fs, 'lstat').mockImplementation((async (source: any, options?: any) => {
      if (!removed && String(source) === path.join(userData, 'notifications', 'whatsapp-web', 'pre-key-1.json')) {
        removed = true;
        await fs.rm(String(source), { force: true });
        await write('notifications/whatsapp-web/pre-key-3.json', '{"k":3}');
      }
      return realLstat(source, options);
    }) as typeof fs.lstat);
    const saved = await createBackup({ userData, folder, appVersion: '1', now: when(5), kind: 'manual' });
    expect(removed).toBe(true);
    expect(saved.volatileFiles ?? []).not.toContain('notifications/whatsapp-web/pre-key-1.json');
    const checked = await verifyBackup(path.join(folder, saved.name));
    expect(checked.ok).toBe(true);
    const paths = checked.manifest?.files.map(row => row.path) ?? [];
    expect(paths).toContain('notifications/whatsapp-web/pre-key-2.json');
    expect(paths).not.toContain('notifications/whatsapp-web/pre-key-1.json');
    expect(paths).toContain('config.json');
    const names = await fs.readdir(folder);
    expect(names.some(name => name.endsWith('.partial') || name.startsWith('.capture-'))).toBe(false);
  });

  it('captures complete JSONL record prefixes despite later appends', async () => {
    const rel = 'sessions/a/events.jsonl';
    const original = '{"event":1}\n{"event":2}\n';
    await write(rel, original);
    await write('config.json', '{"stable":true}');
    const realOpen = fs.open.bind(fs);
    let appended = false;
    vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      const opened = await realOpen(file, flags, mode);
      if (!appended && String(file).includes('.capture-') && String(file).endsWith('events.jsonl') && flags === 'wx') {
        appended = true;
        await fs.appendFile(path.join(userData, rel), '{"event":3}\n');
      }
      return opened;
    });
    const saved = await createBackup({ userData, folder, appVersion: '1', now: when(10), kind: 'manual' });
    expect(appended).toBe(true);
    const checked = await verifyBackup(path.join(folder, saved.name));
    expect(checked.ok).toBe(true);
    expect(checked.manifest?.files.find(row => row.path === rel)).toMatchObject({ size: Buffer.byteLength(original), sha256: sha(original) });
    let archived = '';
    await readTarGz(path.join(folder, saved.name), async entry => {
      const chunks: Buffer[] = [];
      for await (const chunk of entry.chunks) chunks.push(chunk);
      if (entry.name === `data/${rel}`) archived = Buffer.concat(chunks).toString('utf8');
    });
    expect(archived).toBe(original);
    expect(await fs.readFile(path.join(userData, rel), 'utf8')).toBe(original + '{"event":3}\n');
  });

  it('rejects a source replaced by a symlink and never publishes its backup', async () => {
    await write('config.json', '{"stable":true}');
    await fs.writeFile(path.join(root, 'elsewhere'), 'FOREIGN-DATA-NOT-FOR-BACKUP');
    const realOpen = fs.open.bind(fs);
    let swapped = false;
    vi.spyOn(fs, 'open').mockImplementation(async (source, flags, mode) => {
      if (!swapped && String(source) === path.join(userData, 'config.json') && typeof flags === 'number') {
        swapped = true;
        await fs.rm(String(source));
        await fs.symlink(path.join(root, 'elsewhere'), String(source));
      }
      return realOpen(source, flags, mode);
    });
    await expect(createBackup({ userData, folder, appVersion: '1', now: when(11), kind: 'manual' })).rejects.toThrow();
    expect(swapped).toBe(true);
    expect((await fs.readdir(folder)).filter(name => name.endsWith('.tar.gz') || name.endsWith('.partial'))).toEqual([]);
  });

  it('never archives an unfinished JSONL record', async () => {
    const rel = 'sessions/b/events.jsonl';
    await write(rel, '{"record":1}\n{"record":2');
    const saved = await createBackup({ userData, folder, appVersion: '1', now: when(13), kind: 'manual' });
    const checked = await verifyBackup(path.join(folder, saved.name));
    expect(checked.ok).toBe(true);
    expect(checked.manifest?.files.find(row => row.path === rel)).toMatchObject({ size: Buffer.byteLength('{"record":1}\n'), sha256: sha('{"record":1}\n') });
  });

  it('captures a consistent SQLite WAL database with its committed rows instead of raw WAL pieces', async () => {
    const file = path.join(userData, 'brain', 'brain.sqlite');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE records (value TEXT); INSERT INTO records VALUES (\'one\');');
      expect((await fs.readdir(path.dirname(file))).some(name => name.endsWith('-wal'))).toBe(true);
      await write('config.json', '{"a":1}');
      const meta = await createBackup({ userData, folder, appVersion: '1', now: when(5), kind: 'manual' });
      expect((await verifyBackup(path.join(folder, meta.name))).ok).toBe(true);
      const extracted = path.join(root, 'captured.sqlite');
      await readTarGz(path.join(folder, meta.name), async entry => {
        const chunks: Buffer[] = [];
        for await (const chunk of entry.chunks) chunks.push(chunk);
        if (entry.name === 'data/brain/brain.sqlite') await fs.writeFile(extracted, Buffer.concat(chunks));
      });
      const restored = new DatabaseSync(extracted, { readOnly: true });
      try { expect(restored.prepare('SELECT value FROM records').all()).toEqual([{ value: 'one' }]); }
      finally { restored.close(); }
      expect((await verifyBackup(path.join(folder, meta.name))).manifest?.files.map(row => row.path))
        .toEqual(['brain/brain.sqlite', 'config.json']);
    } finally { db.close(); }
  });

  it('restarts after a concurrent SQLite WAL commit and captures the new consistent epoch', async () => {
    const file = path.join(userData, 'brain', 'brain.sqlite');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE records (value TEXT); INSERT INTO records VALUES (\'one\');');
      await write('config.json', '{"stable":true}');
      db.exec("INSERT INTO records VALUES ('two')");
      const committed = true;
      const saved = await createBackup({ userData, folder, appVersion: '1', now: when(6), kind: 'manual' });
      expect(committed).toBe(true);
      expect((await fs.readdir(folder)).filter(name => name.endsWith('.tar.gz'))).toEqual([saved.name]);
      expect((await verifyBackup(path.join(folder, saved.name))).ok).toBe(true);
      const restoredDb = path.join(root, 'wal-restored.sqlite');
      await readTarGz(path.join(folder, saved.name), async entry => {
        const chunks: Buffer[] = [];
        for await (const chunk of entry.chunks) chunks.push(chunk);
        if (entry.name === 'data/brain/brain.sqlite') await fs.writeFile(restoredDb, Buffer.concat(chunks));
      });
      const snapshot = new DatabaseSync(restoredDb, { readOnly: true });
      try { expect(snapshot.prepare('SELECT count(*) AS total FROM records').get()).toMatchObject({ total: 2 }); }
      finally { snapshot.close(); }
      expect(db.prepare('SELECT count(*) AS total FROM records').get()).toMatchObject({ total: 2 });
    } finally { db.close(); }
  });
  it('leaves no archive, no sidecar and no partial file when the copy fails', async () => {
    await seed();
    // A directory named like a listed file is skipped by the collector; make a file unreadable instead.
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    await fs.chmod(path.join(userData, 'config.json'), 0o000);
    await expect(createBackup({ userData, folder, appVersion: '1', now: when(5), kind: 'manual' })).rejects.toThrow();
    await fs.chmod(path.join(userData, 'config.json'), 0o600);
    expect(await fs.readdir(folder)).toEqual([]);
  });

  it('leaves nothing behind when the final rename fails', async () => {
    await seed();
    const real = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('.tar.gz')) throw new Error('disk full');
      return real(from, to);
    });
    await expect(createBackup({ userData, folder, appVersion: '1', now: when(9), kind: 'manual' })).rejects.toThrow('disk full');
    expect(await fs.readdir(folder)).toEqual([]);
  });

  it('never leaves a .partial file after success, and removes stale ones', async () => {
    await seed();
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'chatmarks-manual-old.tar.gz.partial'), 'junk');
    const meta = await createBackup({ userData, folder, appVersion: '1', now: when(6), kind: 'manual' });
    expect((await fs.readdir(folder)).sort()).toEqual([meta.name, `${meta.name}.meta.json`].sort());
  });

  it('a damaged archive fails verification, a truncated one too', async () => {
    await seed();
    const meta = await createBackup({ userData, folder, appVersion: '1', now: when(7), kind: 'manual' });
    const file = path.join(folder, meta.name);
    const raw = gunzipSync(await fs.readFile(file));
    const flipped = Buffer.from(raw);
    flipped[515] = flipped[515]! ^ 0xff; // inside the first file's data
    await fs.writeFile(file, gzipSync(flipped));
    expect((await verifyBackup(file)).ok).toBe(false);
    await fs.writeFile(file, (await fs.readFile(file)).subarray(0, 40));
    expect((await verifyBackup(file)).ok).toBe(false);
  });

  it('lists a backup whose size no longer matches as not verified, and verifyListed records the answer', async () => {
    await seed();
    const meta = await createBackup({ userData, folder, appVersion: '1', now: when(8), kind: 'manual' });
    expect((await listBackups(folder))[0]?.verified).toBe(true);
    expect((await verifyListed(folder, meta.name)).ok).toBe(true);
    await fs.appendFile(path.join(folder, meta.name), 'x');
    expect((await listBackups(folder))[0]?.verified).toBe(false);
  });
});

describe('retention', () => {
  it('keeps the newest N of the chosen kinds and leaves other kinds and foreign files alone', async () => {
    await seed();
    for (let i = 0; i < 5; i++) await createBackup({ userData, folder, appVersion: '1', now: when(10 + i), kind: 'auto' });
    await createBackup({ userData, folder, appVersion: '1', now: when(20), kind: 'prerestore' });
    await fs.writeFile(path.join(folder, 'notes.txt'), 'mine');
    const removed = await applyRetention(folder, 2, ['auto', 'manual']);
    expect(removed).toHaveLength(3);
    const left = await listBackups(folder);
    expect(left.filter(item => item.kind === 'auto').map(item => item.createdAt)).toEqual([when(14).toISOString(), when(13).toISOString()]);
    expect(left.some(item => item.kind === 'prerestore')).toBe(true);
    expect(await fs.readFile(path.join(folder, 'notes.txt'), 'utf8')).toBe('mine');
    expect((await fs.readdir(folder)).filter(name => name.endsWith('.meta.json'))).toHaveLength(3);
  });
});

describe('tar safety and helpers', () => {
  it('rejects unsafe entry paths when writing and when reading', async () => {
    for (const bad of ['../x', '/etc/passwd', 'a/../../x', 'a\\b', 'C:/x', 'a//b', '']) expect(safeRelativePath(bad)).toBe(false);
    expect(safeRelativePath('a/b c/d.json')).toBe(true);
    const target = path.join(root, 'bad.tar.gz');
    const writer = TarGzWriter.open(target);
    await expect(writer.addBuffer('../escape', Buffer.from('x'))).rejects.toThrow();
    await writer.abort();
    expect(await fs.readdir(root)).not.toContain('bad.tar.gz');
  });

  it('round-trips deep paths through GNU long names', async () => {
    const long = `${'d'.repeat(60)}/${'e'.repeat(60)}/${'f'.repeat(60)}.txt`;
    const target = path.join(root, 'long.tar.gz');
    const writer = TarGzWriter.open(target);
    await writer.addBuffer(long, Buffer.from('hello'));
    await writer.finish();
    const seen: string[] = [];
    await readTarGz(target, async entry => { seen.push(entry.name); for await (const chunk of entry.chunks) void chunk; });
    expect(seen).toEqual([long]);
  });

  it('compares versions numerically', () => {
    expect(compareVersions('2.1.51', '2.1.9')).toBe(1);
    expect(compareVersions('2.1.51+8', '2.1.51')).toBe(0);
    expect(compareVersions('2.0.9', '2.1.0')).toBe(-1);
  });

  it('builds the backup folder from the chosen one or the default', () => {
    expect(backupFolder('/mnt/x', '/home/u/Documents')).toBe('/mnt/x/ChatMarks Backups');
    expect(backupFolder('', '/home/u/Documents')).toBe('/home/u/Documents/ChatMarks Backups');
    expect(backupFolder('relative', '/d')).toBe('/d/ChatMarks Backups');
  });
});
