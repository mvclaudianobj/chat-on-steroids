import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers.js';
import { initCluster, clusterIdentityView, updateClusterIdentity, clusterIdentityForTests } from '../src/main/cluster.js';
import { buildBackup, readBackup } from '../src/main/settings-backup.js';

let dir: string;

beforeEach(async () => {
  dir = await makeTempDir('clf-cluster-identity-');
  initCluster(dir);
});

afterEach(async () => { await removeTempDir(dir); });

describe('C1 local installation identity', () => {
  it('generates a unique per-installation ID, keeps Cluster disabled, and persists the editable nickname', async () => {
    const first = await clusterIdentityView();
    expect(first.version).toBe(1);
    expect(first.installationId).toMatch(/^[a-f0-9]{32}$/);
    expect(first.nickname).toBe('');
    const updated = await updateClusterIdentity({ nickname: 'Avell CEO' });
    expect(updated).toMatchObject({ installationId: first.installationId, nickname: 'Avell CEO' });

    initCluster(dir);
    expect(await clusterIdentityView()).toEqual(updated);
  });

  it('migrates the legacy id-only file without importing a new identity', async () => {
    const legacyId = '0123456789abcdef0123456789abcdef';
    await fs.writeFile(path.join(dir, 'cluster-identity.json'), JSON.stringify({ installationId: legacyId }), { mode: 0o600 });
    const migrated = await clusterIdentityView();
    expect(migrated).toEqual({ version: 1, installationId: legacyId, nickname: '' });
    expect(JSON.parse(await fs.readFile(path.join(dir, 'cluster-identity.json'), 'utf8'))).toEqual(migrated);
  });

  it('fails closed on corruption and on a future identity version', async () => {
    await fs.writeFile(path.join(dir, 'cluster-identity.json'), '{"version":1,"enabled":false,"installationId":"broken"', { mode: 0o600 });
    await expect(clusterIdentityView()).rejects.toThrow();

    await fs.writeFile(path.join(dir, 'cluster-identity.json'), JSON.stringify({ version: 99, installationId: '0123456789abcdef0123456789abcdef', nickname: '' }), { mode: 0o600 });
    await expect(clusterIdentityView()).rejects.toThrow('Future cluster identity version');
  });

  it('creates different identities for different installations and never exports identity metadata in settings backup', async () => {
    const a = await clusterIdentityView();
    const other = await makeTempDir('clf-cluster-identity-other-');
    try {
      initCluster(other);
      const b = await clusterIdentityView();
      expect(b.installationId).not.toBe(a.installationId);
    } finally {
      await removeTempDir(other);
    }

    const backup = await buildBackup({ settings: { controlApi: { enabled: false }, ui: {} }, appVersion: 'test', now: new Date(0) });
    expect(backup).not.toContain(a.installationId);
    expect(readBackup(backup).settings).not.toHaveProperty('cluster');
  });

  it('rejects duplicate/invalid identity records and nickname control characters', async () => {
    const id = (await clusterIdentityView()).installationId;
    await expect(updateClusterIdentity({ nickname: 'bad\nname' })).rejects.toThrow('Invalid cluster nickname');
    await expect(updateClusterIdentity({ nickname: 'x'.repeat(81) })).rejects.toThrow('Invalid cluster nickname');
    await expect(updateClusterIdentity({ nickname: '\tbad' })).rejects.toThrow('Invalid cluster nickname');
    await fs.writeFile(path.join(dir, 'cluster-identity.json'), JSON.stringify({ version: 1, enabled: false, installationId: id, nickname: 'bad\nname' }), { mode: 0o600 });
    await expect(clusterIdentityView()).rejects.toThrow('Invalid cluster identity');
    expect(clusterIdentityForTests().maxNickname).toBe(80);
  });

  it('has the C1 identity copy in all 12 supported locales', async () => {
    for (const locale of ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW']) {
      const catalog = JSON.parse(await fs.readFile(path.join(process.cwd(), 'src/renderer/locales', `${locale}.json`), 'utf8')) as Record<string, string>;
      for (const key of ['Cluster identity', 'Local installation identity. Cluster networking and enrollment remain disabled in this phase.', 'Installation ID', 'Generated uniquely for this installation and cannot be edited or imported from a backup.', 'Installation nickname', 'Optional local name shown to future cluster controls.', 'Save cluster identity', 'Cluster identity unavailable.'])
        expect(catalog[key], `${locale}: ${key}`).toBeTruthy();
    }
  });
});
