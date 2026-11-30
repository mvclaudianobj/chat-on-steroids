import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import net from 'node:net';
import { CLAUDE_MEM_PRIVACY_ENV, claudeMemHealth, activateClaudeMemWorker, claudeMemWorkerLauncherFailed,
  managedClaudeMemWorkerEnvironment, persistClaudeMemTelemetryOptOut, readClaudeMemWorkerPid, runManagedClaudeMemCliCommand,
  packagedClaudeMemOptions, spawnManagedClaudeMemWorker, verifyClaudeMemPackage, verifyPinnedAsset } from '../src/main/brain/claude-mem-worker.js';

async function ephemeralPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture port unavailable');
  const port = address.port;
  await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  return port;
}

describe('claude-mem worker fail-closed boundary', () => {
  it('persists a private, disabled upstream telemetry config in app-owned runtime data', async () => {
    const root = await mkdtemp(join(tmpdir(), 'marks-brain-telemetry-'));
    try {
      const dataDir = join(root, 'runtime');
      await persistClaudeMemTelemetryOptOut(dataDir);
      expect(JSON.parse(await readFile(join(dataDir, 'telemetry.json'), 'utf8'))).toEqual({ enabled: false });
      expect((await stat(dataDir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(dataDir, 'telemetry.json'))).mode & 0o777).toBe(0o600);
      expect(await readFile(join(dataDir, 'teambrain-discovery-notice.marker'), 'utf8')).toBe('disabled by Chat Marks\n');
      expect((await stat(join(dataDir, 'teambrain-discovery-notice.marker'))).mode & 0o777).toBe(0o600);
      // Concurrent activation writes publish complete JSON, never a partial config.
      await Promise.all(Array.from({ length: 4 }, () => persistClaudeMemTelemetryOptOut(dataDir)));
      expect(JSON.parse(await readFile(join(dataDir, 'telemetry.json'), 'utf8'))).toEqual({ enabled: false });
      expect(CLAUDE_MEM_PRIVACY_ENV).toMatchObject({ DO_NOT_TRACK: '1', CLAUDE_MEM_TELEMETRY: '0', CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false' });
      const env = managedClaudeMemWorkerEnvironment({ dataDir, port: 37777, observerPort: 37778,
        observerToken: 'fixture-token', providerEnvironment: { CLAUDE_MEM_PROVIDER: 'openai-compatible' } });
      expect(env).toMatchObject({ DO_NOT_TRACK: '1', CLAUDE_MEM_TELEMETRY: '0', CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false',
        CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: 'http://127.0.0.1:37778/v1' });
      const request = vi.fn();
      // Simulate the pinned upstream telemetry gate with a mocked transport; no network is opened.
      if (env.DO_NOT_TRACK !== '1' || env.CLAUDE_MEM_TELEMETRY !== '0') request('https://eu.i.posthog.com/decide');
      expect(request).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  const packagedRuntime = join(process.cwd(), 'resources/packaging/claude-mem/linux/x64');
  it.skipIf(process.platform !== 'linux' || process.arch !== 'x64' ||
    !existsSync(join(packagedRuntime, 'bun')) || !existsSync(join(packagedRuntime, 'plugin/scripts/worker-service.cjs')))(
    'blocks and records real upstream worker egress attempts inside a no-network namespace', async () => {
    const bwrap = '/usr/bin/bwrap';
    // Linux x64 packages include the upstream worker. Fail closed if isolation tooling is
    // missing; silently skipping would reduce this to a mock-only privacy regression.
    await access(bwrap);
    const root = await mkdtemp(join(tmpdir(), 'marks-brain-egress-'));
    try {
      const packageRoot = join(process.cwd(), 'resources/packaging/claude-mem/linux/x64');
      const bun = join(packageRoot, 'bun');
      const worker = join(packageRoot, 'plugin/scripts/worker-service.cjs');
      const home = join(root, 'home');
      const dataDir = join(root, 'runtime');
      const traceFile = join(root, 'network-connects.log');
      const workerPort = await ephemeralPort();
      const observerPort = await ephemeralPort();
      await mkdir(home, { recursive: true, mode: 0o700 });
      await persistClaudeMemTelemetryOptOut(dataDir);
      const harness = join(root, 'egress-harness.cjs');
      await writeFile(harness, `
const net = require('node:net');
const { spawn } = require('node:child_process');
const requests = [];
const run = (command, args, env, input = '', timeoutMs = 10000) => new Promise(resolve => {
  const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', done = false;
  const timer = setTimeout(() => { if (!done) { done = true; child.kill('SIGKILL'); resolve({ code: null, timeout: true, stdout, stderr }); } }, timeoutMs);
  child.stdout.on('data', chunk => stdout += chunk.toString()); child.stderr.on('data', chunk => stderr += chunk.toString());
  child.on('error', error => { if (!done) { done = true; clearTimeout(timer); resolve({ code: null, error: error.message, stdout, stderr }); } });
  child.on('exit', code => { if (!done) { done = true; clearTimeout(timer); resolve({ code, stdout, stderr }); } });
  child.stdin.end(input);
});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const proxy = net.createServer(socket => {
  socket.on('error', () => {}); let header = '', recorded = false;
  socket.on('data', chunk => { if (recorded) return; header += chunk.toString(); if (!header.includes('\\r\\n\\r\\n')) return;
    recorded = true; requests.push(header.split('\\r\\n')[0]);
    socket.end('HTTP/1.1 502 blocked by fixture\\r\\nContent-Length: 0\\r\\n\\r\\n');
  });
});
proxy.listen(0, '127.0.0.1', async () => {
  const port = proxy.address().port;
  const data = ${JSON.stringify(dataDir)};
  const env = { PATH: '/usr/bin:/bin', HOME: ${JSON.stringify(home)}, XDG_CONFIG_HOME: data + '/.config',
    CLAUDE_CONFIG_DIR: data + '/.claude', CLAUDE_MEM_DATA_DIR: data,
    CLAUDE_MEM_WORKER_HOST: '127.0.0.1', CLAUDE_MEM_WORKER_PORT: ${workerPort},
    CLAUDE_MEM_PROVIDER: 'openai-compatible', CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: 'http://127.0.0.1:${observerPort}/v1',
    CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'fixture-token', CLAUDE_MEM_ONLINE_OPTIN: 'false',
    CLAUDE_MEM_MANAGED: 'true', CLAUDE_MEM_WORKER_AUTOSTART: 'true', CLAUDE_MEM_DISABLE_AUTO_UPDATE: 'true',
    CLAUDE_MEM_CHROMA_ENABLED: 'false', CLAUDE_MEM_TELEMETRY: '0', DO_NOT_TRACK: '1',
    CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false', CLAUDE_MEM_PRO_PLAN: 'trial',
    HTTP_PROXY: 'http://127.0.0.1:' + port, HTTPS_PROXY: 'http://127.0.0.1:' + port,
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
  const bun = ${JSON.stringify(bun)}, worker = ${JSON.stringify(worker)};
  try {
    const probe = await run(bun, ['-e', \"fetch('https://probe.example').catch(() => {})\"], env);
    await run(bun, [worker, 'start'], env, '', 12000);
    let health = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      try { const response = await fetch('http://127.0.0.1:${workerPort}/api/health'); const value = await response.json();
        health = value.status === 'ok' && value.managed === true && value.initialized === true; if (health) break;
      } catch {} await delay(250);
    }
    const outputs = {};
    for (const cli of ['claude-code', 'codex']) {
      outputs[cli] = await run(bun, [worker, 'hook', cli, 'context'], env,
        JSON.stringify({ session_id: 'isolated-test-session', cwd: data }), 10000);
    }
    const stop = await run(bun, [worker, 'stop'], env, '', 8000);
    console.log(JSON.stringify({ probe, health, outputs, stop, requests }));
  } catch (error) { console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error), requests })); }
  finally { proxy.close(); }
});
`);
      const args = ['--unshare-net', '--unshare-pid', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
        '--bind', root, root, '--chdir', root, '--setenv', 'HOME', home, '--', process.execPath, harness];
      await access('/usr/bin/strace');
      const isolated = spawnSync('/usr/bin/strace', ['-f', '-e', 'trace=connect,sendto,sendmsg', '-s', '160', '-o', traceFile, bwrap, ...args],
        { encoding: 'utf8', timeout: 35000, maxBuffer: 2 * 1024 * 1024 });
      expect(isolated.error, isolated.stderr).toBeUndefined();
      expect(isolated.status, isolated.stderr).toBe(0);
      const result = JSON.parse(isolated.stdout.trim()) as {
        health: boolean; requests: string[]; outputs: Record<string, { stdout: string; code: number | null }>;
        probe: { code: number | null }; stop: { code: number | null };
      };
      expect(result.probe.code).toBe(0);
      expect(result.requests).toContain('CONNECT probe.example:443 HTTP/1.1');
      expect(result.health).toBe(true);
      expect(result.stop.code).toBe(0);
      // The actual Bun worker and CLI hook transports ran. The only observed external
      // destination is the intentional probe, captured and denied by the fixture proxy.
      expect(result.requests).toEqual(['CONNECT probe.example:443 HTTP/1.1']);
      const connectTrace = await readFile(traceFile, 'utf8');
      const ipv4Targets = [...connectTrace.matchAll(/sin_addr=inet_addr\("([^\"]+)"\)/g)].map(match => match[1] ?? '');
      const ipv6Targets = [...connectTrace.matchAll(/sin6_addr=inet_pton\(AF_INET6, "([^\"]+)"\)/g)].map(match => match[1] ?? '');
      expect(ipv4Targets.length + ipv6Targets.length).toBeGreaterThan(0);
      expect(ipv4Targets.every(address => address.startsWith('127.'))).toBe(true);
      expect(ipv6Targets.every(address => address === '::1')).toBe(true);
      for (const output of Object.values(result.outputs)) {
        expect(output.code).toBe(0);
        expect(output.stdout).not.toMatch(/cmem\.ai|TeamBrain|free trial|\btrial\b/i);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 40000);
  it('verifies exact pinned bytes and rejects corrupted or foreign assets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'marks-brain-pin-'));
    try {
      const path = join(root, 'worker.cjs');
      await writeFile(path, 'safe test fixture');
      const sha256 = createHash('sha256').update('safe test fixture').digest('hex');
      await expect(verifyPinnedAsset({ path, sha256, version: '1.2.3' }, root)).resolves.toBeUndefined();
      await expect(verifyPinnedAsset({ path, sha256, version: '1.2.3', executable: true }, root)).rejects.toThrow(/Invalid/);
      await expect(verifyPinnedAsset({ path, sha256: '0'.repeat(64), version: '1.2.3' }, root)).rejects.toThrow(/checksum/);
      await expect(verifyPinnedAsset({ path, sha256, version: 'latest' }, root)).rejects.toThrow(/Unpinned/);
      await expect(verifyPinnedAsset({ path: '/etc/hosts', sha256, version: '1.2.3' }, root)).rejects.toThrow(/outside package/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('validates every staged runtime asset against its manifest and fails on tampering', async () => {
    const root = await mkdtemp(join(tmpdir(), 'marks-brain-manifest-'));
    try {
      await mkdir(join(root, 'plugin', 'modes'), { recursive: true });
      await mkdir(join(root, 'plugin', 'scripts'), { recursive: true });
      const contents = {
        bun: 'fixture bun executable',
        'plugin/scripts/worker-service.cjs': 'fixture worker script',
        'plugin/modes/code.json': 'pinned upstream runtime mode'
      };
      for (const [relative, content] of Object.entries(contents)) await writeFile(join(root, relative), content);
      await chmod(join(root, 'bun'), 0o700);
      const files = Object.fromEntries(Object.entries(contents).map(([relative, content]) =>
        [relative, createHash('sha256').update(content).digest('hex')]));
      const pins = { claudeMemVersion: '16.1.3', bunVersion: '1.4.5',
        bunSha256: String(files.bun), workerSha256: String(files['plugin/scripts/worker-service.cjs']) };
      await writeFile(join(root, 'manifest.json'), JSON.stringify({ schema: 1, claudeMem: pins.claudeMemVersion,
        bun: pins.bunVersion, sha256: { bun: pins.bunSha256, worker: pins.workerSha256 }, files }));
      await expect(verifyClaudeMemPackage(root, pins)).resolves.toBeUndefined();
      await writeFile(join(root, 'plugin/modes/unlisted.json'), 'not in manifest');
      await expect(verifyClaudeMemPackage(root, pins)).rejects.toThrow(/unmanifested/);
      await rm(join(root, 'plugin/modes/unlisted.json'));
      await writeFile(join(root, 'plugin/modes/code.json'), 'changed');
      await expect(verifyClaudeMemPackage(root, pins)).rejects.toThrow(/checksum/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
  it('refuses startup without opt-in or provider, before any spawn or file access', async () => {
    const base = { bun: { path: '/absent/bun', sha256: '0'.repeat(64), version: '1.2.3' },
      worker: { path: '/absent/worker', sha256: '0'.repeat(64), version: '1.2.3' },
      packageRoot: '/absent', dataDir: '/tmp/brain-fixture', port: 37750 };
    await expect(activateClaudeMemWorker({ ...base, enabled: false, observerReady: true })).rejects.toThrow(/opt-in/);
    await expect(activateClaudeMemWorker({ ...base, enabled: true, observerReady: false })).rejects.toThrow(/observer/);
    await expect(activateClaudeMemWorker({ ...base, enabled: true, observerReady: true, port: 8701 })).rejects.toThrow(/port/);
  });
  it('never probes the forbidden port', async () => {
    await expect(claudeMemHealth(8701, { dataDir: '/fixture/data', bunPath: '/fixture/bun', workerPath: '/fixture/worker' })).resolves.toBe(false);
  });
  it('binds health to the private PID file and the exact Bun worker process identity', async () => {
    const root = await mkdtemp(join(tmpdir(), 'marks-brain-health-'));
    const dataDir = join(root, 'data');
    const bunPath = join(root, 'bun');
    const workerPath = join(root, 'worker-service.cjs');
    try {
      await mkdir(dataDir, { mode: 0o700 });
      await writeFile(bunPath, 'fixture bun');
      await writeFile(workerPath, 'fixture worker');
      await writeFile(join(dataDir, 'worker.pid'), JSON.stringify({ pid: 4321, startedAt: new Date().toISOString() }), { mode: 0o600 });
      const expected = { dataDir, bunPath, workerPath };
      const processProof = async (_pid: number) => ({ uid: typeof process.getuid === 'function' ? process.getuid() : 0,
        executable: bunPath, startTime: 'fixture-start-1', args: [bunPath, workerPath, '--daemon'], env: [
          `CLAUDE_MEM_DATA_DIR=${dataDir}`, 'CLAUDE_MEM_WORKER_PORT=37778', 'CLAUDE_MEM_MANAGED=true', `HOME=${dataDir}`
        ] });
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        status: 'ok', version: '16.1.3', managed: true, initialized: true, mcpReady: true, pid: 4321
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      expect(await readClaudeMemWorkerPid(dataDir)).toBe(4321);
      for (const unsafeMode of [0o644, 0o664]) {
        await chmod(join(dataDir, 'worker.pid'), unsafeMode);
        expect((await stat(join(dataDir, 'worker.pid'))).mode & 0o777).toBe(unsafeMode);
        expect(await readClaudeMemWorkerPid(dataDir)).toBe(4321);
        expect((await stat(join(dataDir, 'worker.pid'))).mode & 0o777).toBe(0o600);
      }
      await expect(claudeMemHealth(37778, expected, processProof)).resolves.toBe(true);
      await expect(claudeMemHealth(37778, expected, async () => ({ ...(await processProof(4321)), args: [bunPath, workerPath] })))
        .resolves.toBe(false);
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        status: 'ok', version: '16.1.3', managed: true, initialized: true, mcpReady: true, pid: 4322
      }), { status: 200, headers: { 'content-type': 'application/json' } })));
      await expect(claudeMemHealth(37778, expected, processProof)).resolves.toBe(false);
    } finally { vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform !== 'linux' || !process.env.CLAUDE_MEM_PACKAGE_ROOT)(
    'starts the packaged Bun worker and accepts its real PID file and process identity', async () => {
      const packageRoot = resolve(process.env.CLAUDE_MEM_PACKAGE_ROOT!);
      const root = await mkdtemp(join(tmpdir(), 'marks-brain-real-worker-'));
      const dataDir = join(root, 'home');
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const port = await ephemeralPort();
      let running: Awaited<ReturnType<typeof activateClaudeMemWorker>> | undefined;
      try {
        const options = packagedClaudeMemOptions(packageRoot, dataDir, port, true, {
          provider: 'chatmarks', model: '', consentFor: null
        });
        const previousUmask = process.umask(0o002);
        try { running = await activateClaudeMemWorker(options); }
        finally { process.umask(previousUmask); }
        let rawPidMode: number | null = null;
        for (let attempt = 0; attempt < 40; attempt++) {
          try { rawPidMode = (await stat(join(dataDir, 'worker.pid'))).mode & 0o777; break; }
          catch { await new Promise(resolveDelay => setTimeout(resolveDelay, 100)); }
        }
        // The release reproduction runs with umask 0002: the pinned upstream
        // worker writes 0664, which the app must safely normalize to 0600.
        expect(rawPidMode).toBe(0o664);
        let healthy = false;
        for (let attempt = 0; attempt < 60; attempt++) {
          healthy = await claudeMemHealth(port, { dataDir, bunPath: options.bun.path, workerPath: options.worker.path });
          if (healthy) break;
          await new Promise(resolveDelay => setTimeout(resolveDelay, 250));
        }
        expect(healthy).toBe(true);
        const pid = await readClaudeMemWorkerPid(dataDir);
        expect(pid).not.toBeNull();
        expect((await stat(join(dataDir, 'worker.pid'))).mode & 0o777).toBe(0o600);
      } finally {
        await running?.stop();
        await rm(root, { recursive: true, force: true });
      }
    }
  );
  it('waits for asynchronous spawn proof and never leaves output pipes unread', async () => {
    const child = new EventEmitter() as ChildProcess;
    let capturedOptions: SpawnOptions | undefined;
    const spawnProcess = vi.fn((_command: string, _args: string[], options: SpawnOptions) => {
      capturedOptions = options;
      queueMicrotask(() => child.emit('spawn'));
      return child;
    });
    await expect(spawnManagedClaudeMemWorker('/fixture/bun', ['/fixture/worker', 'start'], {}, spawnProcess as never))
      .resolves.toBe(child);
    expect(capturedOptions?.stdio).toBe('ignore');
  });
  it('rejects asynchronous spawn errors without exposing their text in logs', async () => {
    const child = new EventEmitter() as ChildProcess;
    const spawnProcess = vi.fn(() => {
      queueMicrotask(() => child.emit('error', new Error('/private/path/bun: EACCES')));
      return child;
    });
    await expect(spawnManagedClaudeMemWorker('/fixture/bun', ['/fixture/worker', 'start'], {}, spawnProcess as never))
      .rejects.toThrow('claude-mem worker spawn failed');
  });
  it('records launcher failures that happen after spawn without treating a successful daemonizing exit as failure', async () => {
    const successful = new EventEmitter() as ChildProcess;
    const successSpawn = vi.fn(() => { queueMicrotask(() => successful.emit('spawn')); return successful; });
    const started = await spawnManagedClaudeMemWorker('/fixture/bun', ['/fixture/worker', 'start'], {}, successSpawn as never);
    successful.emit('close', 0, null);
    expect(claudeMemWorkerLauncherFailed(started)).toBe(false);

    const failed = new EventEmitter() as ChildProcess;
    const failedSpawn = vi.fn(() => { queueMicrotask(() => failed.emit('spawn')); return failed; });
    const failedChild = await spawnManagedClaudeMemWorker('/fixture/bun', ['/fixture/worker', 'start'], {}, failedSpawn as never);
    failed.emit('close', 1, null);
    expect(claudeMemWorkerLauncherFailed(failedChild)).toBe(true);
  });
  it('requires a successful stop CLI close and forces stdio to ignore', async () => {
    const successful = new EventEmitter() as ChildProcess;
    let capturedOptions: SpawnOptions | undefined;
    const successSpawn = vi.fn((_command: string, _args: string[], options: SpawnOptions) => {
      capturedOptions = options;
      queueMicrotask(() => successful.emit('close', 0, null));
      return successful;
    });
    await expect(runManagedClaudeMemCliCommand('/fixture/bun', ['/fixture/worker', 'stop'], {}, successSpawn as never))
      .resolves.toBeUndefined();
    expect(capturedOptions?.stdio).toBe('ignore');

    const failed = new EventEmitter() as ChildProcess;
    const failedSpawn = vi.fn(() => { queueMicrotask(() => failed.emit('close', 2, null)); return failed; });
    await expect(runManagedClaudeMemCliCommand('/fixture/bun', ['/fixture/worker', 'stop'], {}, failedSpawn as never))
      .rejects.toThrow(/unsuccessfully/);
  });
});
