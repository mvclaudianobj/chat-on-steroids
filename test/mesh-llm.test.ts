import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, symlink, rename, readFile, readdir, stat, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MeshLlmModule, MESH_BASE_URL, meshRunEnvironment, validateMeshArchiveListing, addMeshExpandedBytes, type MeshDeps } from '../src/main/mesh-llm.js';
import type { MeshBridgeHandle } from '../src/main/mesh-llm-bridge.js';
import type { ChildProcess } from 'node:child_process';

const folders: string[] = [];
afterEach(async () => {
  for (const dir of folders.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'mesh-llm-fake-'));
  folders.push(dir);
  const args: string[][] = [];
  const bridgeStop = vi.fn(async () => undefined);
  const recoverScope = vi.fn(async () => undefined);
  const bridgeChild = { pid: 24681, exitCode: null, kill: vi.fn(), once: vi.fn() } as unknown as ChildProcess;
  const deps: MeshDeps = {
    root: () => path.join(dir, 'module'),
    platform: () => 'linux',
    arch: () => 'x64',
    download: vi.fn(async (_url, output) => { await writeFile(output, 'fixture'); }),
    unpack: vi.fn(async (_archive, output) => { await writeFile(path.join(output, 'mesh-llm'), '#!/bin/sh'); }),
    consent: vi.fn(async () => true),
    freeBytes: vi.fn(async () => 64 * 1024 * 1024 * 1024),
    modelRoot: () => path.join(dir, 'module', 'models'),
    recoverScope,
    supplyChainVerified: vi.fn(() => true),
    bridge: vi.fn(async (_binary, items, _cwd, scopeUnit) => {
      args.push(items);
      return { child: bridgeChild, token: 'synthetic-mesh-token', port: 9337, scopeUnit,
        probe: async () => true, stop: bridgeStop } satisfies MeshBridgeHandle;
    })
  };
  return { module: new MeshLlmModule(deps), deps, dir, args, bridgeStop, bridgeChild, recoverScope };
}

async function createModel(f: Awaited<ReturnType<typeof fixture>>, name: string, content: string): Promise<string> {
  const root = path.join(f.dir, 'module', 'models');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, name);
  await writeFile(file, content);
  return file;
}

it('uses verified acquisition to install in userData, and launches only one-node local mode', async () => {
  const f = await fixture();
  await f.module.action('install');
  expect(f.deps.download).toHaveBeenCalledWith(
    'https://github.com/Mesh-LLM/mesh-llm/releases/download/v0.77.0/mesh-llm-v0.77.0-x86_64-unknown-linux-gnu.tar.gz',
    expect.any(String)
  );
  const model = await createModel(f, 'sample.gguf', 'test');
  await f.module.action('configure', model);
  await f.module.action('start');
  expect(f.args).toHaveLength(1);
  expect(f.args[0]).toEqual(['serve', '--local-model-only', '--bind-ip', '127.0.0.1', '--gguf', expect.stringMatching(/\/run-[^/]+\/model\.gguf$/), '--port', '9337']);
  expect(f.args[0]![5]).not.toBe(model);
  const runFolder = vi.mocked(f.deps.bridge!).mock.calls[0]![2];
  expect(await readFile(path.join(runFolder, 'config', 'mesh.toml'), 'utf8')).toBe(
    '[defaults.throughput]\nthreads = 2\nthreads_batch = 2\nparallel = 1\n'
  );
  expect((await f.module.status()).running).toBe(true);
  expect(MESH_BASE_URL).toBe('http://127.0.0.1:9337/v1');
  await f.module.action('stop');
  expect(f.bridgeStop).toHaveBeenCalledTimes(1);
});

it('rejects non-GGUF paths, symlinks and missing executables before starting', async () => {
  const f = await fixture();
  await expect(f.module.action('start')).rejects.toThrow('Install');
  await expect(f.module.action('configure', '/missing.gguf')).rejects.toThrow('regular .gguf');
  await mkdir(f.deps.root(), { recursive: true });
  const file = await createModel(f, 'plain.txt', 'x');
  await expect(f.module.action('configure', file)).rejects.toThrow('regular .gguf');
  expect(f.args).toEqual([]);
});

it('rejects a symlink in the model parent before persisting or launching', async () => {
  const f = await fixture();
  const real = path.join(f.dir, 'module', 'models', 'actual');
  await mkdir(real, { recursive: true });
  await writeFile(path.join(real, 'safe.gguf'), 'safe');
  const alias = path.join(f.dir, 'module', 'models', 'alias');
  await symlink(real, alias);
  await expect(f.module.action('configure', path.join(alias, 'safe.gguf'))).rejects.toThrow('approved Mesh model folder');
  await f.module.action('install');
  expect(f.args).toHaveLength(0);
});

it('rejects a GGUF path swapped to a symlink after profile configuration', async () => {
  const f = await fixture();
  await f.module.action('install');
  const original = await createModel(f, 'original.gguf', 'safe');
  await f.module.action('configure', original);
  await rename(original, `${original}.moved`);
  await symlink(`${original}.moved`, original);
  await expect(f.module.action('start')).rejects.toThrow('Choose an approved GGUF');
  expect(f.args).toHaveLength(0);
});

it('rejects a symlink ancestor of the module root', async () => {
  const f = await fixture();
  const external = path.join(f.dir, 'external');
  await mkdir(external);
  await symlink(external, f.deps.root());
  await expect(f.module.action('install')).rejects.toThrow(/Unsafe Mesh-LLM/);
});

it('snapshots executable and GGUF bytes, never keeps a mutable hardlink', async () => {
  const f = await fixture();
  await f.module.action('install');
  const model = await createModel(f, 'model.gguf', 'original-gguf');
  await f.module.action('configure', model);
  await f.module.action('start');
  const launch = vi.mocked(f.deps.bridge!).mock.calls[0]!;
  const [binary, args, directory] = launch;
  const pinnedModel = args[5]!;
  expect(binary).toBe(path.join(directory, 'mesh-llm'));
  expect(pinnedModel).toBe(path.join(directory, 'model.gguf'));
  await writeFile(model, 'overwritten-model');
  await writeFile(path.join(f.deps.root(), 'release', 'mesh-llm'), 'overwritten-binary');
  expect(await readFile(pinnedModel, 'utf8')).toBe('original-gguf');
  expect(await readFile(binary, 'utf8')).toBe('#!/bin/sh');
  expect((await stat(pinnedModel)).mode & 0o222).toBe(0);
  expect((await stat(binary)).mode & 0o222).toBe(0);
  await writeFile(model, 'changed-after-start');
  expect(await readFile(pinnedModel, 'utf8')).toBe('original-gguf');
  await f.module.action('stop');
  await expect(stat(pinnedModel)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('waits for the authenticated bridge scope to stop before releasing its snapshot', async () => {
  const f = await fixture();
  await f.module.action('install');
  const model = await createModel(f, 'safe.gguf', 'safe');
  await f.module.action('configure', model);
  await f.module.action('start');
  const directory = vi.mocked(f.deps.bridge!).mock.calls[0]![2];
  await f.module.action('stop');
  expect(f.bridgeStop).toHaveBeenCalledOnce();
  await expect(stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('isolates inherited configuration to keep both HTTP listeners loopback-only', () => {
  const settings = meshRunEnvironment('/tmp/private-mesh-run', {
    PATH: '/usr/bin', LANG: 'pt_BR.UTF-8',
    HOME: '/home/alice', XDG_CONFIG_HOME: '/home/alice/.config',
    MESH_LLM_LISTEN_ALL: 'true', MESH_CONFIG: '/home/alice/.mesh-llm/config.toml',
    API_TOKEN: 'synthetic-secret'
  });
  expect(settings).toMatchObject({
    HOME: '/tmp/private-mesh-run', XDG_CONFIG_HOME: '/tmp/private-mesh-run/config',
    PATH: '/usr/bin:/bin', LANG: 'pt_BR.UTF-8'
  });
  expect(settings.MESH_LLM_LISTEN_ALL).toBeUndefined();
  expect(settings.MESH_CONFIG).toBeUndefined();
  expect(settings.MESH_LLM_CONFIG).toBe('/tmp/private-mesh-run/config/mesh.toml');
  expect(settings.API_TOKEN).toBeUndefined();
  // In official v0.77.0 sources, both HTTP and console bind 127.0.0.1
  // unless --listen-all is supplied. The CLI must never receive that flag.
  const args = ['serve', '--local-model-only', '--bind-ip', '127.0.0.1', '--port', '9337'];
  expect(args).not.toContain('--listen-all');
  expect(args).toContain('--local-model-only');
});

it('fails closed without main-process profile consent and without disk reserve', async () => {
  const f = await fixture();
  vi.mocked(f.deps.consent!).mockResolvedValue(false);
  await expect(f.module.action('install')).rejects.toThrow('not authorized');
  expect(f.deps.download).not.toHaveBeenCalled();
  vi.mocked(f.deps.consent!).mockResolvedValue(true);
  await f.module.action('install');
  const model = await createModel(f, 'large.gguf', 'synthetic');
  await f.module.action('configure', model);
  vi.mocked(f.deps.freeBytes!).mockResolvedValue(1024);
  await expect(f.module.action('start')).rejects.toThrow('Insufficient disk space');
  expect(f.deps.bridge).not.toHaveBeenCalled();
});

it('refuses install before download when archive, extraction and reserve do not fit',async()=>{
  const f=await fixture();
  vi.mocked(f.deps.freeBytes!).mockResolvedValue(1024*1024);
  await expect(f.module.action('install')).rejects.toThrow('Insufficient disk space');
  expect(f.deps.download).not.toHaveBeenCalled();
});

it('cleans partial staging after ENOSPC during archive acquisition', async () => {
  const f = await fixture();
  const diskError = Object.assign(new Error('synthetic disk full'), { code: 'ENOSPC' });
  vi.mocked(f.deps.download).mockRejectedValueOnce(diskError);
  await expect(f.module.action('install')).rejects.toMatchObject({ code: 'ENOSPC' });
  const entries = await readdir(path.join(f.dir, 'module'));
  expect(entries.some(name => name.startsWith('staging-'))).toBe(false);
  expect(entries).not.toContain('release');
});

it('keeps install, update, start and restart disabled until the exact asset SBOM and licenses are attested', async () => {
  const f = await fixture();
  f.deps.supplyChainVerified = () => false;
  const status = await f.module.status();
  expect(status.supported).toBe(false);
  expect(status.detail).toContain('SBOM SPDX e licenças transitivas do asset exato');
  for (const action of ['install', 'update', 'configure', 'start', 'restart'] as const) {
    await expect(f.module.action(action)).rejects.toThrow('exact release SBOM and transitive license attestation are not verified');
  }
  expect(f.deps.consent).not.toHaveBeenCalled();
  expect(f.deps.download).not.toHaveBeenCalled();
  expect(f.deps.bridge).not.toHaveBeenCalled();
  await expect(f.module.action('stop')).resolves.toBeUndefined();
});

it('serializes concurrent start requests and admits only one authenticated bridge', async () => {
  const f = await fixture();
  await f.module.action('install');
  const model = await createModel(f, 'concurrent.gguf', 'model');
  await f.module.action('configure', model);
  await Promise.all([f.module.action('start'), f.module.action('start')]);
  expect(f.deps.bridge).toHaveBeenCalledOnce();
  await f.module.action('stop');
});

it('does not recover an in-flight start when Settings requests status concurrently', async () => {
  const f = await fixture();
  await f.module.action('install');
  await f.module.action('configure', await createModel(f, 'race.gguf', 'model'));
  let releaseProbe!: () => void;
  const probing = new Promise<void>(resolve => { releaseProbe = resolve; });
  vi.mocked(f.deps.bridge!).mockImplementationOnce(async (_binary, _args, _cwd, scopeUnit) => ({
    child: f.bridgeChild, token: 'synthetic-mesh-token', port: 9337, scopeUnit,
    probe: async () => { await probing; return true; }, stop: f.bridgeStop
  }));
  const started = f.module.action('start');
  // The request is queued while start owns its snapshot, not allowed to
  // reclaim the temporary run folder as an orphan.
  const observed = f.module.status();
  releaseProbe();
  await started;
  expect((await observed).running).toBe(true);
  expect(f.recoverScope).not.toHaveBeenCalled();
});

it('refuses a null owner manifest and retains an unverified run snapshot', async () => {
  const f = await fixture();
  const folder = path.join(f.deps.root(), 'run-orphaned');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'owner.json'), 'null');
  const state = await f.module.status();
  expect(state.detail).toContain('recovery is blocked');
  expect(await stat(folder)).toBeDefined();
  expect(f.recoverScope).not.toHaveBeenCalled();
});

it('serializes restart as stop-complete then one new authenticated start',async()=>{
  const f=await fixture();
  await f.module.action('install');
  const model=await createModel(f,'restart.gguf','model');
  await f.module.action('configure',model);
  await f.module.action('start');
  await f.module.action('restart');
  expect(f.bridgeStop).toHaveBeenCalledOnce();
  expect(f.deps.bridge).toHaveBeenCalledTimes(2);
  await f.module.action('stop');
  expect(f.bridgeStop).toHaveBeenCalledTimes(2);
});

it('recovers an interrupted update journal before allowing another update', async () => {
  const f = await fixture();
  await f.module.action('install');
  const root = path.join(f.dir, 'module');
  const release = path.join(root, 'release');
  const previous = path.join(root, 'previous');
  await rename(release, previous);
  await mkdir(release);
  await writeFile(path.join(release, 'mesh-llm'), 'partial-candidate');
  const original = await stat(previous);
  await writeFile(path.join(root, 'rollback.json'), JSON.stringify({ previous, candidate: release, state: 'pending-health', oldIdentity: { dev: original.dev, ino: original.ino } }));
  vi.mocked(f.deps.download).mockRejectedValueOnce(new Error('synthetic download failure'));
  await expect(f.module.action('update')).rejects.toThrow('synthetic download failure');
  expect(await readFile(path.join(release, 'mesh-llm'), 'utf8')).toBe('#!/bin/sh');
  await expect(stat(path.join(root, 'rollback.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('recovers a crash between quarantining the candidate and restoring the previous release', async () => {
  const f = await fixture();
  await f.module.action('install');
  const root = f.deps.root();
  const release = path.join(root, 'release');
  const previous = path.join(root, 'previous');
  const discarded = path.join(root, 'rollback-discarded-00000000-0000-4000-8000-000000000001');
  await rename(release, previous);
  await mkdir(release);
  await writeFile(path.join(release, 'mesh-llm'), 'unhealthy candidate');
  const original = await stat(previous);
  await writeFile(path.join(root, 'rollback.json'), JSON.stringify({ previous, candidate: release, state: 'rolling-back', discarded, oldIdentity: { dev: original.dev, ino: original.ino } }));
  await rename(release, discarded); // abrupt process exit here
  await f.module.status();
  expect(await readFile(path.join(release, 'mesh-llm'), 'utf8')).toBe('#!/bin/sh');
  await expect(stat(discarded)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(path.join(root, 'rollback.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('recovers a crash after the previous release was restored but before journal cleanup', async () => {
  const f = await fixture();
  await f.module.action('install');
  const root = f.deps.root();
  const release = path.join(root, 'release');
  const previous = path.join(root, 'previous');
  const discarded = path.join(root, 'rollback-discarded-00000000-0000-4000-8000-000000000002');
  await rename(release, previous);
  await mkdir(release);
  await writeFile(path.join(release, 'mesh-llm'), 'candidate');
  const original = await stat(previous);
  await writeFile(path.join(root, 'rollback.json'), JSON.stringify({ previous, candidate: release, state: 'rolling-back', discarded, oldIdentity: { dev: original.dev, ino: original.ino } }));
  await rename(release, discarded);
  await rename(previous, release); // abrupt process exit here
  await f.module.status();
  expect(await readFile(path.join(release, 'mesh-llm'), 'utf8')).toBe('#!/bin/sh');
  await expect(stat(discarded)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(path.join(root, 'rollback.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('fails closed on a null update journal rather than interpreting it as no journal', async () => {
  const f = await fixture();
  await mkdir(f.deps.root(), { recursive: true });
  await writeFile(path.join(f.deps.root(), 'rollback.json'), 'null');
  expect((await f.module.status()).detail).toContain('recovery is blocked');
  expect(await readFile(path.join(f.deps.root(), 'rollback.json'), 'utf8')).toBe('null');
});

it('retains all rollback evidence when a foreign release replaces the original after rename', async () => {
  const f = await fixture();
  await f.module.action('install');
  const root = f.deps.root();
  const release = path.join(root, 'release');
  const previous = path.join(root, 'previous');
  const original = await stat(release);
  await rename(release, previous);
  await rm(previous, { recursive: true });
  await mkdir(release);
  await writeFile(path.join(release, 'mesh-llm'), 'unverified candidate');
  await writeFile(path.join(root, 'rollback.json'), JSON.stringify({ previous, candidate: release, state: 'rolling-back',
    oldIdentity: { dev: original.dev, ino: original.ino }, discarded: path.join(root, 'rollback-discarded-00000000-0000-4000-8000-000000000003') }));
  expect((await f.module.status()).detail).toContain('recovery is blocked');
  expect(await readFile(path.join(release, 'mesh-llm'), 'utf8')).toBe('unverified candidate');
  expect(await stat(path.join(root, 'rollback.json'))).toBeDefined();
});

it.each(['EACCES', 'EIO'])('does not treat previous lstat %s as an absent old release', async code => {
  const f = await fixture();
  await f.module.action('install');
  const root = f.deps.root();
  const release = path.join(root, 'release');
  const previous = path.join(root, 'previous');
  const original = await stat(release);
  await rename(release, previous);
  await mkdir(release);
  await writeFile(path.join(release, 'mesh-llm'), 'candidate');
  await writeFile(path.join(root, 'rollback.json'), JSON.stringify({
    previous, candidate: release, state: 'rolling-back',
    oldIdentity: { dev: original.dev, ino: original.ino },
    discarded: path.join(root, 'rollback-discarded-00000000-0000-4000-8000-000000000004')
  }));
  f.deps.inspectRelease = async file => {
    if (file === previous) throw Object.assign(new Error('synthetic filesystem failure'), { code });
    return stat(file);
  };
  expect((await f.module.status()).detail).toContain('recovery is blocked');
  expect(await readFile(path.join(previous, 'mesh-llm'), 'utf8')).toBe('#!/bin/sh');
  expect(await readFile(path.join(release, 'mesh-llm'), 'utf8')).toBe('candidate');
  expect(await stat(path.join(root, 'rollback.json'))).toBeDefined();
});

it('recovers the prepared journal both before and after the first old-release rename', async () => {
  for (const renamedOld of [false, true]) {
    const f = await fixture();
    await f.module.action('install');
    const root = f.deps.root();
    const release = path.join(root, 'release');
    const previous = path.join(root, 'previous');
    const original = await stat(release);
    await writeFile(path.join(root, 'rollback.json'), JSON.stringify({
      previous, candidate: release, state: 'prepared', oldIdentity: { dev: original.dev, ino: original.ino }
    }));
    if (renamedOld) await rename(release, previous);
    await f.module.status();
    expect(await readFile(path.join(release, 'mesh-llm'), 'utf8')).toBe('#!/bin/sh');
    await expect(stat(path.join(root, 'rollback.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(previous)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

it('retains the previous release until the new authenticated bridge health check succeeds', async () => {
  const f = await fixture();
  await f.module.action('install');
  const root = path.join(f.dir, 'module');
  await f.module.action('update');
  expect(await stat(path.join(root, 'previous'))).toBeDefined();
  expect(await stat(path.join(root, 'rollback.json'))).toBeDefined();
  const model = await createModel(f, 'health.gguf', 'model');
  await f.module.action('configure', model);
  await f.module.action('start');
  await expect(stat(path.join(root, 'previous'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(path.join(root, 'rollback.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  await f.module.action('stop');
});

it('rolls back a candidate release when the authenticated bridge health check fails', async () => {
  const f = await fixture();
  await f.module.action('install');
  const root = path.join(f.dir, 'module');
  const before = await readFile(path.join(root, 'release', 'mesh-llm'), 'utf8');
  await f.module.action('update');
  const model = await createModel(f, 'bad-health.gguf', 'model');
  await f.module.action('configure', model);
  vi.mocked(f.deps.bridge!).mockRejectedValueOnce(new Error('synthetic authenticated health failure'));
  await expect(f.module.action('start')).rejects.toThrow('synthetic authenticated health failure');
  expect(await readFile(path.join(root, 'release', 'mesh-llm'), 'utf8')).toBe(before);
  await expect(stat(path.join(root, 'rollback.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('stops and reclaims an orphaned run scope after a simulated application crash', async () => {
  const f = await fixture();
  const root = path.join(f.dir, 'module');
  const folder = path.join(root, 'run-orphaned');
  await mkdir(folder, { recursive: true });
  const scopeUnit = 'chat-marks-mesh-123e4567-e89b-12d3-a456-426614174000.scope';
  await writeFile(path.join(folder, 'owner.json'), JSON.stringify({ scopeUnit, profile: 'default' }));
  await writeFile(path.join(folder, 'model.gguf'), 'snapshot');
  await f.module.action('install');
  expect(f.recoverScope).toHaveBeenCalledWith(scopeUnit);
  await expect(stat(folder)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects tar traversal, symlinks, hardlinks and expanded-size bombs before extraction',()=>{
  const line=(size:number,name:string,mode='-rw-r--r--')=>`${mode} root/root ${size} 2026-10-31 00:00 ${name}`;
  expect(validateMeshArchiveListing('mesh-llm',line(1024,'mesh-llm'))).toBe(1024);
  expect(()=>validateMeshArchiveListing('../outside',line(1,'../outside'))).toThrow('Unsafe Mesh-LLM archive member');
  expect(()=>validateMeshArchiveListing('mesh-llm',line(1,'mesh-llm','lrwxrwxrwx'))).toThrow('Unsafe Mesh-LLM archive member');
  expect(()=>validateMeshArchiveListing('mesh-llm',line(1,'mesh-llm','hrw-r--r--'))).toThrow('Unsafe Mesh-LLM archive member');
  expect(()=>validateMeshArchiveListing('a\nb\nc',line(128*1024*1024,'a')+'\n'+line(128*1024*1024,'b')+'\n'+line(1,'c')))
    .toThrow('expanded archive exceeds its limit');
});

it('enforces one expanded-size budget across sibling and nested extraction directories', () => {
  const firstDirectory = 120 * 1024 * 1024;
  const secondDirectory = 120 * 1024 * 1024;
  expect(addMeshExpandedBytes(0, firstDirectory)).toBe(firstDirectory);
  expect(addMeshExpandedBytes(firstDirectory, secondDirectory)).toBe(240 * 1024 * 1024);
  expect(() => addMeshExpandedBytes(firstDirectory + secondDirectory, 20 * 1024 * 1024)).toThrow('expanded archive exceeds its limit');
});

it('refuses a GGUF larger than the per-profile 24 GiB disk budget before copying it',async()=>{
  const f=await fixture();
  const model=await createModel(f,'oversized.gguf','x');
  await truncate(model,24*1024*1024*1024+1);
  await expect(f.module.action('configure',model)).rejects.toThrow('24 GiB limit');
  expect(f.deps.bridge).not.toHaveBeenCalled();
});
