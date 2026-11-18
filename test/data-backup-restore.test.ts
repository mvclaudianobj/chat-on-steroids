import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectFiles, createBackup, listBackups } from '../src/main/data-backup.js';
import { RestoreError, previewRestore, restoreBackup } from '../src/main/data-backup-restore.js';

let root: string;
let userData: string;
let folder: string;
let outside: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-restore-'));
  userData = path.join(root, 'profile');
  folder = path.join(root, 'dest', 'ChatMarks Backups');
  outside = path.join(root, 'outside');
  await fs.mkdir(userData, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

const put = async (rel: string, data: string | Buffer, base = userData) => {
  const target = path.join(base, ...rel.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, data);
};
async function snapshot(base = userData): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of await collectFiles(base)) out[rel] = createHash('sha256').update(await fs.readFile(path.join(base, ...rel.split('/')))).digest('hex');
  return out;
}
const yes = async () => true;
const t = (n: number) => new Date(2026, 10, 10, 3, 0, n);

async function stateA() {
  await put('config.json', '{"state":"A"}');
  await put('company/company.json', '{"company":"A"}');
  await put('sessions/s1/meta.json', '{"id":"s1","title":"session A"}');
  await put('marks-vault.json', 'vault A');
  await put('secrets.bin', Buffer.from([9, 9, 9]));
  await put('Cache/junk', 'cache stays');
}
async function stateB() {
  await put('config.json', '{"state":"B"}');
  await put('sessions/s2/meta.json', '{"id":"s2","title":"session B"}');
  await put('marks-vault.json', 'vault B');
  await fs.rm(path.join(userData, 'company'), { recursive: true });
  await fs.rm(path.join(userData, 'secrets.bin'));
}

describe('restore', () => {
  it('round-trips a backup that records a coherent volatile file warning', async () => {
    await put('config.json', '{"state":"captured"}');
    const realOpen = fs.open.bind(fs);
    let swapped = false;
    vi.spyOn(fs, 'open').mockImplementation(async (source, flags, mode) => {
      const handle = await realOpen(source, flags, mode);
      if (!swapped && String(source) === path.join(userData, 'config.json') && typeof flags === 'number') {
        swapped = true;
        const next = path.join(userData, 'config.json.next');
        await fs.writeFile(next, '{"state":"newer"}');
        await fs.rename(next, String(source));
      }
      return handle;
    });
    const archive = await createBackup({ userData, folder, appVersion: '2.1.52', now: t(6), kind: 'manual' });
    expect(archive.volatileFiles).toContain('config.json');
    expect((await previewRestore(folder, archive.name, '2.1.52')).manifest.warnings).toContainEqual({ code: 'volatile-file', path: 'config.json' });
    vi.restoreAllMocks();
    await put('config.json', '{"state":"changed-after-backup"}');
    expect((await restoreBackup({ userData, folder, name: archive.name, appVersion: '2.1.52', now: t(7), confirm: yes })).restored).toBe(true);
    expect(['{"state":"captured"}', '{"state":"newer"}']).toContain(await fs.readFile(path.join(userData, 'config.json'), 'utf8'));
  });

  it.each([['metadata older than the journal', 1, 4], ['metadata newer than the captured journal', 6, 4]] as const)(
    'round-trips %s without modifying valid metadata or JSONL bytes', async (_label, metaSeq, journalSeq) => {
      const id = 'test-session';
      const metadata = JSON.stringify({ id, historySeq: metaSeq, title: 'kept checkpoint' });
      const previous = JSON.stringify({ id, historySeq: Math.max(0, metaSeq - 1), title: 'previous checkpoint' });
      const journal = Array.from({ length: journalSeq }, (_, index) => JSON.stringify({ seq: index + 1, kind: 'note' })).join('\n') + '\n';
      await put(`sessions/${id}/meta.json`, metadata);
      await put(`sessions/${id}/meta.backup.json`, previous);
      await put(`sessions/${id}/events.jsonl`, journal);
      const archive = await createBackup({ userData, folder, appVersion: '2.1.52', now: t(4), kind: 'manual' });
      await put(`sessions/${id}/meta.json`, JSON.stringify({ id, historySeq: 99 }));
      await put(`sessions/${id}/events.jsonl`, '{"seq":99}\n');
      expect((await restoreBackup({ userData, folder, name: archive.name, appVersion: '2.1.52', now: t(5), confirm: yes })).restored).toBe(true);
      expect(await fs.readFile(path.join(userData, 'sessions', id, 'meta.json'), 'utf8')).toBe(metadata);
      expect(await fs.readFile(path.join(userData, 'sessions', id, 'meta.backup.json'), 'utf8')).toBe(previous);
      expect(await fs.readFile(path.join(userData, 'sessions', id, 'events.jsonl'), 'utf8')).toBe(journal);
    });

  it('rolls back SQLite auxiliaries and database bytes when moving a WAL fails', async () => {
    const file = path.join(userData, 'brain', 'brain.sqlite');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const database = new DatabaseSync(file);
    database.exec("PRAGMA journal_mode=WAL; CREATE TABLE facts(v TEXT); INSERT INTO facts VALUES ('A');");
    database.close();
    const archive = await createBackup({ userData, folder, appVersion: '1', now: t(1), kind: 'manual' });
    await put('config.json', '{"current":true}');
    const before = new Map<string, Buffer>();
    for (const rel of ['brain/brain.sqlite', 'config.json']) {
      before.set(rel, await fs.readFile(path.join(userData, rel)));
    }
    const rename = fs.rename.bind(fs);
    let failed = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
      if (String(destination).includes('prerestore') && String(destination).endsWith('.tar.gz')) {
        const result = await rename(source, destination);
        // Inject sidecars only after the safety backup: invalid synthetic WAL
        // bytes would otherwise correctly fail SQLite online snapshot creation.
        for (const [suffix, contents] of [['-wal', 'OLD WAL'], ['-shm', 'OLD SHM'], ['-journal', 'OLD JOURNAL']] as const) {
          const rel = `brain/brain.sqlite${suffix}`;
          await put(rel, contents);
          before.set(rel, Buffer.from(contents));
        }
        return result;
      }
      if (!failed && String(source).endsWith('brain.sqlite-wal') && String(destination).includes('.restore-old-')) {
        failed = true;
        throw new Error('injected WAL move failure');
      }
      return rename(source, destination);
    });
    await expect(restoreBackup({ userData, folder, name: archive.name, appVersion: '1',
      now: t(2), confirm: yes })).rejects.toMatchObject({ code: 'apply-failed' });
    expect(failed).toBe(true);
    vi.restoreAllMocks();
    for (const [rel, bytes] of before) expect(await fs.readFile(path.join(userData, rel))).toEqual(bytes);
    expect((await fs.readdir(userData)).filter(name => name.startsWith('.restore-'))).toEqual([]);
  });

  it('brings back the backed-up state exactly, keeps the undo copy and leaves caches alone', async () => {
    await stateA();
    await put('cluster-identity.json', '{"version":1,"installationId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","nickname":"local A"}');
    const before = await snapshot();
    const meta = await createBackup({ userData, folder, appVersion: '2.1.51', now: t(1), kind: 'manual' });
    await stateB();
    await put('cluster-identity.json', '{"version":1,"installationId":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","nickname":"local B"}');
    const seen: unknown[] = [];
    const result = await restoreBackup({ userData, folder, name: meta.name, appVersion: '2.1.51', now: t(2), confirm: async preview => { seen.push(preview); return true; } });
    expect(result.restored).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(await fs.readFile(path.join(userData, 'Cache', 'junk'), 'utf8')).toBe('cache stays');
    expect(await fs.readFile(path.join(userData, 'cluster-identity.json'), 'utf8')).toContain('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    expect((await fs.readdir(userData)).filter(name => name.startsWith('.restore-'))).toEqual([]);
    expect(seen).toHaveLength(1);
    // The undo: restoring the safety copy returns to state B.
    expect((await listBackups(folder)).some(item => item.name === result.safetyBackup && item.kind === 'prerestore')).toBe(true);
    await restoreBackup({ userData, folder, name: result.safetyBackup!, appVersion: '2.1.51', now: t(3), confirm: yes });
    expect(JSON.parse(await fs.readFile(path.join(userData, 'config.json'), 'utf8')).state).toBe('B');
    await expect(fs.stat(path.join(userData, 'company'))).rejects.toThrow();
  });

  it('restores the vault and secrets from the same backup together, and says so in the preview', async () => {
    await stateA();
    const meta = await createBackup({ userData, folder, appVersion: '2.1.51', now: t(1), kind: 'manual' });
    await stateB();
    const { preview } = await previewRestore(folder, meta.name, '2.1.51');
    expect(preview).toMatchObject({ hasVault: true, vaultComplete: true, versionRelation: 'same' });
    await restoreBackup({ userData, folder, name: meta.name, appVersion: '2.1.51', now: t(2), confirm: yes });
    expect(await fs.readFile(path.join(userData, 'marks-vault.json'), 'utf8')).toBe('vault A');
    expect([...(await fs.readFile(path.join(userData, 'secrets.bin')))]).toEqual([9, 9, 9]);
  });

  it('restores unreadable-secret originals unchanged and remaps only structured paths when the profile moves', async () => {
    const former = path.join(root, 'old-profile');
    const destination = path.join(root, 'new-profile');
    const oldName = 'secrets.unreadable-20261110-090401-123.bin';
    const bytes = Buffer.from([0, 255, 3, 110, 0, 22]);
    const items = Array.from({ length: 48 }, (_, i) => path.join(former, 'sessions', `item-${i}`, 'meta.json'));
    await put('config.json', JSON.stringify({ root: former, inside: items, unrelated: former + '-suffix', outside: path.join(root, 'other') }), former);
    await put('marks-vault.json', JSON.stringify({ path: former, opaque: 'vault' }), former);
    await put('secrets.bin', bytes, former);
    await put(oldName, bytes, former);
    const archive = await createBackup({ userData: former, folder, appVersion: '1', now: t(4), kind: 'manual' });
    const checked = await previewRestore(folder, archive.name, '1');
    expect(checked.manifest.sourceUserData).toBe(former);
    await restoreBackup({ userData: destination, folder, name: archive.name, appVersion: '1', now: t(5), confirm: yes });
    const restored = JSON.parse(await fs.readFile(path.join(destination, 'config.json'), 'utf8'));
    expect(restored.root).toBe(destination);
    expect(restored.inside).toEqual(items.map(item => item.replace(former, destination)));
    expect(restored.unrelated).toBe(former + '-suffix');
    expect(restored.outside).toBe(path.join(root, 'other'));
    expect(await fs.readFile(path.join(destination, oldName))).toEqual(bytes);
    expect(await fs.readFile(path.join(destination, 'secrets.bin'))).toEqual(bytes);
    expect(await fs.readFile(path.join(destination, 'marks-vault.json'), 'utf8')).toBe(JSON.stringify({ path: former, opaque: 'vault' }));
  });

  it('warns about newer and older versions', async () => {
    await stateA();
    const meta = await createBackup({ userData, folder, appVersion: '2.2.0', now: t(1), kind: 'manual' });
    expect((await previewRestore(folder, meta.name, '2.1.51')).preview.versionRelation).toBe('newer');
    expect((await previewRestore(folder, meta.name, '2.3.0')).preview.versionRelation).toBe('older');
  });

  it('changes nothing when the person declines', async () => {
    await stateA();
    const meta = await createBackup({ userData, folder, appVersion: '1', now: t(1), kind: 'manual' });
    await stateB();
    const before = await snapshot();
    const result = await restoreBackup({ userData, folder, name: meta.name, appVersion: '1', now: t(2), confirm: async () => false });
    expect(result.restored).toBe(false);
    expect(await snapshot()).toEqual(before);
    expect((await listBackups(folder)).filter(item => item.kind === 'prerestore')).toHaveLength(0);
  });

  it('refuses a backup whose bytes changed, before asking or touching anything', async () => {
    await stateA();
    const meta = await createBackup({ userData, folder, appVersion: '1', now: t(1), kind: 'manual' });
    await stateB();
    const before = await snapshot();
    const file = path.join(folder, meta.name);
    await fs.writeFile(file, (await fs.readFile(file)).subarray(0, 100));
    const confirm = vi.fn(yes);
    await expect(restoreBackup({ userData, folder, name: meta.name, appVersion: '1', now: t(2), confirm })).rejects.toMatchObject({ code: 'verify-failed' });
    expect(confirm).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  });

  it('rolls every file back when the swap fails half way', async () => {
    await stateA();
    const meta = await createBackup({ userData, folder, appVersion: '1', now: t(1), kind: 'manual' });
    await stateB();
    const before = await snapshot();
    const real = fs.rename.bind(fs);
    let placed = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.restore-staging-') && ++placed === 3) throw new Error('disk error');
      return real(from, to);
    });
    await expect(restoreBackup({ userData, folder, name: meta.name, appVersion: '1', now: t(2), confirm: yes })).rejects.toBeInstanceOf(RestoreError);
    vi.restoreAllMocks();
    expect(await snapshot()).toEqual(before);
    expect((await fs.readdir(userData)).filter(name => name.startsWith('.restore-'))).toEqual([]);
  });

  it('preserves .restore-old originals and surfaces rollback failure when two renames fail', async () => {
    await stateA();
    const meta = await createBackup({ userData, folder, appVersion: '1', now: t(1), kind: 'manual' });
    await stateB();
    const original = await fs.readFile(path.join(userData, 'config.json'), 'utf8');
    const rename = fs.rename.bind(fs);
    let placed = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.restore-staging-') && ++placed === 3) {
        throw new Error('primary swap failed');
      }
      if (String(from).includes('.restore-old-') && String(to).endsWith('config.json'))
        throw new Error('secondary rollback failed');
      return rename(from, to);
    });
    await expect(restoreBackup({ userData, folder, name: meta.name, appVersion: '1', now: t(2), confirm: yes }))
      .rejects.toMatchObject({ code: 'apply-failed', problems: expect.arrayContaining(['rollback-incomplete', 'config.json']) });
    vi.restoreAllMocks();
    const retained = (await fs.readdir(userData)).find(name => name.startsWith('.restore-old-'));
    expect(retained).toBeTruthy();
    expect(await fs.readFile(path.join(userData, retained!, 'config.json'), 'utf8')).toBe(original);
  });

  it('refuses a complete but changed backup after the native confirmation, without a safety copy', async () => {
    await stateA();
    const meta = await createBackup({ userData, folder, appVersion: '1', now: t(1), kind: 'manual' });
    await stateB();
    const before = await snapshot();
    const archive = path.join(folder, meta.name);
    await expect(restoreBackup({
      userData, folder, name: meta.name, appVersion: '1', now: t(2),
      confirm: async () => {
        const validChanged = rawTar([
          { name: 'data/config.json', data: '{"state":"different"}' },
          { name: 'manifest.json', data: manifestFor([{ path: 'config.json', data: '{"state":"different"}' }]) }
        ]);
        await fs.writeFile(archive, validChanged);
        return true;
      }
    })).rejects.toMatchObject({ code: 'verify-failed' });
    expect(await snapshot()).toEqual(before);
    expect((await listBackups(folder)).filter(item => item.kind === 'prerestore')).toHaveLength(0);
  });

  it('requires every approved manifest file to appear again during unpack', async () => {
    await put('config.json', '{"before":true}');
    await put('sessions/s1/meta.json', '{"id":"s1","title":"session data"}');
    const meta = await createBackup({ userData, folder, appVersion: '1', now: t(1), kind: 'manual' });
    const manifest = (await previewRestore(folder, meta.name, '1')).manifest;
    const file = path.join(folder, meta.name);
    const realMkdir = fs.mkdir.bind(fs);
    let replaced = false;
    vi.spyOn(fs, 'mkdir').mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
      const result = await realMkdir(...args);
      if (!replaced && String(args[0]).includes('.restore-staging-')) {
        replaced = true;
        await fs.writeFile(file, rawTar([
          { name: 'data/config.json', data: 'before' },
          { name: 'manifest.json', data: JSON.stringify(manifest) }
        ]));
      }
      return result;
    });
    await expect(restoreBackup({ userData, folder, name: meta.name, appVersion: '1', now: t(2), confirm: yes }))
      .rejects.toMatchObject({ code: 'verify-failed', problems: expect.arrayContaining(['missing-or-unexpected-file']) });
    expect(replaced).toBe(true);
    expect(await fs.readFile(path.join(userData, 'config.json'), 'utf8')).toBe('{"before":true}');
    vi.restoreAllMocks();
  });

  it('does not restore when the safety copy cannot be made', async () => {
    await stateA();
    const meta = await createBackup({ userData, folder, appVersion: '1', now: t(1), kind: 'manual' });
    await stateB();
    const before = await snapshot();
    // The safety copy cannot be finished (its final rename fails), so nothing may move.
    vi.spyOn(fs, 'rename').mockImplementation(async () => { throw new Error('read-only'); });
    await expect(restoreBackup({ userData, folder, name: meta.name, appVersion: '1', now: t(2), confirm: yes })).rejects.toMatchObject({ code: 'safety-backup-failed' });
    vi.restoreAllMocks();
    expect(await snapshot()).toEqual(before);
  });
});

// A hand-made tar, so the tests can build archives the app itself would never write.
function rawTar(entries: Array<{ name: string; data?: string; type?: string; link?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.data ?? '');
    const block = Buffer.alloc(512);
    block.write(entry.name, 0);
    block.write('0000644\0', 100);
    block.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    block.fill(0x20, 148, 156);
    block.write(entry.type ?? '0', 156);
    if (entry.link) block.write(entry.link, 157);
    block.write('ustar\0' + '00', 257);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(block, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
const manifestFor = (files: Array<{ path: string; data: string }>) => JSON.stringify({ format: 'chatmarks-data-backup', formatVersion: 1, appVersion: '1', createdAt: new Date().toISOString(), kind: 'manual', platform: 'linux',
  files: files.map(file => ({ path: file.path, size: Buffer.byteLength(file.data), sha256: createHash('sha256').update(file.data).digest('hex'), mode: 0o600 })) });
async function plant(name: string, bytes: Buffer) {
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, name), bytes);
}
const NAME = 'chatmarks-manual-20260101-000000-000.tar.gz';

describe('path traversal and links', () => {
  beforeEach(async () => { await put('config.json', '{"state":"live"}'); });

  it.each([
    ['dot-dot in an entry name', [{ name: 'data/../../outside/evil.txt', data: 'x' }]],
    ['absolute entry name', [{ name: '/tmp/evil.txt', data: 'x' }]],
    ['a symlink entry', [{ name: 'data/skills', type: '2', link: '../../outside' }]],
    ['a hard link entry', [{ name: 'data/x', type: '1', link: 'config.json' }]]
  ])('refuses %s and writes nothing', async (_label, entries) => {
    await plant(NAME, rawTar([...entries, { name: 'manifest.json', data: manifestFor([]) }]));
    const before = await snapshot();
    const confirm = vi.fn(yes);
    await expect(restoreBackup({ userData, folder, name: NAME, appVersion: '1', now: t(1), confirm })).rejects.toBeInstanceOf(RestoreError);
    expect(confirm).not.toHaveBeenCalled();
    expect(await fs.readdir(outside)).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it('refuses a manifest that lists a path climbing out', async () => {
    const bad = [{ path: '../outside/evil.txt', data: 'x' }];
    await plant(NAME, rawTar([{ name: 'data/ok.txt', data: 'x' }, { name: 'manifest.json', data: manifestFor(bad) }]));
    await expect(restoreBackup({ userData, folder, name: NAME, appVersion: '1', now: t(1), confirm: yes })).rejects.toMatchObject({ code: 'verify-failed' });
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('skips paths the app never backs up, such as installed helpers', async () => {
    const files = [{ path: 'modules/ccr/bin/ccr', data: '#!/bin/sh' }, { path: 'config.json', data: '{"state":"restored"}' }];
    await plant(NAME, rawTar([...files.map(file => ({ name: `data/${file.path}`, data: file.data })), { name: 'manifest.json', data: manifestFor(files) }]));
    await restoreBackup({ userData, folder, name: NAME, appVersion: '1', now: t(1), confirm: yes });
    await expect(fs.stat(path.join(userData, 'modules'))).rejects.toThrow();
    expect(await fs.readFile(path.join(userData, 'config.json'), 'utf8')).toBe('{"state":"restored"}');
  });

  it('refuses to write through a link that already sits in the data folder, and rolls back', async () => {
    const files = [{ path: 'config.json', data: '{"state":"restored"}' }, { path: 'skills/s/SKILL.md', data: 'evil' }];
    await plant(NAME, rawTar([...files.map(file => ({ name: `data/${file.path}`, data: file.data })), { name: 'manifest.json', data: manifestFor(files) }]));
    await fs.symlink(outside, path.join(userData, 'skills'));
    await expect(restoreBackup({ userData, folder, name: NAME, appVersion: '1', now: t(1), confirm: yes })).rejects.toMatchObject({ code: 'unsafe-target' });
    expect(await fs.readdir(outside)).toEqual([]);
    expect(await fs.readFile(path.join(userData, 'config.json'), 'utf8')).toBe('{"state":"live"}');
  });

  it('rejects names that are not backups of this app', async () => {
    await expect(previewRestore(folder, '../../etc/passwd', '1')).rejects.toMatchObject({ code: 'bad-name' });
    await expect(previewRestore(folder, NAME, '1')).rejects.toMatchObject({ code: 'not-found' });
  });
});
