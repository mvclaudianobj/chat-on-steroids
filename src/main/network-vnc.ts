/** Linux VPN inventory and opt-in x11vnc supervisor. All commands use fixed argv, never a shell. */
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { isIPv4 } from 'node:net';
import net from 'node:net';
import path from 'node:path';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { useVault } from './marks-vault.js';
import { logInfo, logWarn } from './logger.js';
import { parseXrandrMonitors, linuxMonitorTopologyFingerprint, normalizeLinuxMonitorsToVirtualRoot, type LinuxMonitorInfo } from '../shared/linux-monitors.js';
import { NETWORK_VNC_VAULT, NETWORK_VNC_DEFAULTS, type NetworkVpnInterface, type NetworkVpnProvider, type NetworkVncConnectRequest, type NetworkVncDisconnectRequest, type NetworkVncCell, type NetworkVncLegacyListener, type NetworkVncSettings, type NetworkVncSettingsPatch, type NetworkVncStartRequest, type NetworkVncStatus, type NetworkVncBulkStartRequest, type NetworkVncTakeoverRequest } from '../shared/network-vnc.js';

const DEFAULT_SETTINGS: NetworkVncSettings = { enabled: false, startWithApp: false, basePorts: { wireguard: 5904, tailscale: 5907, zerotier: 5910 }, scales: { wireguard: 1, tailscale: 0.75, zerotier: 1 } };
const VNC_PORT_MIN = 5900;
const VNC_PORT_MAX = 5999;

const MAX_COMMAND_OUTPUT = 256 * 1024;
const COMMAND_TIMEOUT_MS = 5_000;
const X11_NAME = /^[A-Za-z0-9._:-]{1,128}$/;
const IFACE_NAME = /^[A-Za-z0-9_=+.-]{1,15}$/;
const ZT_NETWORK_ID = /^[a-f0-9]{16}$/i;
const VNC_PASSWORD_PATTERN = /^[\x21-\x7e]{8}$/;

interface RunnerResult { stdout: Buffer; exitCode: number }
interface VncRecord {
  port: number; child: ChildProcess; state: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed'; pid: number;
  address: string; interfaceName: string; provider: NetworkVpnProvider; monitorId: string;
  topology: string; startedAt: number; passwordDir: string; stopping: boolean;
  reason: string | null;
  scale: number; clip: string; logPath: string;
}
interface NetworkVncDeps {
  userDataDir: string;
  env: NodeJS.ProcessEnv;
  run: (binary: string, args: string[], input?: Buffer, timeoutMs?: number, envOverride?: NodeJS.ProcessEnv) => Promise<RunnerResult>;
  spawn: typeof spawn;
  isRoot: () => boolean;
  probePort: (address: string, port: number) => Promise<boolean>;
  tmpdir: () => string;
  readSecret: (name: string) => Promise<string>;
  killPid: (pid: number, signal: NodeJS.Signals) => void;
}
const realDeps: Omit<NetworkVncDeps, 'userDataDir'> = {
  env: process.env,
  run: runCommand,
  spawn,
  isRoot: () => typeof process.getuid === 'function' && process.getuid() === 0,
  probePort: probeTcpPort,
  tmpdir,
  readSecret: async name => { let value = ''; await useVault(name, async entry => { value = entry.value; return ''; }); return value; },
  killPid: (pid, signal) => process.kill(pid, signal)
};
let deps: NetworkVncDeps | null = null;
let settings: NetworkVncSettings = { ...DEFAULT_SETTINGS };
let settingsLoaded = false;
let writeQueue: Promise<void> = Promise.resolve();
const vncPorts = new Map<number, VncRecord>();

function childEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR',
    'XDG_SESSION_TYPE', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS'];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowed) if (typeof source[key] === 'string') env[key] = source[key];
  env.PATH ??= '/usr/bin:/bin';
  return env;
}
function activeDeps(): NetworkVncDeps {
  if (!deps) throw new Error('Network/VNC backend is not initialized');
  return deps;
}

function runCommand(binary: string, args: string[], input?: Buffer, timeoutMs = COMMAND_TIMEOUT_MS, envOverride?: NodeJS.ProcessEnv): Promise<RunnerResult> {
  const current = deps;
  const env = childEnvironment(envOverride ?? current?.env ?? process.env);
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { shell: false, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failed = false;
    const timer = setTimeout(() => { failed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (part: Buffer) => {
      bytes += part.length;
      if (bytes > MAX_COMMAND_OUTPUT) { failed = true; child.kill('SIGKILL'); return; }
      chunks.push(part);
    });
    child.stderr.on('data', () => undefined);
    child.once('error', () => { clearTimeout(timer); reject(new Error('command-unavailable')); });
    child.once('close', code => {
      clearTimeout(timer);
      if (failed) { reject(new Error('command-timeout-or-output-limit')); return; }
      if (code !== 0) { reject(new Error('command-failed')); return; }
      resolve({ stdout: Buffer.concat(chunks), exitCode: code ?? 0 });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

async function runPrivileged(binary: string, args: string[], input?: Buffer): Promise<void> {
  const current = activeDeps();
  const command = current.isRoot() ? binary : 'pkexec';
  const argv = current.isRoot() ? args : [binary, ...args];
  await current.run(command, argv, input, 120_000);
}

function safeIpv4(value: unknown): value is string {
  if (typeof value !== 'string' || !isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127);
}
function ipv4FromCidr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const address = value.split('/')[0]!;
  return safeIpv4(address) ? address : null;
}
function parseIpAddresses(output: Buffer): Map<string, string[]> {
  const parsed: unknown = JSON.parse(output.toString('utf8'));
  if (!Array.isArray(parsed) || parsed.length > 256) throw new Error('invalid-ip-output');
  const result = new Map<string, string[]>();
  for (const row of parsed) {
    if (!row || typeof row !== 'object' || typeof row.ifname !== 'string' || !IFACE_NAME.test(row.ifname) || !Array.isArray(row.addr_info)) continue;
    const addresses: string[] = row.addr_info.flatMap((item: any): string[] => item?.family === 'inet' && item.scope === 'global' && safeIpv4(item.local) ? [item.local] : []);
    if (addresses.length) result.set(row.ifname, [...new Set(addresses)]);
  }
  return result;
}
function parseTailscale(output: Buffer, addresses: Map<string, string[]>): NetworkVpnInterface[] {
  const data = JSON.parse(output.toString('utf8')) as any;
  const ips = Array.isArray(data?.Self?.TailscaleIPs) ? data.Self.TailscaleIPs.filter(safeIpv4) : [];
  const iface = [...addresses.entries()].find(([name]) => /^tailscale\d*$/.test(name));
  if (!iface) return [];
  return ips.filter((ip: string) => iface[1].includes(ip)).map((ipv4: string) => ({ provider: 'tailscale', interfaceName: iface[0], ipv4, state: 'connected' }));
}
function parseZeroTier(output: Buffer, addresses: Map<string, string[]>): NetworkVpnInterface[] {
  const rows: unknown = JSON.parse(output.toString('utf8'));
  if (!Array.isArray(rows) || rows.length > 128) throw new Error('invalid-zerotier-output');
  const result: NetworkVpnInterface[] = [];
  for (const row of rows as any[]) {
    const interfaceName = row?.portDeviceName;
    const networkId = row?.nwid;
    if (row?.status !== 'OK' || typeof interfaceName !== 'string' || !/^zt[a-zA-Z0-9]{1,13}$/.test(interfaceName) ||
        typeof networkId !== 'string' || !ZT_NETWORK_ID.test(networkId)) continue;
    const live = addresses.get(interfaceName) ?? [];
    const assigned = Array.isArray(row.assignedAddresses) ? row.assignedAddresses.map(ipv4FromCidr).filter((ip: string | null): ip is string => ip !== null) : [];
    for (const ipv4 of assigned.filter((ip: string) => live.includes(ip))) result.push({ provider: 'zerotier', interfaceName, ipv4, state: 'connected', networkId,
      ...(typeof row.name === 'string' && row.name.length <= 80 ? { label: row.name } : {}) });
  }
  return result;
}
function parseWireGuard(output: Buffer, addresses: Map<string, string[]>): NetworkVpnInterface[] {
  const names = output.toString('utf8').trim().split(/\s+/).filter(Boolean);
  if (names.length > 64 || names.some(name => !IFACE_NAME.test(name))) throw new Error('invalid-wireguard-output');
  return names.flatMap(interfaceName => (addresses.get(interfaceName) ?? []).map(ipv4 => ({ provider: 'wireguard' as const, interfaceName, ipv4, state: 'connected' as const })));
}

export async function detectNetworkVpnInterfaces(): Promise<NetworkVpnInterface[]> {
  const current = activeDeps();
  let addresses = new Map<string, string[]>();
  try { addresses = parseIpAddresses((await current.run('ip', ['-j', '-4', 'address', 'show'], undefined, 4_000)).stdout); }
  catch { /* No address inventory means no VPN address can be offered. */ }
  const results: NetworkVpnInterface[] = [];
  try { results.push(...parseWireGuard((await current.run('wg', ['show', 'interfaces'], undefined, 4_000)).stdout, addresses)); } catch { /* WireGuard is optional. */ }
  try { results.push(...parseZeroTier((await current.run('zerotier-cli', ['listnetworks', '-j'], undefined, 4_000)).stdout, addresses)); } catch { /* ZeroTier is optional. */ }
  try { results.push(...parseTailscale((await current.run('tailscale', ['status', '--json'], undefined, 4_000)).stdout, addresses)); } catch { /* Tailscale is optional. */ }
  return results.filter((item, index, all) => all.findIndex(other => other.provider === item.provider && other.interfaceName === item.interfaceName && other.ipv4 === item.ipv4) === index)
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.interfaceName.localeCompare(b.interfaceName) || a.ipv4.localeCompare(b.ipv4));
}

function validateWireGuardConfig(text: string): string {
  if (typeof text !== 'string' || text.length < 40 || text.length > 64 * 1024 || text.includes('\0')) throw new Error('wireguard-config-invalid');
  const interfaceAllowed = new Set(['PrivateKey', 'Address', 'DNS', 'MTU', 'Table', 'ListenPort', 'FwMark']);
  const peerAllowed = new Set(['PublicKey', 'PresharedKey', 'AllowedIPs', 'Endpoint', 'PersistentKeepalive']);
  let section = '';
  let hasPrivateKey = false;
  let peerKeys = 0;
  const output: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[(Interface|Peer)\]$/i.exec(line);
    if (header) { section = header[1]!.toLowerCase(); output.push(`[${header[1]![0]!.toUpperCase()}${header[1]!.slice(1).toLowerCase()}]`); continue; }
    if (!section) throw new Error('wireguard-config-invalid');
    const pair = /^([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!pair) throw new Error('wireguard-config-invalid');
    const key = pair[1]!;
    const value = pair[2]!;
    if (!(section === 'interface' ? interfaceAllowed : peerAllowed).has(key)) throw new Error('wireguard-config-unsupported-directive');
    if (!value || /[\r\n\0]/.test(value)) throw new Error('wireguard-config-invalid');
    if (key === 'PrivateKey' || key === 'PublicKey' || key === 'PresharedKey') {
      if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) throw new Error('wireguard-key-invalid');
      if (key === 'PrivateKey') hasPrivateKey = true;
      if (key === 'PublicKey') peerKeys++;
    } else if (key === 'Address' || key === 'AllowedIPs') {
      const parts = value.split(',').map(part => part.trim());
      if (!parts.length || parts.some(part => !/^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(part) || !isIPv4(part.split('/')[0]!))) throw new Error('wireguard-ipv4-only');
    } else if (key === 'Endpoint') {
      if (!/^(?:[A-Za-z0-9.-]{1,253}|\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.test(value)) throw new Error('wireguard-endpoint-invalid');
    } else if (key === 'ListenPort' || key === 'PersistentKeepalive' || key === 'MTU') {
      if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > (key === 'MTU' ? 9000 : 65535)) throw new Error('wireguard-number-invalid');
    } else if (key === 'Table') {
      if (!/^(?:auto|off|\d{1,5})$/.test(value)) throw new Error('wireguard-table-invalid');
    } else if (key === 'FwMark') {
      if (!/^(?:\d{1,10}|0x[a-f0-9]{1,8})$/i.test(value)) throw new Error('wireguard-fwmark-invalid');
    } else if (key === 'DNS') {
      if (value.split(',').some(item => !safeIpv4(item.trim()))) throw new Error('wireguard-dns-ipv4-only');
    }
    output.push(`${key} = ${value}`);
  }
  if (!hasPrivateKey || peerKeys < 1 || !output.some(line => line.startsWith('Address = ')) || !output.some(line => line.startsWith('AllowedIPs = '))) throw new Error('wireguard-config-incomplete');
  return output.join('\n') + '\n';
}

async function withWireGuardConfig(interfaceName: string, action: 'up' | 'down'): Promise<void> {
  if (!IFACE_NAME.test(interfaceName) || !interfaceName.startsWith('wg')) throw new Error('wireguard-interface-invalid');
  let config = '';
  config = validateWireGuardConfig(await activeDeps().readSecret(`${NETWORK_VNC_VAULT.wireguardPrefix}${interfaceName}`));
  const directory = await fs.mkdtemp(path.join(activeDeps().tmpdir(), 'chatmarks-wg-'));
  const file = path.join(directory, `${interfaceName}.conf`);
  try {
    await fs.writeFile(file, config, { flag: 'wx', mode: 0o600 });
    await fs.chmod(file, 0o600);
    await runPrivileged('wg-quick', [action, file]);
  } finally {
    config = '';
    await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function connectNetworkVpn(request: NetworkVncConnectRequest): Promise<void> {
  if (request.provider === 'wireguard') { await withWireGuardConfig(request.interfaceName, 'up'); }
  else if (request.provider === 'zerotier') {
    if (!ZT_NETWORK_ID.test(request.networkId)) throw new Error('zerotier-network-invalid');
    await activeDeps().run('zerotier-cli', ['join', request.networkId]);
  } else if (request.provider === 'tailscale') {
    await activeDeps().run('tailscale', ['up']);
  } else throw new Error('vpn-provider-unsupported');
  logInfo(`network-vnc: VPN connect requested (${request.provider})`);
}
export async function disconnectNetworkVpn(request: NetworkVncDisconnectRequest): Promise<void> {
  if (request.provider === 'wireguard') { await withWireGuardConfig(request.interfaceName, 'down'); }
  else if (request.provider === 'zerotier') {
    if (!ZT_NETWORK_ID.test(request.networkId)) throw new Error('zerotier-network-invalid');
    await activeDeps().run('zerotier-cli', ['leave', request.networkId]);
  } else if (request.provider === 'tailscale') {
    await activeDeps().run('tailscale', ['down']);
  } else throw new Error('vpn-provider-unsupported');
  logInfo(`network-vnc: VPN disconnect requested (${request.provider})`);
}

async function readMonitors(): Promise<LinuxMonitorInfo[]> {
  const current = activeDeps();
  if (!current.env.DISPLAY || !X11_NAME.test(current.env.DISPLAY)) throw new Error('x11-display-unavailable');
  const [listOutput, output] = await Promise.all([
    current.run('xrandr', ['--listmonitors'], undefined, 4_000),
    current.run('xrandr', ['--current'], undefined, 4_000)
  ]);
  const listed = listOutput.stdout.toString('utf8');
  const count = /^Monitors:\s+(\d+)\s*$/m.exec(listed);
  if (!count || Number(count[1]) > 32) throw new Error('xrandr-monitor-list-invalid');
  const listedNames = new Set(listed.split(/\r?\n/).slice(1).map(line => /\s([A-Za-z0-9._-]{1,64})$/.exec(line)?.[1]).filter((name): name is string => !!name));
  const currentText = output.stdout.toString('utf8');
  const raw = parseXrandrMonitors(currentText).filter(monitor => listedNames.has(monitor.id));
  if (raw.length !== Number(count[1])) throw new Error('xrandr-monitor-topology-mismatch');
  const screen = /^Screen\s+\d+:.*?current\s+(\d{1,5})\s+x\s+(\d{1,5})/m.exec(currentText);
  if (!screen) throw new Error('xrandr-screen-size-unavailable');
  return normalizeLinuxMonitorsToVirtualRoot(raw, Number(screen[1]), Number(screen[2]));
}

async function createVncPasswordFile(): Promise<{ directory: string; file: string }> {
  const directory = await fs.mkdtemp(path.join(activeDeps().tmpdir(), 'chatmarks-vnc-'));
  await fs.chmod(directory, 0o700);
  const home = path.join(directory, 'home');
  const vncHome = path.join(home, '.vnc');
  const file = path.join(directory, 'rfbauth');
  try {
    await fs.mkdir(vncHome, { recursive: true, mode: 0o700 });
    const secret = await activeDeps().readSecret(NETWORK_VNC_VAULT.password);
    if (!VNC_PASSWORD_PATTERN.test(secret)) throw new Error('vnc-password-must-be-eight-ascii-characters');
    const password = Buffer.from(`${secret}\n${secret}\n`, 'ascii');
    try { await activeDeps().run('x11vnc', ['-storepasswd'], password, 4_000, { ...childEnvironment(activeDeps().env), HOME: home }); }
    finally { password.fill(0); }
    const stored = path.join(vncHome, 'passwd');
    const storedInfo = await fs.stat(stored);
    if (!storedInfo.isFile() || storedInfo.size < 8 || storedInfo.size > 256) throw new Error('vnc-password-store-failed');
    await fs.copyFile(stored, file, fsConstants.COPYFILE_EXCL);
    await fs.chmod(file, 0o600);
    const info = await fs.stat(file);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.size < 8 || info.size > 256) throw new Error('vnc-password-file-unsafe');
    return { directory, file };
  } catch (error) { await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined); throw error; }
}

async function probeTcpPort(address: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: address, port });
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 350);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', () => { clearTimeout(timer); resolve(false); });
  });
}

function cellFromRecord(record: VncRecord): NetworkVncCell {
  return { id: `${record.interfaceName}:${record.monitorId}`, provider: record.provider, interfaceName: record.interfaceName,
    monitorId: record.monitorId, port: record.port, scale: record.scale, clip: record.clip, address: record.address,
    state: record.state === 'failed' ? 'failed' : record.state, reason: record.reason, pid: record.pid,
    logPath: record.logPath, owned: true, legacyListener: null };
}

export async function startNetworkVnc(request: NetworkVncStartRequest): Promise<NetworkVncCell> {
  const current = activeDeps();
  if (!settingsLoaded) await loadSettings();
  if (!settings.enabled) throw new Error('network-vnc-opt-in-required');
  if (!Number.isInteger(request.port) || request.port < VNC_PORT_MIN || request.port > VNC_PORT_MAX) throw new Error('vnc-port-invalid');
  if (!safeIpv4(request.address) || !IFACE_NAME.test(request.interfaceName)) throw new Error('vnc-vpn-address-invalid');
  if (await current.probePort(request.address, request.port)) throw new Error('vnc-port-in-use');
  const existing = vncPorts.get(request.port);
  if (existing && existing.state !== 'stopped' && existing.state !== 'failed') throw new Error('vnc-port-already-owned');
  const [interfaces, monitors] = await Promise.all([detectNetworkVpnInterfaces(), readMonitors()]);
  const vpn = interfaces.find(item => item.interfaceName === request.interfaceName && item.ipv4 === request.address && (!request.provider || item.provider === request.provider));
  if (!vpn) throw new Error('vnc-vpn-interface-changed');
  const monitor = monitors.find(item => item.id === request.monitorId);
  if (!monitor) throw new Error('vnc-monitor-changed');
  const topology = linuxMonitorTopologyFingerprint(monitors);
  const auth = await createVncPasswordFile();
  const [freshVpns, freshMonitors] = await Promise.all([detectNetworkVpnInterfaces(), readMonitors()]);
  if (!freshVpns.some(item => item.interfaceName === vpn.interfaceName && item.ipv4 === vpn.ipv4) ||
      linuxMonitorTopologyFingerprint(freshMonitors) !== topology || !freshMonitors.some(item => item.id === monitor.id) ||
      await current.probePort(vpn.ipv4, request.port)) {
    await fs.rm(auth.directory, { recursive: true, force: true }).catch(() => undefined);
    throw new Error('vnc-network-monitor-or-port-changed-before-bind');
  }
  const clip = `${monitor.width}x${monitor.height}+${monitor.x}+${monitor.y}`;
  const scale = settings.scales[vpn.provider];
  const args = ['-display', current.env.DISPLAY!, '-listen', vpn.ipv4, '-rfbport', String(request.port), '-rfbauth', auth.file,
    '-forever', '-shared', '-no6', '-xrandr', '-clip', clip, '-scale', String(scale), '-noxdamage'];
  let child: ChildProcess;
  const logPath = path.join(current.userDataDir, 'network-vnc', `x11vnc-${request.port}.log`);
  await fs.mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 });
  try {
    child = current.spawn('x11vnc', args, { shell: false, windowsHide: true, detached: process.platform !== 'win32', env: childEnvironment(current.env), stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    await fs.rm(auth.directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  const record: VncRecord = { port: request.port, child, state: 'starting', pid: child.pid ?? -1, address: vpn.ipv4,
    interfaceName: vpn.interfaceName, provider: vpn.provider, monitorId: monitor.id, topology, startedAt: Date.now(),
    passwordDir: auth.directory, stopping: false, reason: null, scale, clip, logPath };
  const appendLog = (chunk: Buffer) => { const line = chunk.toString('utf8').replace(/[\r\n]+/g, ' ').slice(0, 1000); void fs.appendFile(logPath, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }).catch(() => undefined); };
  child.stdout?.on('data', appendLog); child.stderr?.on('data', appendLog);
  vncPorts.set(request.port, record);
  child.once('spawn', () => { if (record.state === 'starting') record.state = 'running'; });
  child.once('error', () => { record.state = 'failed'; record.reason = 'process-exited'; void fs.rm(record.passwordDir, { recursive: true, force: true }); });
  child.once('exit', code => {
    record.state = record.stopping ? 'stopped' : 'failed';
    record.reason = record.stopping ? null : code === 0 ? 'process-exited' : 'port-conflict';
    void fs.rm(record.passwordDir, { recursive: true, force: true });
    logInfo(`network-vnc: port ${record.port} ${record.state}`);
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('vnc-start-timeout')), 2500);
    child.once('spawn', () => { clearTimeout(timer); resolve(); });
    child.once('error', () => { clearTimeout(timer); reject(new Error('vnc-start-failed')); });
    child.once('exit', () => { clearTimeout(timer); reject(new Error('vnc-exited-during-start')); });
  }).catch(async error => { await stopRecord(record); throw error; });
  await persistSettings();
  logInfo(`network-vnc: VNC process started (port ${request.port}, ${vpn.provider}, ${vpn.interfaceName}, ${vpn.ipv4})`);
  return cellFromRecord(record);
}

async function stopRecord(record: VncRecord): Promise<void> {
  if (record.stopping || record.state === 'stopped') return;
  record.stopping = true;
  record.state = 'stopping';
  try {
    if (process.platform !== 'win32' && record.pid > 1) process.kill(-record.pid, 'SIGTERM');
    else record.child.kill('SIGTERM');
  } catch { record.child.kill('SIGTERM'); }
  await Promise.race([new Promise<void>(resolve => record.child.once('exit', () => resolve())), new Promise<void>(resolve => {
    const timer = setTimeout(() => resolve(), 2_000); timer.unref?.();
  })]);
  if (record.child.exitCode === null && record.child.signalCode === null) {
    try { if (process.platform !== 'win32' && record.pid > 1) process.kill(-record.pid, 'SIGKILL'); else record.child.kill('SIGKILL'); }
    catch { record.child.kill('SIGKILL'); }
  }
  await fs.rm(record.passwordDir, { recursive: true, force: true }).catch(() => undefined);
  record.state = 'stopped';
  record.reason = null;
}
export async function stopNetworkVnc(port?: number): Promise<void> {
  const rows = [...vncPorts.values()].filter(record => port === undefined || record.port === port);
  await Promise.all(rows.map(stopRecord));
  logInfo(`network-vnc: stopped ${rows.length} VNC process(es)`);
}

export async function readNetworkVncLog(port: number): Promise<string> {
  if (!Number.isInteger(port) || port < VNC_PORT_MIN || port > VNC_PORT_MAX) throw new Error('vnc-port-invalid');
  const filename = path.join(activeDeps().userDataDir, 'network-vnc', `x11vnc-${port}.log`);
  try { const stat = await fs.lstat(filename); if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024) throw new Error('vnc-log-unsafe'); return (await fs.readFile(filename, 'utf8')).slice(-32_000); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
}

async function persistSettings(): Promise<void> {
  const current = activeDeps();
  const filename = path.join(current.userDataDir, 'network-vnc.json');
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const run = writeQueue.then(async () => {
    await fs.mkdir(current.userDataDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(temporary, JSON.stringify({ version: 2, ...settings }) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, filename);
    await fs.chmod(filename, 0o600);
  });
  writeQueue = run.then(() => undefined, () => undefined);
  try { await run; } finally { await fs.rm(temporary, { force: true }).catch(() => undefined); }
}
async function loadSettings(): Promise<void> {
  const filename = path.join(activeDeps().userDataDir, 'network-vnc.json');
  try {
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096 || (stat.mode & 0o077) !== 0) throw new Error('unsafe-settings');
    const raw = JSON.parse(await fs.readFile(filename, 'utf8')) as Record<string, unknown>;
    if (raw.version !== 2 || typeof raw.enabled !== 'boolean' || typeof raw.startWithApp !== 'boolean' || !raw.basePorts || !raw.scales) throw new Error('invalid-settings');
    const basePorts = raw.basePorts as Record<string, number>; const scales = raw.scales as Record<string, number>;
    for (const provider of ['wireguard','tailscale','zerotier'] as const) if (!Number.isInteger(basePorts[provider]) || basePorts[provider]! < 5900 || basePorts[provider]! > 5997 || typeof scales[provider] !== 'number' || scales[provider]! < 0.25 || scales[provider]! > 1) throw new Error('invalid-settings');
    settings = { enabled: raw.enabled, startWithApp: raw.startWithApp && raw.enabled, basePorts: { wireguard: basePorts.wireguard!, tailscale: basePorts.tailscale!, zerotier: basePorts.zerotier! }, scales: { wireguard: scales.wireguard!, tailscale: scales.tailscale!, zerotier: scales.zerotier! } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logWarn('network-vnc: settings unavailable; defaults retained');
    settings = { ...DEFAULT_SETTINGS };
  }
  settingsLoaded = true;
}
export function initNetworkVnc(userDataDir: string): void {
  deps = { ...realDeps, userDataDir, env: process.env };
  settings = { ...DEFAULT_SETTINGS };
  settingsLoaded = false;
  writeQueue = Promise.resolve();
}
export async function configureNetworkVnc(patch: NetworkVncSettingsPatch): Promise<NetworkVncSettings> {
  if (!settingsLoaded) await loadSettings();
  const next: NetworkVncSettings = { ...settings, ...patch, basePorts: { ...settings.basePorts, ...patch.basePorts }, scales: { ...settings.scales, ...patch.scales }, ...(patch.enabled === false ? { startWithApp: false } : {}) };
  for (const provider of ['wireguard','tailscale','zerotier'] as const) if (!Number.isInteger(next.basePorts[provider]) || next.basePorts[provider] < 5900 || next.basePorts[provider] > 5997 || next.scales[provider] < 0.25 || next.scales[provider] > 1) throw new Error('vnc-network-settings-invalid');
  if (next.startWithApp && !next.enabled) throw new Error('vnc-start-with-app-requires-opt-in');
  settings = next;
  await persistSettings();
  if (!settings.enabled) await stopNetworkVnc();
  return { ...settings };
}
async function detectLegacyListeners(): Promise<NetworkVncLegacyListener[]> {
  const current = activeDeps();
  let output: string;
  try { output = (await current.run('ss', ['-ltnp'], undefined, 4_000)).stdout.toString('utf8'); }
  catch { return []; }
  const found: NetworkVncLegacyListener[] = [];
  for (const line of output.split(/\r?\n/).slice(1, 300)) {
    if (!/x11vnc/.test(line)) continue;
    const portMatch = /(?:\]|:)(59\d{2})\s/.exec(line);
    const pidMatch = /pid=(\d+)/.exec(line);
    const addressMatch = /(?:\*|0\.0\.0\.0|\[::\]|(\d{1,3}(?:\.\d{1,3}){3})):(59\d{2})\s/.exec(line);
    if (!portMatch || !pidMatch || !addressMatch) continue;
    const port = Number(portMatch[1]); const pid = Number(pidMatch[1]);
    if (port < VNC_PORT_MIN || port > VNC_PORT_MAX || pid <= 1) continue;
    let cmdline = '';
    try { cmdline = (await current.run('ps', ['-p', String(pid), '-o', 'args='], undefined, 2_000)).stdout.toString('utf8').trim(); } catch { continue; }
    if (!/^x11vnc(?:\s|$)/.test(cmdline) || /(?:^|\s)-rfbauth(?:\s|$)/.test(cmdline) || /(?:^|\s)-storepasswd(?:\s|$)/.test(cmdline)) continue;
    const address = addressMatch[1] ?? '0.0.0.0';
    const iface = (await detectNetworkVpnInterfaces()).find(item => item.ipv4 === address);
    found.push({ port, pid, command: 'x11vnc (legacy, no rfbauth)', address, interfaceName: iface?.interfaceName ?? 'unknown', state: 'active-outside-chatmarks-no-password', takeoverAllowed: true });
  }
  return found;
}

function makeMatrixCells(vpns: NetworkVpnInterface[], monitors: LinuxMonitorInfo[], records: VncRecord[], legacy: NetworkVncLegacyListener[]): NetworkVncCell[] {
  const rows = vpns.filter(vpn => vpn.interfaceName === NETWORK_VNC_DEFAULTS.networks.wireguard.interfaceName ||
    vpn.interfaceName === NETWORK_VNC_DEFAULTS.networks.tailscale.interfaceName || vpn.provider === 'zerotier');
  const cells: NetworkVncCell[] = [];
  for (const vpn of rows) {
    const defaults = NETWORK_VNC_DEFAULTS.networks[vpn.provider];
    const base = settings.basePorts[vpn.provider] ?? defaults.basePort;
    const scale = settings.scales[vpn.provider] ?? defaults.scale;
    for (const [index, monitorName] of NETWORK_VNC_DEFAULTS.monitors.entries()) {
      const monitor = monitors.find(item => item.id === monitorName || item.name === monitorName);
      const port = base + index;
      const record = records.find(item => item.port === port && item.interfaceName === vpn.interfaceName && item.monitorId === (monitor?.id ?? monitorName));
      const old = legacy.find(item => item.port === port);
      const clip = monitor ? `${monitor.width}x${monitor.height}+${monitor.x}+${monitor.y}` : '';
      cells.push(record ? cellFromRecord(record) : {
        id: `${vpn.interfaceName}:${monitorName}`, provider: vpn.provider, interfaceName: vpn.interfaceName, monitorId: monitorName,
        port, scale, clip, address: vpn.ipv4, state: old ? 'legacy' : monitor ? 'stopped' : 'skipped',
        reason: old ? 'listener-outside-chatmarks-without-password' : monitor ? null : 'monitor-unavailable',
        pid: old?.pid ?? null, logPath: path.join(activeDeps().userDataDir, 'network-vnc', `x11vnc-${port}.log`),
        owned: false, legacyListener: old ?? null
      });
    }
  }
  return cells;
}

export async function startNetworkVncBulk(request: NetworkVncBulkStartRequest): Promise<NetworkVncCell[]> {
  const status = await networkVncStatus();
  if (!settings.enabled) throw new Error('network-vnc-opt-in-required');
  const selected = status.cells.filter(cell => request.scope === 'all' || cell.provider === request.provider);
  const results: NetworkVncCell[] = [];
  for (const cell of selected) {
    if (cell.state === 'legacy') { results.push(cell); continue; }
    if (cell.state === 'skipped' || !cell.address || !cell.clip) { results.push(cell); continue; }
    try { results.push(await startNetworkVnc({ interfaceName: cell.interfaceName, address: cell.address, monitorId: cell.monitorId, port: cell.port, provider: cell.provider })); }
    catch (error) { results.push({ ...cell, state: 'failed', reason: error instanceof Error ? error.message : 'start-failed' }); }
  }
  return results;
}

export async function takeoverLegacyNetworkVnc(request: NetworkVncTakeoverRequest): Promise<NetworkVncCell> {
  if (request.confirm !== true || !Number.isInteger(request.pid) || request.pid <= 1) throw new Error('legacy-takeover-confirmation-required');
  const legacy = (await detectLegacyListeners()).find(item => item.port === request.port && item.pid === request.pid);
  if (!legacy) throw new Error('legacy-listener-changed');
  const current = activeDeps();
  const cmdline = (await current.run('ps', ['-p', String(request.pid), '-o', 'args='], undefined, 2_000)).stdout.toString('utf8').trim();
  if (!/^x11vnc(?:\s|$)/.test(cmdline) || /(?:^|\s)-rfbauth(?:\s|$)/.test(cmdline)) throw new Error('legacy-process-identity-changed');
  const listeners = await detectLegacyListeners();
  if (!listeners.some(item => item.port === request.port && item.pid === request.pid)) throw new Error('legacy-listener-changed');
  current.killPid(request.pid, 'SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 200));
  if ((await detectLegacyListeners()).some(item => item.port === request.port && item.pid === request.pid)) throw new Error('legacy-process-did-not-stop');
  const status = await networkVncStatus();
  const cell = status.cells.find(item => item.port === request.port && item.interfaceName === legacy.interfaceName);
  if (!cell?.address) throw new Error('legacy-vpn-address-unavailable');
  return startNetworkVnc({ interfaceName: cell.interfaceName, address: cell.address, monitorId: cell.monitorId, port: cell.port, provider: cell.provider });
}

export async function networkVncStatus(): Promise<NetworkVncStatus> {
  if (!settingsLoaded) await loadSettings();
  const platformSupported = process.platform === 'linux';
  const display = activeDeps().env.DISPLAY;
  const x11Available = platformSupported && !!display && X11_NAME.test(display) && activeDeps().env.XDG_SESSION_TYPE !== 'wayland';
  const [vpnInterfaces, monitors, legacyListeners] = await Promise.all([
    platformSupported ? detectNetworkVpnInterfaces() : Promise.resolve([]),
    x11Available ? readMonitors().catch(() => []) : Promise.resolve([]),
    platformSupported ? detectLegacyListeners() : Promise.resolve([])
  ]);
  for (const record of vncPorts.values()) {
    if (record.state !== 'running') continue;
    if (linuxMonitorTopologyFingerprint(monitors) !== record.topology || !vpnInterfaces.some(vpn => vpn.interfaceName === record.interfaceName && vpn.ipv4 === record.address)) {
      record.reason = 'network-or-monitor-changed'; void stopRecord(record);
    }
  }
  const cells = makeMatrixCells(vpnInterfaces, monitors, [...vncPorts.values()], legacyListeners);
  const rows = [...new Map(vpnInterfaces.map(vpn => [vpn.interfaceName, vpn])).values()].map(vpn => ({
    provider: vpn.provider, interfaceName: vpn.interfaceName, address: vpn.ipv4, scale: settings.scales[vpn.provider],
    basePort: settings.basePorts[vpn.provider], clipByMonitor: Object.fromEntries(cells.filter(cell => cell.interfaceName === vpn.interfaceName).map(cell => [cell.monitorId, cell.clip]))
  }));
  return { platformSupported, x11Available, settings: { ...settings, basePorts: { ...settings.basePorts }, scales: { ...settings.scales } },
    vpnInterfaces, monitors, rows, cells, ports: cells, legacyListeners,
    requiredVaultEntries: { wireguardConfigPrefix: NETWORK_VNC_VAULT.wireguardPrefix, vncPasswordName: NETWORK_VNC_VAULT.password } };
}

export async function startNetworkVncOnAppStart(): Promise<void> {
  if (!settingsLoaded) await loadSettings();
  if (!settings.enabled || !settings.startWithApp) return;
  try { await startNetworkVncBulk({ scope: 'all' }); }
  catch { logWarn('network-vnc: auto-start failed; VNC remains stopped'); }
}

/** Test-only injection: every filesystem and child process remains inside the supplied fixture. */
export function configureNetworkVncForTests(overrides: Partial<NetworkVncDeps> & { userDataDir: string } | null): void {
  if (!overrides) { deps = null; settingsLoaded = false; settings = { ...DEFAULT_SETTINGS }; vncPorts.clear(); return; }
  deps = { ...realDeps, ...overrides };
  settings = { ...DEFAULT_SETTINGS };
  settingsLoaded = false;
  writeQueue = Promise.resolve();
}
