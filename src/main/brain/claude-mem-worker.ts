/**
 * Optional claude-mem worker boundary. No downloads, CLI configuration writes or
 * process startup happen at import time. The caller must explicitly opt in.
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { constants, createReadStream, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import { startClaudeMemObserver, type ChatmarksObserver } from './claude-mem-observer.js';
import type { ClaudeMemObserverSettings } from '../../shared/brain.js';
import { assertClaudeMemObserverAllowed, claudeMemObserverEnvironment, claudeMemObserverKey } from './claude-mem-provider.js';
import { logWarn } from '../logger.js';

export type ClaudeMemObserver = 'chatmarks' | 'gemini' | 'openrouter' | 'anthropic';
export interface ClaudeMemPinnedAsset { path: string; sha256: string; version: string; executable?: boolean }
export interface ClaudeMemWorkerOptions {
  enabled: boolean;
  observer?: ClaudeMemObserver;
  observerSettings?: ClaudeMemObserverSettings;
  bun: ClaudeMemPinnedAsset;
  worker: ClaudeMemPinnedAsset;
  packageRoot: string;
  dataDir: string;
  port: number;
  /** Provider wiring is separate; worker may not silently use Claude/paid online service. */
  observerReady?: boolean;
}

const SHA256 = /^[a-f0-9]{64}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.-]+)?$/;
const PORT_MIN = 1024;
const PORT_MAX = 65535;
const CLAUDE_MEM_VERSION = '16.1.3';
const BUN_VERSION = '1.4.5';
const BUN_SHA256 = 'f05d28a3862f4b84395c7fa32480b835dd47482e80b7e7a49a115227f0c06083';
const WORKER_SHA256 = '16cfe9e0dc3347a0a88a8190e08d63d17a8501d3a348b1c3f475b61fca260898';
export interface ClaudeMemPackagePins {
  claudeMemVersion: string;
  bunVersion: string;
  bunSha256: string;
  workerSha256: string;
}
const DEFAULT_PACKAGE_PINS: ClaudeMemPackagePins = {
  claudeMemVersion: CLAUDE_MEM_VERSION, bunVersion: BUN_VERSION, bunSha256: BUN_SHA256, workerSha256: WORKER_SHA256
};

/** Keep upstream analytics and first-run marketing disabled in every managed process. */
export const CLAUDE_MEM_PRIVACY_ENV = {
  DO_NOT_TRACK: '1',
  CLAUDE_MEM_TELEMETRY: '0',
  CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false'
} as const;

export function managedClaudeMemWorkerEnvironment(input: {
  dataDir: string; port: number; observerPort: number; observerToken: string; providerEnvironment: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin', HOME: input.dataDir,
    XDG_CONFIG_HOME: resolve(input.dataDir, '.config'),
    CLAUDE_CONFIG_DIR: resolve(input.dataDir, '.claude'),
    CLAUDE_MEM_DATA_DIR: input.dataDir,
    ...input.providerEnvironment,
    CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: `http://127.0.0.1:${input.observerPort}/v1`,
    CLAUDE_MEM_OPENAI_COMPAT_API_KEY: input.observerToken,
    CLAUDE_MEM_ONLINE_OPTIN: 'false', CLAUDE_MEM_MANAGED: 'true',
    CLAUDE_MEM_WORKER_HOST: '127.0.0.1', CLAUDE_MEM_WORKER_PORT: String(input.port),
    CLAUDE_MEM_WORKER_AUTOSTART: 'true', CLAUDE_MEM_DISABLE_AUTO_UPDATE: 'true',
    CLAUDE_MEM_CHROMA_ENABLED: 'false', ...CLAUDE_MEM_PRIVACY_ENV
  };
}

/** Persist the upstream opt-out in app-owned runtime data before worker startup. */
export async function persistClaudeMemTelemetryOptOut(dataDir: string): Promise<void> {
  const directory = resolve(dataDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(directory);
  const ownerUid = typeof process.getuid === 'function' ? process.getuid() : directoryInfo.uid;
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() ||
      (directoryInfo.uid !== 0 && directoryInfo.uid !== ownerUid))
    throw new Error('claude-mem runtime data directory is not private app-owned data');
  await chmod(directory, 0o700);
  const writePrivateFile = async (name: string, content: string) => {
    const target = resolve(directory, name);
    try {
      const existing = await lstat(target);
      if (!existing.isFile() || existing.isSymbolicLink() || (existing.uid !== 0 && existing.uid !== ownerUid))
        throw new Error(`claude-mem runtime file is not private app-owned data: ${name}`);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const temporary = resolve(directory, `.${name}.${process.pid}.${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
    catch (error) { await handle.close(); await rm(temporary, { force: true }); throw error; }
    await handle.close();
    try {
      const fresh = await lstat(directory);
      if (!fresh.isDirectory() || fresh.isSymbolicLink() || (fresh.uid !== 0 && fresh.uid !== ownerUid))
        throw new Error('claude-mem runtime data directory changed during opt-out write');
      await rename(temporary, target);
      const directoryHandle = await open(directory, 'r');
      try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
    } finally { await rm(temporary, { force: true }); }
  };
  await writePrivateFile('telemetry.json', '{\n  "enabled": false\n}\n');
  // The upstream CLI has a separate one-time TeamBrain discovery message. Its own marker
  // suppresses that promotional context; create it before any managed hook can run.
  await writePrivateFile('teambrain-discovery-notice.marker', 'disabled by Chat Marks\n');
}

/** Requires all files within the audited immutable package root, never a system PATH bun. */
export async function verifyPinnedAsset(asset: ClaudeMemPinnedAsset, root: string): Promise<void> {
  if (!SHA256.test(asset.sha256) || !VERSION.test(asset.version)) throw new Error('Unpinned claude-mem asset');
  const base = await realpath(resolve(root));
  const requestedFile = resolve(asset.path);
  const requestedInfo = await lstat(requestedFile);
  if (!requestedInfo.isFile() || requestedInfo.isSymbolicLink()) throw new Error('Invalid claude-mem asset');
  const file = await realpath(requestedFile);
  if (!file.startsWith(base + sep)) throw new Error('claude-mem asset outside package');
  const info = await stat(file);
  if (!info.isFile() || info.size <= 0 || info.size > 256 * 1024 * 1024 || (asset.executable && (info.mode & 0o111) === 0))
    throw new Error('Invalid claude-mem asset');
  const hash = createHash('sha256');
  await new Promise<void>((ok, fail) => {
    const stream = createReadStream(file);
    stream.on('data', part => hash.update(part));
    stream.once('error', fail);
    stream.once('end', ok);
  });
  if (hash.digest('hex') !== asset.sha256) throw new Error('claude-mem asset checksum mismatch');
}

/** Validate every staged upstream file against the build-time manifest before launching Bun. */
export async function verifyClaudeMemPackage(root: string, pins: ClaudeMemPackagePins = DEFAULT_PACKAGE_PINS): Promise<void> {
  const requestedRoot = resolve(root);
  const rootInfo = await lstat(requestedRoot);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('Invalid claude-mem package root');
  const base = await realpath(requestedRoot);
  const manifestPath = resolve(base, 'manifest.json');
  const manifestInfo = await lstat(manifestPath);
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || manifestInfo.size > 256 * 1024)
    throw new Error('Invalid claude-mem package manifest file');
  const manifestReal = await realpath(manifestPath);
  if (!manifestReal.startsWith(base + sep)) throw new Error('claude-mem manifest outside package');
  const manifest = JSON.parse(readFileSync(manifestReal, 'utf8')) as {
    schema?: unknown; claudeMem?: unknown; bun?: unknown; sha256?: { bun?: unknown; worker?: unknown }; files?: unknown
  };
  if (manifest.schema !== 1 || manifest.claudeMem !== pins.claudeMemVersion || manifest.bun !== pins.bunVersion ||
      manifest.sha256?.bun !== pins.bunSha256 || manifest.sha256?.worker !== pins.workerSha256 ||
      !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files))
    throw new Error('Invalid claude-mem package manifest');
  const files = manifest.files as Record<string, unknown>;
  if (files.bun !== pins.bunSha256 || files['plugin/scripts/worker-service.cjs'] !== pins.workerSha256)
    throw new Error('claude-mem package pins do not match the manifest');
  const entries = Object.entries(files);
  if (entries.length < 1 || entries.length > 1000) throw new Error('Invalid claude-mem package file count');
  const listed = new Set<string>();
  for (const [relative, expected] of entries) {
    if (typeof expected !== 'string' || !SHA256.test(expected) || !relative || relative.startsWith('/') || relative.includes('\\') ||
        relative.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid claude-mem package manifest entry');
    listed.add(relative);
    await verifyPinnedAsset({ path: resolve(base, relative), sha256: expected, version: pins.claudeMemVersion }, base);
  }
  // Reject files added after staging as well as symlinks and special files. The
  // manifest must describe the complete runtime tree, not merely selected files.
  const actual = new Set<string>();
  const walk = async (directory: string, prefix = ''): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (relative === 'manifest.json') continue;
      if (entry.isSymbolicLink()) throw new Error('claude-mem package contains a symlink');
      const filename = resolve(directory, entry.name);
      if (entry.isDirectory()) await walk(filename, relative);
      else if (entry.isFile()) actual.add(relative);
      else throw new Error('claude-mem package contains an unsupported file');
    }
  };
  await walk(base);
  if (actual.size !== listed.size || [...actual].some(relative => !listed.has(relative)))
    throw new Error('claude-mem package contains unmanifested files');
}

export async function readClaudeMemWorkerPid(dataDir: string): Promise<number | null> {
  const directory = resolve(dataDir);
  try {
    const directoryInfo = await lstat(directory);
    const ownerUid = typeof process.getuid === 'function' ? process.getuid() : directoryInfo.uid;
    // The directory is the security boundary: the upstream worker writes its PID
    // file with Bun's default 0664 mode, so keep the containing runtime directory
    // private and normalize that file before trusting its contents.
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || directoryInfo.uid !== ownerUid ||
        (directoryInfo.mode & 0o077) !== 0) return null;
    const filename = resolve(directory, 'worker.pid');
    const pathInfo = await lstat(filename);
    if (!pathInfo.isFile() || pathInfo.isSymbolicLink() || pathInfo.size > 4096 || pathInfo.uid !== directoryInfo.uid) return null;
    // Open without following symlinks where supported, then compare the opened
    // file to lstat's identity so a replacement cannot redirect chmod/read.
    const handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let value: unknown;
    try {
      let info = await handle.stat();
      if (!info.isFile() || info.size > 4096 || info.uid !== directoryInfo.uid ||
          info.dev !== pathInfo.dev || info.ino !== pathInfo.ino) return null;
      if ((info.mode & 0o077) !== 0) {
        // Upstream creates worker.pid as 0664 in some environments. The private
        // 0700 data directory limits reachability; normalize through this fd and
        // verify its identity/mode again before reading from the same file handle.
        await handle.chmod(0o600);
        info = await handle.stat();
      }
      if (!info.isFile() || info.size > 4096 || info.uid !== directoryInfo.uid ||
          info.dev !== pathInfo.dev || info.ino !== pathInfo.ino || (info.mode & 0o077) !== 0) return null;
      value = JSON.parse(await handle.readFile('utf8')) as unknown;
    } finally { await handle.close(); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    if (!Number.isSafeInteger(row.pid) || Number(row.pid) <= 1 || typeof row.startedAt !== 'string' ||
        !Number.isFinite(Date.parse(row.startedAt))) return null;
    return Number(row.pid);
  } catch { return null; }
}

export interface ClaudeMemHealthExpectation { dataDir: string; bunPath: string; workerPath: string }
export interface ClaudeMemProcessProof { uid: number; executable: string; startTime: string; args: string[]; env: string[] }
export type ClaudeMemProcessInspector = (pid: number) => Promise<ClaudeMemProcessProof | null>;

async function inspectLinuxProcess(pid: number): Promise<ClaudeMemProcessProof | null> {
  if (process.platform !== 'linux') return null;
  try {
    const proc = `/proc/${pid}`;
    const [info, executable, statText, cmdline, environment] = await Promise.all([
      stat(proc), realpath(`${proc}/exe`), readFile(`${proc}/stat`, 'utf8'), readFile(`${proc}/cmdline`), readFile(`${proc}/environ`)
    ]);
    const close = statText.lastIndexOf(')');
    if (close < 0) return null;
    const fields = statText.slice(close + 2).trim().split(/\s+/);
    const startTime = fields[19] ?? '';
    if (!startTime) return null;
    return {
      uid: info.uid,
      executable,
      startTime,
      args: cmdline.toString('utf8').split('\0').filter(Boolean),
      env: environment.toString('utf8').split('\0').filter(Boolean)
    };
  } catch { return null; }
}

export async function claudeMemHealth(
  port: number, expected: ClaudeMemHealthExpectation, inspectProcess: ClaudeMemProcessInspector = inspectLinuxProcess
): Promise<boolean> {
  if (!Number.isInteger(port) || port < PORT_MIN || port > PORT_MAX || port === 8701 ||
      !expected || !isAbsolute(expected.dataDir) || !isAbsolute(expected.bunPath) || !isAbsolute(expected.workerPath)) return false;
  try {
    const expectedPid = await readClaudeMemWorkerPid(expected.dataDir);
    if (expectedPid === null) return false;
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(1200)
    });
    if (!response.ok) { await response.body?.cancel(); return false; }
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    const health = body as Record<string, unknown>;
    if (health.status !== 'ok' || health.version !== CLAUDE_MEM_VERSION || health.managed !== true ||
        health.initialized !== true || health.mcpReady !== true || health.pid !== expectedPid) return false;
    const identity = await inspectProcess(expectedPid);
    if (!identity || !identity.startTime || identity.uid !== (typeof process.getuid === 'function' ? process.getuid() : identity.uid)) return false;
    const [bunPath, workerPath] = await Promise.all([realpath(resolve(expected.bunPath)), realpath(resolve(expected.workerPath))]);
    const dataDir = resolve(expected.dataDir);
    return identity.executable === bunPath && identity.args.includes(workerPath) && identity.args.includes('--daemon') &&
      identity.env.includes(`CLAUDE_MEM_DATA_DIR=${dataDir}`) && identity.env.includes(`CLAUDE_MEM_WORKER_PORT=${port}`) &&
      identity.env.includes(`CLAUDE_MEM_MANAGED=true`) && identity.env.includes(`HOME=${dataDir}`);
  } catch { return false; }
}

interface ManagedLauncherState { error: boolean; closed: boolean; code: number | null; signal: NodeJS.Signals | null }
const managedLauncherStates = new WeakMap<ChildProcess, ManagedLauncherState>();

/** A zero-exit `start` launcher may daemonize; only errors/non-zero close are failures. */
export function claudeMemWorkerLauncherFailed(child: ChildProcess): boolean {
  const state = managedLauncherStates.get(child);
  return !!state && (state.error || (state.closed && state.code !== 0));
}

/** Spawn with no unread pipes and wait for Node's asynchronous spawn proof. */
export function spawnManagedClaudeMemWorker(
  executable: string,
  args: string[],
  options: SpawnOptions,
  spawnProcess: typeof spawn = spawn
): Promise<ChildProcess> {
  let child: ChildProcess;
  try { child = spawnProcess(executable, args, { ...options, stdio: 'ignore' }); }
  catch { throw new Error('claude-mem worker spawn failed'); }
  const state: ManagedLauncherState = { error: false, closed: false, code: null, signal: null };
  managedLauncherStates.set(child, state);
  return new Promise((resolve, reject) => {
    let settled = false;
    let spawned = false;
    child.on('error', () => {
      state.error = true;
      if (!settled) {
        settled = true;
        reject(new Error('claude-mem worker spawn failed'));
        return;
      }
      // Consume errors after startup without logging a path or error message.
      logWarn('brain claude-mem: worker process error');
    });
    child.once('spawn', () => {
      spawned = true;
      if (settled) return;
      settled = true;
      resolve(child);
    });
    child.once('close', (code, signal) => {
      state.closed = true;
      state.code = code;
      state.signal = signal;
      if (!spawned && !settled) {
        settled = true;
        reject(new Error('claude-mem worker exited before spawn'));
      }
      if (spawned && code !== 0) logWarn('brain claude-mem: worker launcher exited unsuccessfully');
    });
  });
}

/** Run a short Bun CLI action without pipes, and require a successful close. */
export function runManagedClaudeMemCliCommand(
  executable: string, args: string[], options: SpawnOptions, spawnProcess: typeof spawn = spawn, timeoutMs = 7000
): Promise<void> {
  return new Promise((resolveCommand, rejectCommand) => {
    let child: ChildProcess;
    try { child = spawnProcess(executable, args, { ...options, stdio: 'ignore' }); }
    catch { rejectCommand(new Error('claude-mem worker command could not start')); return; }
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (error) rejectCommand(error); else resolveCommand();
    };
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* The direct CLI child may already have exited. */ }
      killTimer = setTimeout(() => finish(new Error('claude-mem worker command timed out')), 1000);
    }, timeoutMs);
    child.once('error', () => finish(new Error('claude-mem worker command failed')));
    child.once('close', code => {
      if (timedOut) { finish(new Error('claude-mem worker command timed out')); return; }
      finish(code === 0 ? undefined : new Error('claude-mem worker command exited unsuccessfully'));
    });
  });
}

/** The owner of the optional process: observer + worker share a single activation lease. */
export interface ClaudeMemRunning {
  child: ChildProcess;
  observer: ChatmarksObserver | null;
  stop(): Promise<void>;
}
export async function activateClaudeMemWorker(options: ClaudeMemWorkerOptions): Promise<ClaudeMemRunning> {
  if (!options.enabled) throw new Error('claude-mem activation requires opt-in');
  if (options.observerReady === false) throw new Error('claude-mem observer provider is not configured');
  const observerSettings = options.observerSettings ?? { provider: options.observer ?? 'chatmarks', model: '', consentFor: null };
  assertClaudeMemObserverAllowed(observerSettings);
  if (options.observer && options.observer !== observerSettings.provider) throw new Error('Observer configuration mismatch');
  if (!Number.isInteger(options.port) || options.port < PORT_MIN || options.port > PORT_MAX || options.port === 8701) throw new Error('Invalid claude-mem port');
  // Asset checks happen BEFORE accepting any observer requests.
  await verifyPinnedAsset(options.bun, options.packageRoot);
  await verifyPinnedAsset(options.worker, options.packageRoot);
  await verifyClaudeMemPackage(options.packageRoot);
  await persistClaudeMemTelemetryOptOut(options.dataDir);
  const observerKey = await claudeMemObserverKey(observerSettings);
  const observer = await startClaudeMemObserver(observerSettings, observerKey);
  const observerEnv = claudeMemObserverEnvironment(observerSettings, observerKey);
  let child: ChildProcess;
  const workerEnv = managedClaudeMemWorkerEnvironment({ dataDir: options.dataDir, port: options.port,
    observerPort: observer.port, observerToken: observer.token, providerEnvironment: observerEnv });
  try {
    child = await spawnManagedClaudeMemWorker(resolve(options.bun.path), [resolve(options.worker.path), 'start'], {
      cwd: resolve(options.packageRoot), env: workerEnv, windowsHide: true, detached: false
    });
  } catch (error) { await observer?.stop(); throw error; }
  let stopped = false;
  let stopPromise: Promise<void> | null = null;
  const stop = async () => {
    if (stopPromise) return stopPromise;
    if (stopped) return;
    stopped = true;
    // Upstream `start` launches a daemon. Do not confuse the short-lived
    // launcher PID with the actual worker; ask the pinned upstream CLI to stop.
    stopPromise = (async () => {
      try {
        const expectedPid = await readClaudeMemWorkerPid(options.dataDir);
        const initialIdentity = expectedPid === null ? null : await inspectLinuxProcess(expectedPid);
        await runManagedClaudeMemCliCommand(resolve(options.bun.path), [resolve(options.worker.path), 'stop'], {
          cwd: resolve(options.packageRoot), env: workerEnv, windowsHide: true
        });
        if (expectedPid !== null) {
          for (let attempt = 0; attempt < 20; attempt++) {
            const currentIdentity = await inspectLinuxProcess(expectedPid);
            if (initialIdentity && currentIdentity && currentIdentity.startTime !== initialIdentity.startTime) return;
            if (!currentIdentity) {
              try { process.kill(expectedPid, 0); }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
                throw new Error('claude-mem worker shutdown identity could not be verified');
              }
              throw new Error('claude-mem worker shutdown identity is unavailable');
            }
            if (!initialIdentity) throw new Error('claude-mem worker shutdown identity was unavailable before stop');
            await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
          }
          throw new Error('claude-mem worker process remained alive after stop');
        }
      } finally { await observer?.stop(); }
    })();
    return stopPromise;
  };
  return { child, observer, stop };
}

/** Verified immutable release metadata; never trusts external caller-provided hashes. */
export function packagedClaudeMemOptions(packageRoot: string, dataDir: string, port: number, enabled = false,
  observerSettings: ClaudeMemObserverSettings = { provider: 'chatmarks', model: '', consentFor: null }): ClaudeMemWorkerOptions {
  return {
    enabled, observer: observerSettings.provider, observerSettings, observerReady: true, packageRoot, dataDir, port,
    bun: { path: resolve(packageRoot, 'bun'), version: BUN_VERSION, sha256: BUN_SHA256, executable: true },
    worker: { path: resolve(packageRoot, 'plugin', 'scripts', 'worker-service.cjs'), version: CLAUDE_MEM_VERSION, sha256: WORKER_SHA256 }
  };
}
