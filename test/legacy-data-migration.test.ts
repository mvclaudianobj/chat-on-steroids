import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: {
  isPackaged: true,
  commandLine: { hasSwitch: () => false },
  getPath: (name: string) => name === 'appData' ? '/fixture' : '/fixture/chatmarks',
  getName: () => 'chatmarks', setPath: () => undefined
} }));
import { completedLegacyProfileFor, migrateLegacyData, rebaseMigratedPluginRecord } from '../src/main/legacy-data-migration.js';
import { MIGRATION_LOCALES, migrationCopy } from '../src/main/legacy-data-migration-copy.js';
import { packagedUserDataDir } from '../src/main/dev-profile.js';

let parent: string;
const legacy = () => path.join(parent, 'chat-on-steroids');
const legacyProductName = () => path.join(parent, 'Chat On Steroids');
const current = () => path.join(parent, 'chatmarks');
const put = async (dir: string, rel: string, bytes: string | Buffer) => {
  const file = path.join(dir, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
};
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const bytes = (dir: string, rel: string) => fs.readFile(path.join(dir, rel));
const approve = async () => true;
const decline = async () => false;
const run = (confirm = approve, testHook?: (point: 'copied-file' | 'archived-current' | 'installed-new') => Promise<void>) =>
  migrateLegacyData({ appData: parent, confirm, testHook });
const archives = async () => (await fs.readdir(parent)).filter(name => name.startsWith('chatmarks.before-migration-'));

beforeEach(async () => {
  parent = await fs.mkdtemp(path.join(os.tmpdir(), 'cm-migrate-'));
});
afterEach(async () => { await fs.rm(parent, { recursive: true, force: true }); });

describe('legacy profile migration', () => {
  it('preserves 48 internal relative links and rewrites only old-profile paths in config', async () => {
    const oldRoot = legacy(), newRoot = current();
    const config = { roots: [path.join(oldRoot, 'remote-marks1'), '/tmp/elsewhere'],
      nested: { workspace: path.join(oldRoot, 'sessions/s1'), unchanged: 'chat-on-steroids is a name' } };
    await put(oldRoot, 'config.json', JSON.stringify(config));
    await put(oldRoot, 'storage/data.txt', 'preserved');
    for (let i = 0; i < 48; i++) {
      await fs.mkdir(path.join(oldRoot, `group-${i}`), { recursive: true });
      await fs.symlink('../storage/data.txt', path.join(oldRoot, `group-${i}/link.txt`));
    }
    expect(await run()).toBe('migrated');
    for (let i = 0; i < 48; i++) {
      expect(await fs.readlink(path.join(newRoot, `group-${i}/link.txt`))).toBe('../storage/data.txt');
      expect(await bytes(newRoot, `group-${i}/link.txt`)).toEqual(Buffer.from('preserved'));
    }
    expect(JSON.parse(await fs.readFile(path.join(newRoot, 'config.json'), 'utf8'))).toEqual({
      roots: [path.join(newRoot, 'remote-marks1'), '/tmp/elsewhere'],
      nested: { workspace: path.join(newRoot, 'sessions/s1'), unchanged: 'chat-on-steroids is a name' }
    });
    expect(JSON.parse(await fs.readFile(path.join(oldRoot, 'config.json'), 'utf8'))).toEqual(config);
    expect(await run()).toBe('already-migrated');
  });

  it('rejects a relative link escaping the profile without creating the destination', async () => {
    await put(legacy(), 'config.json', '{}');
    await fs.symlink('../outside.txt', path.join(legacy(), 'escape'));
    await put(parent, 'outside.txt', 'external');
    await expect(run()).rejects.toThrow('external symbolic links');
    await expect(fs.stat(current())).rejects.toThrow();
  });
  it('has independent startup messages for all 12 supported locales', () => {
    expect(MIGRATION_LOCALES).toHaveLength(12);
    for (const locale of MIGRATION_LOCALES) {
      const lines = migrationCopy(locale);
      expect(Object.values(lines).every(text => text.trim().length > 0), locale).toBe(true);
      expect(lines.title).not.toBe(migrationCopy('en').title);
    }
    expect(migrationCopy('en-US')).toEqual(migrationCopy('en'));
    expect(migrationCopy('pt-BR').recovery).toContain('NOVO');
    expect(migrationCopy('zh-Hant-TW')).toEqual(migrationCopy('zh-TW'));
    expect(migrationCopy('pt')).toEqual(migrationCopy('pt-BR'));
  });

  it('selects ChatMarks even when the old profile still exists, unless a custom profile was selected', () => {
    const args = { packaged: true, explicitSwitch: false, appData: '/a', current: '/a/chat-on-steroids', name: 'chat-on-steroids' };
    expect(packagedUserDataDir(args, () => true)).toBe('/a/chatmarks');
    expect(packagedUserDataDir({ ...args, explicitSwitch: true }, () => true)).toBeNull();
    expect(packagedUserDataDir({ ...args, current: '/a/my-custom' }, () => true)).toBeNull();
  });

  it('imports the historical Windows product-name profile and resumes against that exact source', async () => {
    const productProfile = path.join(parent, 'Chat On Steroids');
    await put(productProfile, 'config.json', JSON.stringify({ oldProfile: productProfile }));
    await put(productProfile, 'sessions/legacy/meta.json', 'legacy session');
    let interrupted = false;
    await expect(migrateLegacyData({ appData: parent, confirm: approve, testHook: async point => {
      if (point === 'copied-file' && !interrupted) { interrupted = true; throw Error('simulated restart'); }
    } })).rejects.toThrow('simulated restart');
    expect(await run()).toBe('migrated');
    expect(JSON.parse(await fs.readFile(path.join(current(), 'config.json'), 'utf8'))).toEqual({
      oldProfile: current()
    });
    expect((await bytes(current(), 'sessions/legacy/meta.json')).toString()).toBe('legacy session');
    expect(await completedLegacyProfileFor(current())).toBe(productProfile);
  });

  it('finds the previous packaged productName profile and rebases its stored paths', async () => {
    const oldRoot = legacyProductName();
    await put(oldRoot, 'config.json', JSON.stringify({ approvedRoots: [path.join(oldRoot, 'project')] }));
    await put(oldRoot, 'sessions/s1/meta.json', 'legacy session');

    expect(await run()).toBe('migrated');
    expect(await bytes(current(), 'sessions/s1/meta.json')).toEqual(Buffer.from('legacy session'));
    expect(JSON.parse(await fs.readFile(path.join(current(), 'config.json'), 'utf8')))
      .toEqual({ approvedRoots: [path.join(current(), 'project')] });
    expect((await bytes(oldRoot, 'sessions/s1/meta.json')).toString()).toBe('legacy session');
    expect(JSON.parse(await fs.readFile(path.join(parent, '.chatmarks-profile-migration/state.json'), 'utf8')).sourceName)
      .toBe('Chat On Steroids');
    expect(await run()).toBe('already-migrated');
  });

  it('refuses ambiguous simultaneous legacy folder names without touching either profile', async () => {
    await put(legacy(), 'config.json', 'slug profile');
    await put(legacyProductName(), 'config.json', 'product profile');

    await expect(run()).rejects.toThrow('Multiple recognized legacy profiles');
    expect((await bytes(legacy(), 'config.json')).toString()).toBe('slug profile');
    expect((await bytes(legacyProductName(), 'config.json')).toString()).toBe('product profile');
    await expect(fs.stat(current())).rejects.toThrow();
  });

  it('copies all persisted groups, preserves vault bytes and original profile and protects an existing different vault', async () => {
    const originalVault = Buffer.from('{"format":"chat-marks-vault","ciphertext":"old"}');
    const originalCredentials = Buffer.from('legacy-OS-encrypted-data');
    const currentVault = Buffer.from('{"format":"chat-marks-vault","ciphertext":"new-distinct"}');
    const currentCredentials = Buffer.from('current-OS-encrypted-data');
    for (const file of ['config.json', 'company/company.json', 'sessions/s1/meta.json', 'skills/a/SKILL.md',
      'plugins/installations.json', 'pets/pet.json', 'state/projects.json'])
      await put(legacy(), file, `file:${file}`);
    await put(legacy(), 'secrets.bin', originalCredentials);
    await put(legacy(), 'marks-vault.json', originalVault);
    await put(legacy(), 'plugins/helper.sh', '#!/bin/sh\nexit 0\n');
    await fs.chmod(path.join(legacy(), 'plugins/helper.sh'), 0o700);
    await put(current(), 'marks-vault.json', currentVault);
    await put(current(), 'secrets.bin', currentCredentials);
    await put(current(), 'company/company.json', 'different-company');
    const decisions: unknown[] = [];
    expect(await migrateLegacyData({appData: parent, confirm: async notice => { decisions.push(notice); return true; }})).toBe('migrated');
    expect(decisions).toMatchObject([{ destinationHasData: true, interrupted: false }]);
    for (const file of ['config.json', 'company/company.json', 'sessions/s1/meta.json', 'skills/a/SKILL.md',
      'plugins/installations.json', 'plugins/helper.sh', 'pets/pet.json', 'state/projects.json', 'marks-vault.json'])
      expect(digest(await bytes(current(), file))).toBe(digest(await bytes(legacy(), file)));
    if (process.platform !== 'win32')
      expect((await fs.stat(path.join(current(), 'plugins/helper.sh'))).mode & 0o100).toBe(0o100);
    expect(await bytes(current(), 'secrets.legacy-encrypted.bin')).toEqual(originalCredentials);
    await expect(fs.stat(path.join(current(), 'secrets.bin'))).rejects.toThrow();
    expect(await bytes(current(), 'marks-vault.json')).toEqual(originalVault);
    const [archived] = await archives();
    expect(archived).toBeDefined();
    expect(await bytes(path.join(parent, archived!), 'marks-vault.json')).toEqual(currentVault);
    expect(await bytes(path.join(parent, archived!), 'secrets.bin')).toEqual(currentCredentials);
    expect(await bytes(legacy(), 'marks-vault.json')).toEqual(originalVault);
    expect(await bytes(legacy(), 'secrets.bin')).toEqual(originalCredentials);
    expect(await run()).toBe('already-migrated');
    await put(current(), 'sessions/new/meta.json', 'normal changes after migration');
    expect(await run()).toBe('already-migrated');
    expect(await archives()).toHaveLength(1);
    expect(await completedLegacyProfileFor(current())).toBe(legacy());
  });

  it('rebases only verified plugin generations after migration; keeps external commands and agent identity intact', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const oldRoot = path.join(legacy(), 'plugins');
    const newRoot = path.join(current(), 'plugins');
    const generation = path.join(oldRoot, id, 'g-abcd');
    const record = {
      id, directory: generation,
      launch: { command: path.join(generation, 'runner'), args: [path.join(generation, 'main.js'), '/usr/bin/node', 'config.json'] }
    };
    expect(rebaseMigratedPluginRecord(record, oldRoot, newRoot)).toEqual({
      ...record, directory: path.join(newRoot, id, 'g-abcd'),
      launch: {command: path.join(newRoot, id, 'g-abcd', 'runner'),
        args: [path.join(newRoot, id, 'g-abcd', 'main.js'), '/usr/bin/node', 'config.json']}
    });
    expect(rebaseMigratedPluginRecord({...record, directory: '/tmp/foreign'}, oldRoot, newRoot).directory).toBe('/tmp/foreign');
    expect(rebaseMigratedPluginRecord({...record, id: '../malicious'}, oldRoot, newRoot)).toEqual({...record, id: '../malicious'});
  });

  it('decline keeps both profiles and offers the same decision later', async () => {
    await put(legacy(), 'config.json', 'legacy');
    await put(current(), 'config.json', 'current');
    expect(await run(decline)).toBe('declined');
    expect((await bytes(current(), 'config.json')).toString()).toBe('current');
    expect(await archives()).toHaveLength(0);
    expect(await run()).toBe('migrated');
    expect((await bytes(legacy(), 'config.json')).toString()).toBe('legacy');
  });

  it('resumes after interrupted copying and hashes all source data again', async () => {
    await put(legacy(), 'config.json', 'original');
    await put(legacy(), 'sessions/s/meta.json', 'session');
    let injected = false;
    await expect(run(approve, async point => {
      if (point === 'copied-file' && !injected) { injected = true; throw Error('power loss simulation'); }
    })).rejects.toThrow('power loss simulation');
    await expect(fs.stat(current())).rejects.toThrow();
    const work = path.join(parent, '.chatmarks-profile-migration');
    const orphan = path.join(work, 'copy-00000000-0000-4000-8000-000000000000.partial');
    await fs.writeFile(orphan, 'unfinished-sensitive-content');
    expect(await run()).toBe('migrated');
    await expect(fs.stat(orphan)).rejects.toThrow();
    expect((await bytes(current(), 'sessions/s/meta.json')).toString()).toBe('session');
  });

  it('refuses changes to legacy files between interrupted attempts', async () => {
    await put(legacy(), 'config.json', 'old');
    await expect(run(approve, async () => { throw Error('paused'); })).rejects.toThrow();
    await put(legacy(), 'config.json', 'different');
    await expect(run()).rejects.toThrow('Legacy data changed');
    await expect(fs.stat(current())).rejects.toThrow();
  });

  it('restores the existing ChatMarks destination when archive was created but installation did not finish', async () => {
    await put(legacy(), 'config.json', 'legacy');
    await put(current(), 'config.json', 'current');
    await expect(run(approve, async point => {
      if (point === 'archived-current') throw Error('interrupted rename');
    })).rejects.toThrow('interrupted rename');
    expect((await bytes(current(), 'config.json')).toString()).toBe('current');
    expect(await run()).toBe('migrated');
    expect((await bytes(current(), 'config.json')).toString()).toBe('legacy');
    expect((await bytes(path.join(parent, (await archives())[0]!), 'config.json')).toString()).toBe('current');
  });

  it('retries a failed first archive rename after phase=swapping with two distinct vaults and OS slots', async () => {
    const oldVault = Buffer.from('vault-old-contents');
    const oldSlot = Buffer.from('old-keyring-blob');
    const newVault = Buffer.from('vault-new-contents');
    const newSlot = Buffer.from('new-keyring-blob');
    await put(legacy(), 'marks-vault.json', oldVault);
    await put(legacy(), 'secrets.bin', oldSlot);
    await put(current(), 'marks-vault.json', newVault);
    await put(current(), 'secrets.bin', newSlot);
    const realRename = fs.rename.bind(fs);
    let injected = false;
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!injected && from === current() && String(to).includes('chatmarks.before-migration-')) {
        injected = true;
        throw Object.assign(new Error('simulated filesystem I/O error'), { code: 'EIO' });
      }
      return realRename(from, to);
    });
    try {
      await expect(run()).rejects.toThrow('simulated filesystem I/O error');
    } finally { spy.mockRestore(); }
    expect(injected).toBe(true);
    const work = path.join(parent, '.chatmarks-profile-migration');
    expect(JSON.parse(await fs.readFile(path.join(work, 'state.json'), 'utf8')).phase).toBe('swapping');
    expect(await fs.stat(path.join(work, 'staging'))).toBeTruthy();
    expect(await bytes(current(), 'marks-vault.json')).toEqual(newVault);
    expect(await bytes(current(), 'secrets.bin')).toEqual(newSlot);
    expect(await archives()).toHaveLength(0);
    expect(await run()).toBe('migrated');
    expect(await bytes(current(), 'marks-vault.json')).toEqual(oldVault);
    expect(await bytes(current(), 'secrets.legacy-encrypted.bin')).toEqual(oldSlot);
    const [safety] = await archives();
    expect(safety).toBeDefined();
    expect(await bytes(path.join(parent, safety!), 'marks-vault.json')).toEqual(newVault);
    expect(await bytes(path.join(parent, safety!), 'secrets.bin')).toEqual(newSlot);
    expect(await bytes(legacy(), 'marks-vault.json')).toEqual(oldVault);
    expect(await bytes(legacy(), 'secrets.bin')).toEqual(oldSlot);
    expect(await run()).toBe('already-migrated');
  });

  it('refuses retry after the unarchived ChatMarks profile changed following a failed rename', async () => {
    await put(legacy(), 'config.json', 'legacy');
    await put(current(), 'config.json', 'current');
    const realRename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from === current() && String(to).includes('chatmarks.before-migration-')) throw Error('EIO archive');
      return realRename(from, to);
    });
    try { await expect(run()).rejects.toThrow('EIO archive'); }
    finally { spy.mockRestore(); }
    await put(current(), 'config.json', 'modified while interrupted');
    await expect(run()).rejects.toThrow('Existing ChatMarks data differs');
    expect((await bytes(current(), 'config.json')).toString()).toBe('modified while interrupted');
    expect((await bytes(legacy(), 'config.json')).toString()).toBe('legacy');
    expect(await archives()).toHaveLength(0);
  });

  it('does not delete the safety archive when restoration of it fails after a secondary filesystem error', async () => {
    await put(legacy(), 'config.json', 'legacy');
    await put(current(), 'config.json', 'current');
    const realRename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('chatmarks.before-migration-') && to === current())
        throw Error('secondary disk failure');
      return realRename(from, to);
    });
    try {
      await expect(run(approve, async point => {
        if (point === 'archived-current') throw Error('initial swap failure');
      })).rejects.toThrow('rollback failed');
    } finally { spy.mockRestore(); }
    expect((await bytes(path.join(parent, (await archives())[0]!), 'config.json')).toString()).toBe('current');
    await expect(fs.stat(current())).rejects.toThrow();
    expect((await bytes(legacy(), 'config.json')).toString()).toBe('legacy');
  });

  it('refuses a malicious interrupted-state path traversal before changing either profile', async () => {
    await put(legacy(), 'config.json', 'legacy');
    await put(current(), 'config.json', 'current');
    await expect(run(approve, async () => { throw Error('paused'); })).rejects.toThrow();
    const stateFile = path.join(parent, '.chatmarks-profile-migration/state.json');
    const record = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    record.files[0].rel = '../../outside';
    await fs.writeFile(stateFile, JSON.stringify(record));
    await expect(run()).rejects.toThrow('Invalid migration state');
    expect((await bytes(current(), 'config.json')).toString()).toBe('current');
    expect((await bytes(legacy(), 'config.json')).toString()).toBe('legacy');
  });

  it('after install but before state commit, verifies installed files and does not replace either profile again', async () => {
    await put(legacy(), 'config.json', 'old');
    await put(current(), 'config.json', 'new');
    await expect(run(approve, async point => { if (point === 'installed-new') throw Error('crash'); })).rejects.toThrow('crash');
    expect(await run()).toBe('already-migrated');
    expect(await archives()).toHaveLength(1);
  });

  it('does not lose the original ChatMarks files when interruption leaves the safety archive in place', async () => {
    await put(legacy(), 'config.json', 'legacy');
    await put(current(), 'marks-vault.json', 'distinct vault');
    await expect(run(approve, async point => {
      if (point === 'archived-current') {
        // A simulated process crash has no chance to run the ordinary rollback.
        // Keep the archived tree where it is, then stop this attempt.
        throw Error('temporary offline');
      }
    })).rejects.toThrow();
    expect((await bytes(current(), 'marks-vault.json')).toString()).toBe('distinct vault');
    expect(await run()).toBe('migrated');
    expect((await bytes(path.join(parent, (await archives())[0]!), 'marks-vault.json')).toString()).toBe('distinct vault');
  });

  it('rejects symbolic links, unexpected special files and staging paths escaping their root', async () => {
    const outside = path.join(parent, 'outside.txt');
    await fs.writeFile(outside, 'untouched');
    await put(legacy(), 'config.json', 'data');
    await fs.symlink(outside, path.join(legacy(), 'config-link'));
    await expect(run()).rejects.toThrow('symbolic links');
    expect((await fs.readFile(outside, 'utf8'))).toBe('untouched');
    await fs.rm(path.join(legacy(), 'config-link'));
    await expect(run(approve, async () => { throw Error('paused'); })).rejects.toThrow();
    const staged = path.join(parent, '.chatmarks-profile-migration/staging');
    await fs.symlink(outside, path.join(staged, 'config-link'));
    await expect(run()).rejects.toThrow();
    expect((await fs.readFile(outside, 'utf8'))).toBe('untouched');
    await expect(fs.stat(current())).rejects.toThrow();
  });
});
