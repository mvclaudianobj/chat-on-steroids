import { spawn as nodeSpawn, execFile as nodeExecFile, type ChildProcess } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { promisify } from 'node:util';
import { app, type WebContents } from 'electron';
import {
  type MarksAgentAction, type MarksAgentLoginEvent, type MarksAgentPlan, type MarksAgentStatus
} from '../shared/marks-agent.js';
import { openInPreferredBrowser } from './browser.js';
import { isReleaseVersion } from '../shared/types.js';

const PANEL_ORIGIN = 'https://novo.marks.ia.br';
const DEVICE_ORIGIN = 'https://marks.ia.br';
const DEVICE_PATH = '/cliente/auth/device';
const BIN = '/usr/bin/marks_agent';
const SERVICE = 'marks-agent.service';
const MANIFEST_NAME = 'manifest.json';
const PACKAGE_MAX_BYTES = 64 * 1024 * 1024;
const LOGIN_LINE_MAX_BYTES = 16 * 1024;
const PACKAGE_DIGEST_PATTERN = /^[a-f0-9]{64}$/;

function isPackageVersion(value: string): boolean {
  const [upstream, revision, ...extra] = value.split('-');
  return extra.length === 0 && /^\d+$/.test(revision ?? '') && isReleaseVersion(`${upstream}.${revision}`);
}

type MarksAgentPackageManifest = { version: string; file: string; sha256: string };

/** Runs only after the caller explicitly selected Install and PolicyKit authorized it. */
export const MARKS_AGENT_ROOT_INSTALL_SCRIPT = [
  'import hashlib, hmac, os, stat, subprocess, sys, tempfile',
  'source, target_version, expected = sys.argv[1:]',
  'if len(expected) != 64 or any(c not in "0123456789abcdef" for c in expected): raise ValueError("invalid package digest")',
  'flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)',
  'fd = os.open(source, flags)',
  'try:',
  '    info = os.fstat(fd)',
  '    if not stat.S_ISREG(info.st_mode) or info.st_size <= 0 or info.st_size > 67108864: raise ValueError("invalid package file")',
  '    query = subprocess.run(["/usr/bin/dpkg-query", "-W", "-f=${Version}", "marks-agent"], capture_output=True, text=True)',
  '    installed = query.stdout.strip() if query.returncode == 0 else ""',
  '    if installed and subprocess.run(["/usr/bin/dpkg", "--compare-versions", installed, "ge", target_version]).returncode == 0: raise ValueError("same or newer package already installed")',
  '    with tempfile.TemporaryDirectory(prefix="chat-marks-agent-", dir="/var/tmp") as private_dir:',
  '        target = os.path.join(private_dir, "marks-agent.deb")',
  '        digest = hashlib.sha256()',
  '        copied = 0',
  '        with os.fdopen(os.dup(fd), "rb") as source_file, open(target, "xb") as sealed:',
  '            while True:',
  '                block = source_file.read(1024 * 1024)',
  '                if not block: break',
  '                copied += len(block)',
  '                if copied > 67108864: raise ValueError("package exceeded size limit")',
  '                digest.update(block)',
  '                sealed.write(block)',
  '            sealed.flush()',
  '            os.fsync(sealed.fileno())',
  '        os.chmod(target, 0o600)',
  '        if not hmac.compare_digest(digest.hexdigest(), expected): raise ValueError("package digest mismatch")',
  '        subprocess.run(["/usr/bin/dpkg", "--install", target], check=True)',
  'finally:',
  '    os.close(fd)'
].join('\n');

type ExecResult = { stdout: string; stderr: string };
type MarksAgentChild = ChildProcess & { stdout: NonNullable<ChildProcess['stdout']> };
type MarksAgentOps = {
  platform: NodeJS.Platform;
  arch: string;
  resourcesPath: string;
  packagePath(file: string): string;
  exists(file: string): Promise<boolean>;
  readFile(file: string): Promise<Buffer>;
  exec(file: string, args: string[], timeout: number): Promise<ExecResult>;
  spawn(file: string, args: string[]): MarksAgentChild;
  openDeviceApproval(url: string): Promise<void>;
};

const execFile = promisify(nodeExecFile);
const defaultOps: MarksAgentOps = {
  platform: process.platform,
  arch: process.arch,
  resourcesPath: app.isPackaged
    ? path.join(process.resourcesPath, 'marks-agent')
    : path.join(app.getAppPath(), 'resources', 'marks-agent'),
  packagePath: file => app.isPackaged
    ? path.join(process.resourcesPath, 'marks-agent', file)
    : path.join(app.getAppPath(), 'resources', 'marks-agent', 'linux', 'x64', file),
  exists: async file => { try { await access(file, fsConstants.X_OK); return true; } catch { return false; } },
  readFile: file => readFile(file),
  exec: async (file, args, timeout) => {
    const result = await execFile(file, args, { timeout, maxBuffer: 64 * 1024, windowsHide: true });
    return { stdout: String(result.stdout), stderr: String(result.stderr) };
  },
  spawn: (file, args) => {
    const child = nodeSpawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    if (!child.stdout) throw new Error('Marks Agent output stream is unavailable.');
    return child as MarksAgentChild;
  },
  openDeviceApproval: url => openInPreferredBrowser(url, { browser: 'cos', reveal: true }).then(() => undefined)
};
let ops = defaultOps;

/** Test seam: every host command and browser opening is replaced in unit tests. */
export function setMarksAgentOpsForTests(next: Partial<MarksAgentOps> | null): void {
  ops = next ? { ...defaultOps, ...next } : defaultOps;
  activeLogin?.child.kill('SIGTERM');
  activeLogin = null;
}

type ParsedAgentStatus = {
  version: string;
  package_version: string | null;
  service_state: string;
  service_active: boolean;
  host_id: string | null;
  logged_in: boolean;
  inference_credential_present: boolean;
  inference_plan: MarksAgentPlan;
  last_heartbeat_at: number | null;
};

function parsedStatus(value: unknown): ParsedAgentStatus | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.version !== 'string' || !isReleaseVersion(row.version) ||
      !(row.package_version === null || typeof row.package_version === 'string' && row.package_version.length <= 64) ||
      typeof row.service_state !== 'string' || row.service_state.length < 1 || row.service_state.length > 64 ||
      typeof row.service_active !== 'boolean' || typeof row.logged_in !== 'boolean' ||
      typeof row.inference_credential_present !== 'boolean' ||
      !(row.host_id === null || typeof row.host_id === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(row.host_id)) ||
      !(row.inference_plan === null || row.inference_plan === 'full' || row.inference_plan === 'default') ||
      !(row.last_heartbeat_at === null || typeof row.last_heartbeat_at === 'number' && Number.isSafeInteger(row.last_heartbeat_at) && row.last_heartbeat_at >= 0)) return null;
  return row as ParsedAgentStatus;
}

function baseStatus(supported: boolean, installed: boolean, availablePackageVersion: string | null): MarksAgentStatus {
  return {
    supported, installed, binaryVersion: null, packageVersion: null, availablePackageVersion,
    serviceState: 'unknown', serviceActive: false, serviceEnabled: null,
    hostId: null, loggedIn: false, inferenceCredentialPresent: false, inferencePlan: null, lastHeartbeatAt: null
  };
}

function supportedPlatform(): boolean { return ops.platform === 'linux' && ops.arch === 'x64'; }

async function readPackageManifest(): Promise<MarksAgentPackageManifest | null> {
  try {
    const text = (await ops.readFile(path.join(ops.resourcesPath, MANIFEST_NAME))).toString('utf8');
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    if (typeof row.version !== 'string' || !isPackageVersion(row.version) ||
        row.file !== `marks-agent_${row.version}_amd64.deb` || typeof row.sha256 !== 'string' ||
        !PACKAGE_DIGEST_PATTERN.test(row.sha256)) return null;
    return { version: row.version, file: row.file, sha256: row.sha256 };
  } catch { return null; }
}

async function serviceEnabled(): Promise<boolean | null> {
  try {
    const result = await ops.exec('/usr/bin/systemctl', ['is-enabled', SERVICE], 8_000);
    const state = result.stdout.trim();
    if (state === 'enabled' || state === 'enabled-runtime') return true;
    if (state === 'disabled' || state === 'masked' || state === 'static' || state === 'indirect' || state === 'generated') return false;
    return null;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === 1 || code === '1' ? false : null;
  }
}

export async function marksAgentStatus(): Promise<MarksAgentStatus> {
  const supported = supportedPlatform();
  if (!supported) return baseStatus(false, false, null);
  const manifest = await readPackageManifest();
  if (!await ops.exists(BIN)) return baseStatus(true, false, manifest?.version ?? null);
  let result: ExecResult;
  try { result = await ops.exec(BIN, ['status', '--json'], 8_000); }
  catch { throw new Error('Marks Agent status is unavailable.'); }
  let decoded: unknown;
  try { decoded = JSON.parse(result.stdout.trim()); } catch { throw new Error('Marks Agent returned an unreadable status.'); }
  const row = parsedStatus(decoded);
  if (!row) throw new Error('Marks Agent returned an incomplete status.');
  const enabled = await serviceEnabled();
  return {
    supported: true, installed: true, binaryVersion: row.version, packageVersion: row.package_version,
    availablePackageVersion: manifest?.version ?? null,
    serviceState: row.service_state, serviceActive: row.service_active, serviceEnabled: enabled,
    hostId: row.host_id, loggedIn: row.logged_in,
    inferenceCredentialPresent: row.inference_credential_present, inferencePlan: row.inference_plan,
    lastHeartbeatAt: row.last_heartbeat_at
  };
}

function sameDigest(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'hex'); const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function compareVersion(left: string, right: string): number | null {
  const normalized = (value: string): number[] | null => {
    const match = /^(?:(\d+):)?(\d+)\.(\d+)\.(\d+)-(\d+)$/.exec(value);
    if (!match) return null;
    const parts = match.slice(1).map(part => Number(part ?? '0'));
    return parts.every(Number.isSafeInteger) ? parts : null;
  };
  const a = normalized(left); const b = normalized(right);
  if (!a || !b) return null;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return a[i]! > b[i]! ? 1 : -1;
  return 0;
}

async function runPkexec(program: string, args: string[], timeout: number): Promise<void> {
  try { await ops.exec('/usr/bin/pkexec', [program, ...args], timeout); }
  catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 126 || code === '126') throw new Error('Administrator permission request was cancelled.');
    throw new Error('The Marks Agent operation failed.');
  }
}

async function installAgent(manifest: MarksAgentPackageManifest): Promise<void> {
  if (!supportedPlatform()) throw new Error('Marks Agent installation is available on Linux x64 only.');
  const file = ops.packagePath(manifest.file);
  let bytes: Buffer;
  try { bytes = await ops.readFile(file); }
  catch { throw new Error('The bundled Marks Agent package is unavailable.'); }
  if (bytes.length === 0 || bytes.length > PACKAGE_MAX_BYTES ||
      !sameDigest(createHash('sha256').update(bytes).digest('hex'), manifest.sha256)) {
    throw new Error('The bundled Marks Agent package failed its integrity check.');
  }
  await runPkexec('/usr/bin/python3', ['-c', MARKS_AGENT_ROOT_INSTALL_SCRIPT, file,
    manifest.version, manifest.sha256], 120_000);
}

const SERVICE_ACTIONS = new Set<MarksAgentAction>(['start', 'stop', 'enable', 'disable']);
export async function marksAgentAction(action: MarksAgentAction): Promise<MarksAgentStatus> {
  if (!supportedPlatform()) throw new Error('Marks Agent is available on Linux x64 only.');
  if (action === 'install') {
    const current = await marksAgentStatus();
    const manifest = await readPackageManifest();
    if (!manifest) throw new Error('The bundled Marks Agent manifest is invalid or unavailable.');
    if (current.installed && !current.packageVersion) {
      throw new Error('The installed Marks Agent version cannot be verified.');
    }
    if (current.packageVersion && compareVersion(current.packageVersion, manifest.version) !== -1) {
      throw new Error('The installed Marks Agent is already up to date or newer.');
    }
    await installAgent(manifest);
  } else {
    const current = await marksAgentStatus();
    if (!current.installed) throw new Error('Install Marks Agent before managing its service.');
    if (SERVICE_ACTIONS.has(action)) {
      const systemctlAction = action === 'enable' ? 'enable' : action === 'disable' ? 'disable' : action;
      await runPkexec('/usr/bin/systemctl', [systemctlAction, SERVICE], 120_000);
    } else if (action === 'logout') {
      if (!current.loggedIn) throw new Error('No Marks account is linked to this host.');
      await runPkexec(BIN, ['logout'], 120_000);
    } else {
      throw new Error('Unsupported Marks Agent action.');
    }
  }
  return marksAgentStatus();
}

type LoginOwner = {
  owner: WebContents;
  child: MarksAgentChild;
  deviceUrl: string | null;
  deviceExpiresAt: number | null;
  cancelRequested: boolean;
};
let activeLogin: LoginOwner | null = null;

function deviceApprovalUrl(value: unknown, rawExpires: unknown): { url: string; userCode: string; expiresAt: number } | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    const userCode = url.searchParams.get('user_code');
    const expires = rawExpires;
    const now = Math.floor(Date.now() / 1000);
    if (url.origin !== DEVICE_ORIGIN || url.pathname !== DEVICE_PATH || url.username || url.password || url.hash ||
        url.searchParams.size !== 1 || !userCode || !/^[A-Z0-9]{4,12}(?:-[A-Z0-9]{4,12})?$/.test(userCode) ||
        typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= now || expires > now + 86_400) return null;
    return { url: url.toString(), userCode, expiresAt: expires * 1000 };
  } catch { return null; }
}

function publish(owner: WebContents, event: MarksAgentLoginEvent): void {
  if (!owner.isDestroyed()) owner.send('marksAgent:login-event', event);
}

function loginEvent(line: string): { event: MarksAgentLoginEvent; deviceUrl?: string; approved?: boolean } | null {
  if (Buffer.byteLength(line, 'utf8') > LOGIN_LINE_MAX_BYTES) return null;
  let decoded: unknown;
  try { decoded = JSON.parse(line); } catch { return null; }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
  const row = decoded as Record<string, unknown>;
  if (row.event === 'device_code') {
    const device = deviceApprovalUrl(row.url, row.expires);
    if (!device || row.user_code !== device.userCode) return null;
    return { event: { type: 'device-code', userCode: device.userCode, expiresAt: device.expiresAt }, deviceUrl: device.url };
  }
  if (row.event === 'approved') {
    if (typeof row.host_id !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(row.host_id) ||
        !(row.host_alias === undefined || typeof row.host_alias === 'string' && row.host_alias.length <= 80) ||
        typeof row.inference_credential_present !== 'boolean' ||
        !(row.inference_plan === null || row.inference_plan === 'full' || row.inference_plan === 'default')) return null;
    return { event: { type: 'approved', hostId: row.host_id, hostAlias: typeof row.host_alias === 'string' ? row.host_alias : null,
      inferenceCredentialPresent: row.inference_credential_present, inferencePlan: row.inference_plan }, approved: true };
  }
  if (row.event === 'error' && typeof row.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(row.code)) {
    return { event: { type: 'error', code: row.code } };
  }
  return null;
}

export async function marksAgentLogin(owner: WebContents): Promise<boolean> {
  if (!supportedPlatform()) throw new Error('Marks Agent login is available on Linux x64 only.');
  if (activeLogin) throw new Error('A Marks Agent login is already running.');
  const current = await marksAgentStatus();
  if (!current.installed) throw new Error('Install Marks Agent before linking an account.');
  if (current.loggedIn) throw new Error('Sign out of the linked Marks account before linking another account.');
  let child: MarksAgentChild;
  try { child = ops.spawn('/usr/bin/pkexec', [BIN, 'login', '--panel', PANEL_ORIGIN, '--json']); }
  catch { throw new Error('Could not start the Marks Agent login.'); }
  const session: LoginOwner = { owner, child, deviceUrl: null, deviceExpiresAt: null, cancelRequested: false };
  activeLogin = session;
  const stream = child.stdout;
  let invalidProtocol = false;
  let reportedError = false;
  let approval: MarksAgentLoginEvent | null = null;
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  lines.on('line', line => {
    if (invalidProtocol || activeLogin !== session) return;
    const parsed = loginEvent(line);
    if (!parsed) { invalidProtocol = true; child.kill('SIGTERM'); return; }
    if (parsed.deviceUrl) {
      if (session.deviceUrl) { invalidProtocol = true; child.kill('SIGTERM'); return; }
      session.deviceUrl = parsed.deviceUrl;
      session.deviceExpiresAt = parsed.event.type === 'device-code' ? parsed.event.expiresAt : null;
    }
    if (parsed.approved) approval = parsed.event;
    else {
      if (parsed.event.type === 'error') reportedError = true;
      publish(owner, parsed.event);
    }
  });
  const onDestroyed = (): void => {
    if (activeLogin === session) { session.cancelRequested = true; child.kill('SIGTERM'); }
  };
  owner.once('destroyed', onDestroyed);
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', () => reject(new Error('Marks Agent login process failed.')));
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    if (session.cancelRequested || exit.code === 126) {
      publish(owner, { type: 'cancelled' });
      return false;
    }
    if (invalidProtocol) {
      publish(owner, { type: 'error', code: 'LOGIN_PROTOCOL_INVALID' });
      return false;
    }
    if (exit.signal === 'SIGTERM' && !approval) {
      publish(owner, { type: 'cancelled' });
      return false;
    }
    if (exit.code !== 0 || !approval) {
      if (!reportedError) publish(owner, { type: 'error', code: approval ? 'LOGIN_FAILED' : 'LOGIN_INCOMPLETE' });
      return false;
    }
    publish(owner, approval);
    return true;
  } finally {
    lines.close();
    owner.removeListener('destroyed', onDestroyed);
    if (activeLogin === session) activeLogin = null;
  }
}

export async function marksAgentOpenDeviceApproval(owner: WebContents): Promise<void> {
  const session = activeLogin;
  if (!session || session.owner !== owner || !session.deviceUrl || !session.deviceExpiresAt || session.deviceExpiresAt <= Date.now()) {
    throw new Error('There is no current Marks Agent approval page.');
  }
  try { await ops.openDeviceApproval(session.deviceUrl); }
  catch { throw new Error('Could not open the Marks approval page.'); }
}

export function marksAgentCancelLogin(owner: WebContents): boolean {
  const session = activeLogin;
  if (!session || session.owner !== owner) return false;
  session.cancelRequested = true;
  session.child.kill('SIGTERM');
  return true;
}
