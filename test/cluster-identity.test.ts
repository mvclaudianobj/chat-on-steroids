import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers.js';
import { initCluster, clusterIdentityView, updateClusterIdentity, clusterIdentityForTests, requestClusterCapacity } from '../src/main/cluster.js';
import { buildBackup, readBackup } from '../src/main/settings-backup.js';

let dir: string;

beforeEach(async () => {
  dir = await makeTempDir('clf-cluster-identity-');
  initCluster(dir);
});

afterEach(async () => { await removeTempDir(dir); });

describe('Marks Cluster identity and consent', () => {
  it('generates a unique per-installation ID, defaults off and persists explicit consent', async () => {
    const first = await clusterIdentityView();
    expect(first.version).toBe(2);
    expect(first.installationId).toMatch(/^[a-f0-9]{32}$/);
    expect(first.nickname).toBe('');
    expect(first).toMatchObject({ enabled: false, shareDefaultAccount: false });
    const enabled = await updateClusterIdentity({ nickname: 'Avell CEO', enabled: true, shareDefaultAccount: true });
    const updated = await updateClusterIdentity({ nickname: 'Avell CEO' });
    expect(updated).toMatchObject({ installationId: first.installationId, nickname: 'Avell CEO', enabled: true, shareDefaultAccount: true });

    initCluster(dir);
    expect(await clusterIdentityView()).toEqual(updated);
    await updateClusterIdentity({ enabled: false });
    expect(await clusterIdentityView()).toMatchObject({ enabled: false, shareDefaultAccount: false });
    expect(enabled.shareDefaultAccount).toBe(true);
  });

  it('migrates the legacy id-only file without importing a new identity', async () => {
    const legacyId = '0123456789abcdef0123456789abcdef';
    await fs.writeFile(path.join(dir, 'cluster-identity.json'), JSON.stringify({ installationId: legacyId }), { mode: 0o600 });
    const migrated = await clusterIdentityView();
    expect(migrated).toEqual({ version: 2, installationId: legacyId, nickname: '', enabled: false, shareDefaultAccount: false });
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
    await fs.writeFile(path.join(dir, 'cluster-identity.json'), JSON.stringify({ version: 2, enabled: false, shareDefaultAccount: false, installationId: id, nickname: 'bad\nname' }), { mode: 0o600 });
    await expect(clusterIdentityView()).rejects.toThrow('Invalid cluster identity');
    expect(clusterIdentityForTests().maxNickname).toBe(80);
  });

  it('has Marks Cluster consent and capacity copy in all 12 supported locales', async () => {
    for (const locale of ['de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'pt-PT', 'ru', 'tr', 'vi', 'zh-CN', 'zh-TW']) {
      const catalog = JSON.parse(await fs.readFile(path.join(process.cwd(), 'src/renderer/locales', `${locale}.json`), 'utf8')) as Record<string, string>;
      for (const key of ['Marks Cluster', 'Enable Marks Cluster', 'Share the default Marks account', 'Host status', 'Cluster quota', 'Refresh host and quota status', 'Default Marks account unavailable.', 'Cluster capacity unavailable.', 'Installation ID', 'Installation nickname', 'Save cluster identity', 'Cluster identity unavailable.'])
        expect(catalog[key], `${locale}: ${key}`).toBeTruthy();
    }
  });

  it('reads capacity from a bounded mock response without including account identity in the request', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      host: { status: 'active', alias: 'Avell', last_seen_at: '2026-12-01T12:00:00Z' },
      quota: { used: 12, limit: 80, unit: 'requests', resets_at: '2026-12-02T00:00:00Z' }
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const result = await requestClusterCapacity('mock-bearer-token', fetcher);
    expect(result).toEqual({ host: { status: 'active', alias: 'Avell', lastSeenAt: '2026-12-01T12:00:00Z' },
      quota: { used: 12, limit: 80, unit: 'requests', resetsAt: '2026-12-02T00:00:00Z' } });
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe('https://marks.ia.br/v1/cluster/capacity');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store', headers: { authorization: 'Bearer mock-bearer-token' } });
    expect(init).not.toHaveProperty('body');
  });

  it('rejects invalid capacity instead of inventing host or quota status', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ host: { status: 'active' }, quota: { used: 1, limit: 0, unit: 'requests' } }), { status: 200 }));
    await expect(requestClusterCapacity('mock-bearer-token', fetcher)).rejects.toThrow('Invalid cluster capacity');
  });
});
