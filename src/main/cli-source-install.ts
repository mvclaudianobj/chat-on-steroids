/** Official npm Codex / Claude Code releases. Running CLIs keep their immutable version directory. */
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { constants, promises as fs, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { downloadNpmTarball, fetchNpmVersion, npmTarballUrl } from './npm-release.js';
import { npmInstallArgv } from './ccr/release.js';
import { localRunner, probeEnvironment, wslRunner } from './upstream/install.js';
import { isNewerVersion } from './github-release.js';
import { terminateProcessTree } from './exec.js';

/** A third-party CLI's x.y.z (not the app's own four-part release version). */
const CLI_VERSION = String.raw`\d+(?:\.\d+){2}`;
const CODEX_VERSION_LINE = new RegExp(String.raw`^codex(?:-cli)?\s+v?(${CLI_VERSION})(?:[-+][0-9A-Za-z.-]+)?$`, 'i');
const CLAUDE_VERSION_LINE = new RegExp(String.raw`^(?:claude(?: code)?\s+v?(${CLI_VERSION})|(?:(${CLI_VERSION})\s+\(Claude Code\)))(?:[-+][0-9A-Za-z.-]+)?$`, 'i');

export type PublishedId = 'codex' | 'claude';
const PACKAGES: Readonly<Record<PublishedId, string>> = { codex: '@openai/codex', claude: '@anthropic-ai/claude-code' };
const LIMIT = 100 * 1024 * 1024;
const cache = new Map<PublishedId, { until: number; latest: string | null }>();
const active = new Set<PublishedId>();
const installControllers = new Set<AbortController>();
let installationSuspended = false;

/** Abort owned npm/Claude processes on proof loss. A child may have spawned
 * descendants, so an admitted installation is never considered safely drained
 * merely because the direct child acknowledged AbortSignal. */
export function abortPublishedCliInstallations(): boolean {
  installationSuspended = true;
  const hadPending = active.size > 0 || installControllers.size > 0;
  for (const controller of installControllers) controller.abort();
  return hadPending;
}

function checkedInstallationProof(assertAuthorized?: () => void): void {
  if (installationSuspended) throw new Error('MarksPanel session revoked during CLI installation');
  assertAuthorized?.();
}

/** Keep custody of the exact npm/Claude child. POSIX installer subprocesses are
 * new group leaders, so abort/timeout can signal their inherited descendants.
 * Detached descendants and WSL guest processes remain unproven: an installation
 * in flight still makes auth recovery terminal, never an in-process resume. */
export async function runOwnedInstaller(file: string, args: string[], options: import('node:child_process').ExecFileOptions,
  controller: AbortController): Promise<void> {
  if (controller.signal.aborted) throw new Error('CLI installation cancelled');
  const { timeout = 180_000, ...launchOptions } = options;
  const child = spawn(file, args, { cwd: launchOptions.cwd, env: launchOptions.env,
    windowsHide: launchOptions.windowsHide, detached: process.platform !== 'win32', signal: controller.signal,
    stdio: ['ignore', 'pipe', 'pipe'] });
  const pid = child.pid;
  const running = new Promise<void>((resolve, reject) => {
    let size = 0, error: Error | null = null;
    const collect = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > (options.maxBuffer ?? 1024 * 1024)) {
        error = new Error('CLI installer output exceeded limit');
        stopOwnedGroup();
      }
    };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    child.once('error', failure => { error = failure; });
    child.once('close', code => {
      // A successful group leader can leave detached-stdio grandchildren alive.
      // Release custody only after signalling our own POSIX group on every exit,
      // including code 0 (not just abort or timeout).
      if (process.platform !== 'win32') stopOwnedGroup();
      if (controller.signal.aborted) reject(new Error('CLI installation cancelled'));
      else if (error) reject(error);
      else if (code !== 0) reject(new Error(`CLI installer exited with code ${code}`));
      else resolve();
    });
  });
  const stopOwnedGroup = (): void => {
    if (pid && pid > 1) void terminateProcessTree(pid, true).catch(() => undefined);
    else { try { child.kill('SIGKILL'); } catch { /* fail closed */ } }
  };
  controller.signal.addEventListener('abort', stopOwnedGroup, { once: true });
  // execFile's own timeout would terminate only the group leader. The owner
  // instead drives the same group cancellation path as logout/revocation.
  const watchdog = setTimeout(() => controller.abort(), timeout);
  watchdog.unref();
  try {
    if (controller.signal.aborted) stopOwnedGroup();
    await running;
    if (controller.signal.aborted) throw new Error('CLI installation cancelled');
  } finally {
    clearTimeout(watchdog);
    controller.signal.removeEventListener('abort', stopOwnedGroup);
  }
}

export async function publishedLatest(id: PublishedId): Promise<string | null> {
  const previous = cache.get(id);
  if (previous && previous.until > Date.now()) return previous.latest;
  const latest = await fetchNpmVersion(PACKAGES[id], 'latest').then(meta => meta.version, () => null);
  cache.set(id, { latest, until: Date.now() + (latest ? 15 * 60_000 : 60_000) });
  return latest;
}

export function publishedUpdateAvailable(installed: string | null, latest: string | null): boolean {
  return !!installed && !!latest && isNewerVersion(installed, latest);
}

/** A file installed by npm --global --prefix=$HOME/.local, with an exact publisher. */
export async function externalNpmPrefix(id: PublishedId, binary: string, home: string): Promise<string | null> {
  if (!path.isAbsolute(binary) || process.platform === 'win32') return null;
  const prefix = path.join(home, '.local');
  const packageDir = path.join(prefix, 'lib', 'node_modules', PACKAGES[id]);
  const real = await fs.realpath(binary).catch(() => null);
  if (!real || !real.startsWith(`${packageDir}${path.sep}`)) return null;
  try {
    const meta = JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf8')) as { name?: string };
    if (meta.name !== PACKAGES[id]) return null;
    await fs.access(packageDir, constants.W_OK);
    await fs.access(prefix, constants.W_OK);
    return prefix;
  } catch { return null; }
}

export type InstallMode = 'install' | 'update' | 'update-external';

/** The confirmed version is rechecked against latest, its canonical tarball and SHA512. */
export async function installPublishedCli(id: PublishedId, packageName: string, expected: string, mode: InstallMode,
  externalPrefix: string | null = null, beforeExternalWrite?: () => Promise<void>, assertAuthorized?: () => void): Promise<void> {
  checkedInstallationProof(assertAuthorized);
  if (PACKAGES[id] !== packageName) throw new Error('unexpected_package');
  if (active.has(id)) throw new Error('install_running');
  active.add(id);
  try {
    if ((await fetchNpmVersion(packageName, 'latest')).version !== expected) throw new Error('version_changed');
    checkedInstallationProof(assertAuthorized);
    const meta = await fetchNpmVersion(packageName, expected);
    checkedInstallationProof(assertAuthorized);
    if (meta.tarball !== npmTarballUrl(packageName, expected)) throw new Error('download_failed');
    const archive = await downloadNpmTarball(meta, LIMIT);
    checkedInstallationProof(assertAuthorized);
    if (process.platform === 'win32') await installWsl(id, expected, mode, archive, externalPrefix, beforeExternalWrite, assertAuthorized);
    else await installLocal(id, expected, mode, archive, externalPrefix, beforeExternalWrite, assertAuthorized);
    cache.delete(id);
  } finally { active.delete(id); }
}

async function privateDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe_prefix');
}

const safeEnv = (home: string): NodeJS.ProcessEnv => {
  return { HOME: home, PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C', TMPDIR: os.tmpdir(), NO_COLOR: '1', npm_config_update_notifier: 'false' };
};

/** Prepare only the pinned publisher's native Claude binary, never dependency lifecycle scripts. */
async function prepareClaudeNative(prefix: string, expected: string, probeHome: string, assertAuthorized?: () => void): Promise<void> {
  const packageDir = path.join(prefix, 'node_modules', '@anthropic-ai', 'claude-code');
  const meta = JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf8')) as {
    name?: string; version?: string
  };
  if (meta.name !== PACKAGES.claude || meta.version !== expected) throw new Error('version_mismatch');
  const script = path.join(packageDir, 'install.cjs');
  const stat = await fs.lstat(script);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('unsafe_executable');
  const controller = new AbortController(); installControllers.add(controller);
  try {
    checkedInstallationProof(assertAuthorized);
    await runOwnedInstaller('node', [script], { cwd: packageDir, env: safeEnv(probeHome),
      timeout: 120_000, maxBuffer: 1024 * 1024, windowsHide: true }, controller);
  } finally { installControllers.delete(controller); }
}

async function installLocal(id: PublishedId, expected: string, mode: InstallMode, archive: Buffer, externalPrefix: string | null,
  beforeExternalWrite?: () => Promise<void>, assertAuthorized?: () => void): Promise<void> {
  const root = path.join(app.getPath('userData'), 'modules');
  const moduleDir = path.join(root, id);
  const stage = path.join(moduleDir, `.stage-${randomUUID()}`);
  const tarball = path.join(stage, 'release.tgz');
  const npmrc = path.join(stage, 'npmrc');
  await privateDir(root);
  checkedInstallationProof(assertAuthorized);
  await privateDir(moduleDir);
  checkedInstallationProof(assertAuthorized);
  await privateDir(stage);
  checkedInstallationProof(assertAuthorized);
  try {
    await fs.writeFile(tarball, archive, { mode: 0o600 });
    checkedInstallationProof(assertAuthorized);
    await fs.writeFile(npmrc, '', { mode: 0o600 });
    const runNpm = async (prefix: string, global = false): Promise<void> => {
      const controller = new AbortController(); installControllers.add(controller);
      try {
        checkedInstallationProof(assertAuthorized);
        await runOwnedInstaller('npm', npmInstallArgv(prefix, tarball, npmrc, global), {
          timeout: 180_000, maxBuffer: 1024 * 1024, env: safeEnv(os.homedir()), windowsHide: true
        }, controller);
      } finally { installControllers.delete(controller); }
    };
    const staged = path.join(stage, 'app');
    await runNpm(staged);
    const binary = path.join(staged, 'node_modules', '.bin', id);
    const real = await fs.realpath(binary);
    if (!real.startsWith(`${staged}${path.sep}`)) throw new Error('unsafe_executable');
    checkedInstallationProof(assertAuthorized);
    if (id === 'claude') await prepareClaudeNative(staged, expected, path.join(stage, 'probe'), assertAuthorized);
    const version = await verifiedVersion(id, binary, path.join(stage, 'probe'), assertAuthorized);
    checkedInstallationProof(assertAuthorized);
    if (version !== expected) throw new Error('version_mismatch');
    if (mode === 'update-external') {
      if (!externalPrefix || externalPrefix !== path.join(os.homedir(), '.local')) throw new Error('external_not_writable');
      await beforeExternalWrite?.();
      checkedInstallationProof(assertAuthorized);
      await runNpm(externalPrefix, true);
      return;
    }
    const versions = path.join(moduleDir, 'versions');
    const launcherDir = path.join(moduleDir, 'bin');
    await privateDir(versions);
    checkedInstallationProof(assertAuthorized);
    await privateDir(launcherDir);
    checkedInstallationProof(assertAuthorized);
    const folder = `v${expected}-${randomUUID()}`;
    const target = path.join(versions, folder);
    checkedInstallationProof(assertAuthorized);
    // Keep the final proof check and commit in one JS turn; an async rename
    // allows revocation while the filesystem operation is still pending.
    renameSync(staged, target);
    // The launcher is a single atomic pointer. Old version directories remain valid for
    // a currently running app-server, npm CLI, or tmux terminal after the switch.
    const tempLink = path.join(launcherDir, `.next-${randomUUID()}`);
    try {
      checkedInstallationProof(assertAuthorized);
      await fs.symlink(path.join('..', 'versions', folder, 'node_modules', '.bin', id), tempLink);
      checkedInstallationProof(assertAuthorized);
      renameSync(tempLink, path.join(launcherDir, id));
    } finally { await fs.rm(tempLink, { force: true }).catch(() => undefined); }
  } finally { await fs.rm(stage, { recursive: true, force: true }).catch(() => undefined); }
}

/** Check with a private HOME, never loading the actual account or updater. */
export async function verifiedVersion(id: PublishedId, binary: string, probeHome: string, assertAuthorized?: () => void): Promise<string | null> {
  const runner = process.platform === 'win32' ? wslRunner : localRunner;
  const controller = new AbortController(); installControllers.add(controller);
  const run = async (file: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> => {
    checkedInstallationProof(assertAuthorized);
    const result = await runner.run(file, args, timeoutMs, controller.signal);
    checkedInstallationProof(assertAuthorized);
    return result;
  };
  try {
    await run('/bin/mkdir', ['-p', '-m', '700', '--', probeHome], 8_000);
    const inheritedPath = process.platform === 'win32'
      ? (await run('/usr/bin/env', ['printenv', 'PATH'], 8_000)).stdout.trim() : process.env.PATH;
    const searchPath = inheritedPath && inheritedPath.length < 4096 && !/[\u0000-\u001f]/.test(inheritedPath)
      ? inheritedPath : '/usr/local/bin:/usr/bin:/bin';
    const { stdout, stderr } = await run('/usr/bin/env', [
      '-i', ...probeEnvironment(probeHome).filter(entry => !entry.startsWith('PATH=')), `PATH=${searchPath}`,
      `CODEX_HOME=${probeHome}/codex`, `CLAUDE_CONFIG_DIR=${probeHome}/claude`,
      'DISABLE_AUTOUPDATER=1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1', binary, '--version'
    ], 15_000);
    for (const line of `${stdout}\n${stderr}`.split(/\r?\n/)) {
      const trimmed = line.trim();
      const match = (id === 'codex' ? CODEX_VERSION_LINE : CLAUDE_VERSION_LINE).exec(trimmed);
      if (match) return match[1] ?? match[2] ?? null;
    }
  } catch { /* unavailable, revoked or unrecognized binary; caller rechecks proof. */ }
  finally { installControllers.delete(controller); }
  return null;
}

async function installWsl(id: PublishedId, expected: string, mode: InstallMode, archive: Buffer, externalPrefix: string | null,
  beforeExternalWrite?: () => Promise<void>, assertAuthorized?: () => void): Promise<void> {
  const runner = wslRunner;
  const controller = new AbortController(); installControllers.add(controller);
  const run = async (file: string, args: string[], timeout?: number): Promise<{ stdout: string; stderr: string }> => {
    checkedInstallationProof(assertAuthorized);
    const result = await runner.run(file, args, timeout, controller.signal);
    checkedInstallationProof(assertAuthorized);
    return result;
  };
  // The initial probe or unsafe HOME validation can fail before stage exists.
  // Release controller custody in both cases; no child remains in flight.
  let home: string;
  try {
    home = (await run('/usr/bin/env', ['printenv', 'HOME'])).stdout.trim();
    if (!/^\/home\/[^/\s]+$/.test(home)) throw new Error('unsafe_prefix');
  } catch (error) {
    installControllers.delete(controller);
    throw error;
  }
  const moduleDir = `${home}/.local/share/chat-marks-modules/${id}`;
  const stage = `${moduleDir}/.stage-${randomUUID()}`;
  const localCopy = path.join(os.tmpdir(), `marks-cli-${randomUUID()}.tgz`);
  try {
    await run('/usr/bin/test', ['!', '-L', moduleDir]);
    await run('/bin/mkdir', ['-p', '-m', '700', '--', stage]);
    await fs.writeFile(localCopy, archive, { mode: 0o600 });
    const source = (await run('/usr/bin/wslpath', ['-a', localCopy])).stdout.trim();
    await run('/bin/cp', ['--', source, `${stage}/release.tgz`]);
    const hash = (await run('/usr/bin/sha512sum', [`${stage}/release.tgz`])).stdout.split(/\s+/)[0];
    if (hash !== createHash('sha512').update(archive).digest('hex')) throw new Error('checksum_mismatch');
    await run('/usr/bin/touch', [`${stage}/npmrc`]);
    const install = async (prefix: string, global = false): Promise<void> => {
      checkedInstallationProof(assertAuthorized);
      await run('/usr/bin/env', ['-i', `HOME=${home}`, 'PATH=/usr/local/bin:/usr/bin:/bin', 'npm',
        ...npmInstallArgv(prefix, `${stage}/release.tgz`, `${stage}/npmrc`, global)], 180_000);
    };
    await install(`${stage}/app`);
    if (id === 'claude') {
      // npm intentionally runs with --ignore-scripts. Claude's verified package
      // needs its own native installer before the --version probe can succeed.
      const packageDir = `${stage}/app/node_modules/@anthropic-ai/claude-code`;
      const details = (await run('/usr/bin/env', ['-i', `HOME=${stage}/probe`,
        'PATH=/usr/local/bin:/usr/bin:/bin', 'node', '-p',
        'JSON.stringify({name:require(process.argv[1]).name,version:require(process.argv[1]).version})',
        `${packageDir}/package.json`])).stdout.trim();
      let packageMeta: { name?: string; version?: string };
      try { packageMeta = JSON.parse(details) as typeof packageMeta; }
      catch { throw new Error('version_mismatch'); }
      if (packageMeta.name !== PACKAGES.claude || packageMeta.version !== expected) throw new Error('version_mismatch');
      await run('/usr/bin/test', ['-f', `${packageDir}/install.cjs`]);
      await run('/usr/bin/test', ['!', '-L', `${packageDir}/install.cjs`]);
      checkedInstallationProof(assertAuthorized);
      await run('/usr/bin/env', ['-i', `HOME=${stage}/probe`,
        'PATH=/usr/local/bin:/usr/bin:/bin', 'NO_COLOR=1', 'DISABLE_AUTOUPDATER=1',
        'node', `${packageDir}/install.cjs`], 120_000);
    }
    const verified = await verifiedVersion(id, `${stage}/app/node_modules/.bin/${id}`, `${stage}/probe`, assertAuthorized);
    checkedInstallationProof(assertAuthorized);
    if (verified !== expected) throw new Error('version_mismatch');
    if (mode === 'update-external') {
      if (externalPrefix !== `${home}/.local`) throw new Error('external_not_writable');
      await beforeExternalWrite?.();
      checkedInstallationProof(assertAuthorized);
      await install(externalPrefix, true);
      return;
    }
    const folder = `v${expected}-${randomUUID()}`;
    await run('/bin/mkdir', ['-p', '--', `${moduleDir}/versions`, `${moduleDir}/bin`]);
    await run('/usr/bin/test', ['!', '-L', `${moduleDir}/versions`]);
    await run('/usr/bin/test', ['!', '-L', `${moduleDir}/bin`]);
    checkedInstallationProof(assertAuthorized);
    await run('/bin/mv', ['--', `${stage}/app`, `${moduleDir}/versions/${folder}`]);
    const link = `${moduleDir}/bin/.next-${randomUUID()}`;
    await run('/bin/ln', ['-s', '--', `../versions/${folder}/node_modules/.bin/${id}`, link]);
    checkedInstallationProof(assertAuthorized);
    await run('/bin/mv', ['-f', '--', link, `${moduleDir}/bin/${id}`]);
  } finally {
    try {
      // Never spawn a new guest cleanup after loss of authorization.
      if (!installationSuspended) await run('/bin/rm', ['-rf', '--', stage]).catch(() => undefined);
      await fs.rm(localCopy, { force: true }).catch(() => undefined);
    } finally {
      installControllers.delete(controller);
    }
  }
}
