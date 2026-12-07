import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error Local ESM script has no declaration file.
import { RELEASE_FILES, releaseFilesForFirefoxMode } from '../scripts/verify-release-assets.mjs';
// @ts-expect-error Local release runner is an ESM Node script without a declaration file.
import { backupReleaseArtifacts, moveWithFallback } from '../scripts/release-local.mjs';

const base = mkdtempSync(path.join(os.tmpdir(), 'marks-release-exdev-'));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(firefoxMode: 'included' | 'omitted' = 'included') {
  const root = mkdtempSync(path.join(base, 'case-'));
  roots.push(root);
  const releaseDir = path.join(root, 'release');
  const stateDir = path.join(root, 'state');
  mkdirSync(releaseDir);
  const names = releaseFilesForFirefoxMode(firefoxMode) as string[];
  const modes = new Map<string, number>();
  for (const [i, name] of names.entries()) {
    writeFileSync(path.join(releaseDir, name), `fixture asset ${i}: ${name}\n`);
    chmodSync(path.join(releaseDir, name), i % 2 ? 0o640 : 0o750);
    modes.set(name, i % 2 ? 0o640 : 0o750);
  }
  const sums = names.map(name => `${createHash('sha256').update(readFileSync(path.join(releaseDir, name))).digest('hex')}  ${name}`).join('\n') + '\n';
  writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), sums, { mode: 0o640 });
  modes.set('SHA256SUMS.txt', 0o640);
  return { root, releaseDir, stateDir, names, modes };
}

describe('stage 8 EXDEV-safe release backup', () => {
  it('backs up exactly eight assets when Firefox omission is explicit', async () => {
    const f = fixture('omitted');
    const backup = await backupReleaseArtifacts({ ...f, tag: 'v2.1.58.1', firefoxMode: 'omitted' });
    const expected = [...f.names, 'SHA256SUMS.txt'].sort();
    expect(readdirSync(backup).sort()).toEqual(expected);
    expect(existsSync(f.releaseDir)).toBe(false);
    expect(f.names).toHaveLength(8);
    expect(f.names).not.toContain('ChatMarks-Firefox.xpi');
    expect(f.names).not.toContain('firefox-updates.json');
  });

  it('publishes a verified backup when the backup directory rename reports EXDEV', async () => {
    const f = fixture();
    const manifest = readFileSync(path.join(f.releaseDir, 'SHA256SUMS.txt'));
    const pending = path.join(f.stateDir, 'releases-backup', '.v2.1.49.partial');
    let injected = false;
    const backup = await backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks: {
      renameSync: (from: string, to: string) => {
        if (from === pending && !injected) {
          injected = true;
          throw Object.assign(new Error('directory cross-device'), { code: 'EXDEV' });
        }
        return renameSync(from, to);
      }
    } });
    expect(injected).toBe(true);
    expect(existsSync(pending)).toBe(false);
    expect(existsSync(f.releaseDir)).toBe(false);
    expect(readFileSync(path.join(f.stateDir, 'latest.txt'), 'utf8')).toBe('v2.1.49\n');
    expect(readFileSync(path.join(backup, 'SHA256SUMS.txt'))).toEqual(manifest);
    for (const [index, name] of f.names.entries()) {
      expect(readFileSync(path.join(backup, name))).toEqual(Buffer.from(`fixture asset ${index}: ${name}\n`));
      expect(statSync(path.join(backup, name)).mode & 0o7777).toBe(f.modes.get(name));
    }
    expect(statSync(path.join(backup, 'SHA256SUMS.txt')).mode & 0o7777).toBe(f.modes.get('SHA256SUMS.txt'));
  });

  it('keeps the release source if an EXDEV backup directory copy is interrupted', async () => {
    const f = fixture();
    const pending = path.join(f.stateDir, 'releases-backup', '.v2.1.49.partial');
    const backup = path.join(f.stateDir, 'releases-backup', 'v2.1.49');
    await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks: {
      renameSync: (from: string, to: string) => {
        if (from === pending) throw Object.assign(new Error('directory cross-device'), { code: 'EXDEV' });
        return renameSync(from, to);
      },
      copyFileSync: (from: string, to: string, flags: number) => {
        if (from === path.join(pending, f.names[1]!)) throw new Error('directory copy interrupted');
        return copyFileSync(from, to, flags);
      }
    } })).rejects.toThrow(/directory copy interrupted/);
    expect(existsSync(f.releaseDir)).toBe(true);
    expect(existsSync(pending)).toBe(true);
    expect(existsSync(backup)).toBe(false);
    expect(existsSync(path.join(f.stateDir, 'latest.txt'))).toBe(false);
    expect(readdirSync(path.dirname(backup)).every((name) => !name.endsWith('.moving'))).toBe(true);
  });

  it('falls back on EXDEV, verifies the copy, and only then removes the source', async () => {
    const f = fixture();
    const source = path.join(f.releaseDir, f.names[0]!);
    const sourceBytes = readFileSync(source);
    const targetDir = path.join(f.root, 'other-volume');
    mkdirSync(targetDir);
    const target = path.join(targetDir, 'asset.bin');
    const renameCalls: string[] = [];
    await moveWithFallback(source, target, {
      renameSync: (from: string, _to: string) => {
        renameCalls.push(from);
        if (from === source) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
        return undefined;
      }
    });
    expect(renameCalls).toEqual([source]);
    expect(readFileSync(target)).toEqual(sourceBytes);
    expect(existsSync(source)).toBe(false);
  });

  it('keeps the source if copying fails partway through', async () => {
    const f = fixture();
    const source = path.join(f.releaseDir, f.names[0]!);
    const target = path.join(f.root, 'other-volume', 'asset.bin');
    mkdirSync(path.dirname(target));
    await expect(moveWithFallback(source, target, {
      renameSync: () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); },
      copyFileSync: (from: string, to: string) => { copyFileSync(from, to); writeFileSync(to, 'partial'); throw new Error('copy interrupted'); }
    })).rejects.toThrow('copy interrupted');
    expect(existsSync(source)).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(path.dirname(target))).toEqual([]);
  });

  it('refuses an existing destination after EXDEV without changing either file', async () => {
    const f = fixture();
    const source = path.join(f.releaseDir, f.names[0]!);
    const target = path.join(f.root, 'existing.bin');
    writeFileSync(target, 'keep destination');
    await expect(moveWithFallback(source, target, {
      renameSync: () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); }
    })).rejects.toThrow(/destino/i);
    expect(existsSync(source)).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('keep destination');
  });

  it('rejects a copied file whose SHA-256 does not match before deleting the source', async () => {
    const f = fixture();
    const source = path.join(f.releaseDir, f.names[0]!);
    const target = path.join(f.root, 'bad-copy.bin');
    await expect(moveWithFallback(source, target, {
      renameSync: () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); },
      copyFileSync: (from: string, to: string) => { copyFileSync(from, to); writeFileSync(to, 'tampered'); }
    })).rejects.toThrow(/diverge/i);
    expect(existsSync(source)).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it('copies, verifies hashes and modes, publishes latest, then removes source', async () => {
    const f = fixture();
    const backup = await backupReleaseArtifacts({ ...f, tag: 'v2.1.49' });
    expect(existsSync(f.releaseDir)).toBe(false);
    expect(readFileSync(path.join(f.stateDir, 'latest.txt'), 'utf8')).toBe('v2.1.49\n');
    expect(readdirSync(backup).sort()).toEqual([...f.names, 'SHA256SUMS.txt'].sort());
    for (const name of [...f.names, 'SHA256SUMS.txt']) {
      expect(statSync(path.join(backup, name)).mode & 0o7777).toBe(f.modes.get(name));
    }
  });

  it('backs up the source after Firefox staging and signing leave their directories behind', async () => {
    const f = fixture();
    const staged = path.join(f.releaseDir, 'firefox-extension');
    const signed = path.join(f.releaseDir, 'firefox-signed');
    mkdirSync(staged);
    writeFileSync(path.join(staged, 'manifest.json'), '{"name":"fixture"}\n');
    mkdirSync(signed);

    const backup = await backupReleaseArtifacts({ ...f, tag: 'v2.1.49' });
    expect(existsSync(f.releaseDir)).toBe(false);
    expect(readdirSync(backup).sort()).toEqual([...f.names, 'SHA256SUMS.txt'].sort());
    expect(readFileSync(path.join(f.stateDir, 'latest.txt'), 'utf8')).toBe('v2.1.49\n');
  });

  it('completes stage 8 with only known electron-builder outputs after the local packages and signing', async () => {
    const f = fixture();
    // Both Linux and Windows builds share release/; these are builder diagnostics,
    // unpacked trees used by smoke checks, and signed-installer update metadata.
    for (const name of ['linux-unpacked', 'linux-arm64-unpacked', 'win-unpacked', 'win-arm64-unpacked'])
      mkdirSync(path.join(f.releaseDir, name));
    for (const name of ['builder-debug.yml', 'builder-effective-config.yaml', 'latest.yml',
      'latest-arm64.yml', 'latest-linux.yml', 'latest-linux-arm64.yml', 'ChatMarks-Setup-x64.exe.blockmap'])
      writeFileSync(path.join(f.releaseDir, name), 'generated by electron-builder\n');
    writeFileSync(path.join(f.releaseDir, 'native-source-files.txt'), 'src/native/example.cc\n');
    mkdirSync(path.join(f.releaseDir, 'native-sources'));
    writeFileSync(path.join(f.releaseDir, 'native-sources', 'example.cc'), 'source fixture\n');
    mkdirSync(path.join(f.releaseDir, 'firefox-extension'));
    writeFileSync(path.join(f.releaseDir, 'firefox-extension', 'manifest.json'), '{}\n');
    mkdirSync(path.join(f.releaseDir, 'firefox-signed'));
    const manifest = readFileSync(path.join(f.releaseDir, 'SHA256SUMS.txt'));

    const backup = await backupReleaseArtifacts({ ...f, tag: 'v2.1.49' });
    expect(existsSync(f.releaseDir)).toBe(false);
    expect(readdirSync(backup).sort()).toEqual([...f.names, 'SHA256SUMS.txt'].sort());
    expect(readFileSync(path.join(backup, 'SHA256SUMS.txt'))).toEqual(manifest);
    expect(readFileSync(path.join(f.stateDir, 'latest.txt'), 'utf8')).toBe('v2.1.49\n');
  });

  it('retries a published backup with expected builder scratch still in the source', async () => {
    const f = fixture();
    mkdirSync(path.join(f.releaseDir, 'linux-unpacked'));
    writeFileSync(path.join(f.releaseDir, 'builder-debug.yml'), 'builder output\n');
    await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks: {
      afterBackupPublish: () => { throw new Error('interrupted after backup'); }
    } })).rejects.toThrow('interrupted after backup');
    await backupReleaseArtifacts({ ...f, tag: 'v2.1.49' });
    expect(existsSync(f.releaseDir)).toBe(false);
    expect(readFileSync(path.join(f.stateDir, 'latest.txt'), 'utf8')).toBe('v2.1.49\n');
  });

  it('recovers a durable backup even when staging directories remain after an interruption', async () => {
    const f = fixture();
    mkdirSync(path.join(f.releaseDir, 'firefox-extension'));
    writeFileSync(path.join(f.releaseDir, 'firefox-extension', 'manifest.json'), '{}\n');
    mkdirSync(path.join(f.releaseDir, 'firefox-signed'));
    await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks: {
      afterBackupPublish: () => { throw new Error('interrupted after backup'); }
    } })).rejects.toThrow('interrupted after backup');
    await backupReleaseArtifacts({ ...f, tag: 'v2.1.49' });
    expect(existsSync(f.releaseDir)).toBe(false);
    expect(readFileSync(path.join(f.stateDir, 'latest.txt'), 'utf8')).toBe('v2.1.49\n');
  });

  it('rejects unexpected or linked staging items without deleting the source', async () => {
    for (const extra of ['unexpected.txt', 'linked-firefox', 'nonempty-signed',
      'linked-unpacked', 'linked-builder-log', 'unknown-blockmap',
      'linked-native-source-file', 'linked-native-source-dir', 'unknown-native-residue']) {
      const f = fixture();
      if (extra === 'unexpected.txt') writeFileSync(path.join(f.releaseDir, 'unexpected.txt'), 'unknown');
      if (extra === 'linked-firefox') symlinkSync(f.stateDir, path.join(f.releaseDir, 'firefox-extension'));
      if (extra === 'nonempty-signed') {
        mkdirSync(path.join(f.releaseDir, 'firefox-signed'));
        writeFileSync(path.join(f.releaseDir, 'firefox-signed', 'unexpected.xpi'), 'unsigned');
      }
      if (extra === 'linked-unpacked') symlinkSync(f.stateDir, path.join(f.releaseDir, 'linux-unpacked'));
      if (extra === 'linked-builder-log') symlinkSync(f.stateDir, path.join(f.releaseDir, 'builder-debug.yml'));
      if (extra === 'unknown-blockmap') writeFileSync(path.join(f.releaseDir, 'unapproved.exe.blockmap'), 'unknown');
      if (extra === 'linked-native-source-file')
        symlinkSync(path.join(f.root, 'state'), path.join(f.releaseDir, 'native-source-files.txt'));
      if (extra === 'linked-native-source-dir')
        symlinkSync(path.join(f.root, 'state'), path.join(f.releaseDir, 'native-sources'));
      if (extra === 'unknown-native-residue')
        writeFileSync(path.join(f.releaseDir, 'native-source-files-extra.txt'), 'not allowed');
      await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49' })).rejects.toThrow(/Origem contem item desconhecido/);
      expect(existsSync(f.releaseDir)).toBe(true);
      expect(existsSync(path.join(f.stateDir, 'releases-backup', 'v2.1.49'))).toBe(false);
    }
  });

  it('rejects a truncated copied asset and preserves the full source and previous latest', async () => {
    const f = fixture();
    mkdirSync(f.stateDir);
    writeFileSync(path.join(f.stateDir, 'latest.txt'), 'v2.1.48\n');
    await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks: {
      afterCopy: (name: string, target: string) => { if (name === f.names[0]) writeFileSync(target, 'short'); }
    } })).rejects.toThrow(/Hash invalido/);
    expect(existsSync(path.join(f.releaseDir, f.names[0]!))).toBe(true);
    expect(readFileSync(path.join(f.stateDir, 'latest.txt'), 'utf8')).toBe('v2.1.48\n');
  });

  it('rejects a bad source hash manifest before creating a backup', async () => {
    const f = fixture();
    const original = readFileSync(path.join(f.releaseDir, 'SHA256SUMS.txt'), 'utf8');
    writeFileSync(path.join(f.releaseDir, 'SHA256SUMS.txt'), original.replace(/^[a-f0-9]{64}/, '0'.repeat(64)));
    await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49' })).rejects.toThrow(/Hash invalido/);
    expect(existsSync(path.join(f.stateDir, 'releases-backup', 'v2.1.49'))).toBe(false);
    expect(existsSync(f.releaseDir)).toBe(true);
  });

  it('fails closed on fsync or backup rename failure without advancing latest or deleting source', async () => {
    for (const hooks of [
      { beforeFsync: () => { throw new Error('fsync injected'); } },
      { renameSync: () => { throw new Error('rename injected'); } }
    ]) {
      const f = fixture();
      await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks })).rejects.toThrow(/injected/);
      expect(existsSync(f.releaseDir)).toBe(true);
      expect(existsSync(path.join(f.stateDir, 'latest.txt'))).toBe(false);
    }
  });

  it('recovers idempotently after verified backup publication or after latest publication', async () => {
    for (const phase of ['afterBackupPublish', 'afterLatestPublish'] as const) {
      const f = fixture();
      await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks: {
        [phase]: () => { throw new Error(`crash ${phase}`); }
      } })).rejects.toThrow(`crash ${phase}`);
      expect(existsSync(f.releaseDir)).toBe(true);
      await backupReleaseArtifacts({ ...f, tag: 'v2.1.49' });
      expect(existsSync(f.releaseDir)).toBe(false);
      expect(readFileSync(path.join(f.stateDir, 'latest.txt'), 'utf8')).toBe('v2.1.49\n');
    }
  });

  it('rebuilds an interrupted copy after copy verification but before atomic publication', async () => {
    const f = fixture();
    await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks: {
      afterVerify: () => { throw new Error('crash after verify'); }
    } })).rejects.toThrow('crash after verify');
    expect(existsSync(f.releaseDir)).toBe(true);
    expect(existsSync(path.join(f.stateDir, 'releases-backup', 'v2.1.49'))).toBe(false);
    await backupReleaseArtifacts({ ...f, tag: 'v2.1.49' });
    expect(existsSync(f.releaseDir)).toBe(false);
  });

  it('re-syncs a published backup and its parent before latest after parent fsync failure', async () => {
    const f = fixture();
    const parent = path.join(f.stateDir, 'releases-backup');
    const backup = path.join(parent, 'v2.1.49');
    let injected = false;
    await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks: {
      beforeFsync: (file: string) => {
        if (file === parent && !injected) { injected = true; throw new Error('parent fsync injected'); }
      }
    } })).rejects.toThrow('parent fsync injected');
    expect(existsSync(backup)).toBe(true);
    expect(existsSync(f.releaseDir)).toBe(true);
    expect(existsSync(path.join(f.stateDir, 'latest.txt'))).toBe(false);

    const retryBarriers: string[] = [];
    await backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks: {
      beforeFsync: (file: string) => {
        retryBarriers.push(file);
        if (file.includes('.latest-')) {
          expect(retryBarriers.indexOf(backup)).toBeGreaterThanOrEqual(0);
          expect(retryBarriers.indexOf(parent)).toBeGreaterThan(retryBarriers.indexOf(backup));
          expect(retryBarriers.indexOf(file)).toBeGreaterThan(retryBarriers.indexOf(parent));
        }
      }
    } });
    expect(existsSync(f.releaseDir)).toBe(false);
    expect(readFileSync(path.join(f.stateDir, 'latest.txt'), 'utf8')).toBe('v2.1.49\n');
  });

  it('finishes a partially removed source only after validating the durable backup', async () => {
    const f = fixture();
    await expect(backupReleaseArtifacts({ ...f, tag: 'v2.1.49', hooks: {
      beforeCleanup: (dir: string) => {
        rmSync(path.join(dir, f.names[0]!));
        throw new Error('crash during cleanup');
      }
    } })).rejects.toThrow('crash during cleanup');
    expect(existsSync(path.join(f.releaseDir, f.names[0]!))).toBe(false);
    await backupReleaseArtifacts({ ...f, tag: 'v2.1.49' });
    expect(existsSync(f.releaseDir)).toBe(false);
  });
});
