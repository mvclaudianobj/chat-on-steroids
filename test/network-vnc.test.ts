import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, stat, mkdir, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { configureNetworkVncForTests, networkVncStatus, configureNetworkVnc, connectNetworkVpn, startNetworkVnc, stopNetworkVnc } from '../src/main/network-vnc.js';

let home = '';
const commands: Array<{ binary: string; args: string[]; input?: Buffer }> = [];
let secret = 'passw0rd';
let capturedConfig = '';
let capturedConfigMode = 0;
let capturedVncArgs: string[] = [];
let simulateIpRace = false; let probeCalls = 0;
const xrandr = 'Screen 0: minimum 320 x 200, current 5120 x 1095, maximum 16384 x 16384\nDP-1-0 connected primary 1280x1024+0+15 (normal)\neDP-1 connected 1920x1080+1280+0 (normal)\nHDMI-1-0 connected 1920x1080+3200+0 (normal)';
async function setup() {
  home = await mkdtemp(join(tmpdir(), 'network-vnc-home-'));
  const fakeBin = join(home, 'bin'); await mkdir(fakeBin, { mode: 0o700 });
  const fake = async (name: string, body: string) => { const file = join(fakeBin, name); await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 }); await chmod(file, 0o700); };
  await fake('ip', `printf '%s' '${JSON.stringify([{ifname:'wg0',addr_info:[{family:'inet',scope:'global',local:'10.66.0.7'}]},{ifname:'tailscale0',addr_info:[{family:'inet',scope:'global',local:'100.100.0.8'}]},{ifname:'ztabc123',addr_info:[{family:'inet',scope:'global',local:'10.147.20.2'}]}])}'`);
  await fake('wg', `printf 'wg0\n'`);
  await fake('zerotier-cli', `printf '%s' '[{\"status\":\"OK\",\"portDeviceName\":\"ztabc123\",\"nwid\":\"0123456789abcdef\",\"assignedAddresses\":[\"10.147.20.2/16\"]}]'`);
  await fake('tailscale', `printf '%s' '{\"Self\":{\"TailscaleIPs\":[\"100.100.0.8\"]}}'`);
  await fake('xrandr', `if [ "$1" = "--listmonitors" ]; then printf 'Monitors: 3\n 0: +*DP-1-0 1280/300x1024/240+0+15 DP-1-0\n 1: +eDP-1 1920/300x1080/240+1280+0 eDP-1\n 2: +HDMI-1-0 1920/300x1080/240+3200+0 HDMI-1-0\n'; else printf '%s' '${xrandr}'; fi`);
  await fake('x11vnc', `if [ "$1" = "-storepasswd" ]; then cat >/dev/null; mkdir -p "$HOME/.vnc"; printf '12345678' > "$HOME/.vnc/passwd"; exit 0; fi; while :; do sleep 1; done`);
  await fake('ss', `if [ -f "$HOME/legacy-listener" ]; then printf 'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\nLISTEN 0 5 10.66.0.7:5904 0.0.0.0:* users:((\"x11vnc\",pid=1234,fd=3))\n'; else printf 'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n'; fi`);
  await fake('ps', `printf 'x11vnc -display :0 -rfbport 5904 -forever\n'`);
  await fake('pkexec', `printf '%s\n' "$@" > "$HOME/pkexec-args"; if [ -f "$3" ]; then cat "$3" > "$HOME/wg-config-captured"; stat -c '%a' "$3" > "$HOME/wg-config-mode"; fi`);
  commands.length = 0; capturedConfig = ''; capturedConfigMode = 0; capturedVncArgs = []; simulateIpRace = false; probeCalls = 0;
  // init resets to real deps; reapply test seam after initialization.
  configureNetworkVncForTests({ userDataDir: home, env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOME: home, DISPLAY: ':fixture', XDG_SESSION_TYPE: 'x11' },
    isRoot: () => false, tmpdir: () => home, killPid: async (pid: number) => { if (pid === 1234) await rm(join(home, 'legacy-listener'), { force: true }); }, readSecret: async name => name === 'network/vnc/password' ? secret : '[Interface]\nPrivateKey = ' + 'A'.repeat(43) + '=\nAddress = 10.8.0.2/32\n[Peer]\nPublicKey = ' + 'B'.repeat(43) + '=\nAllowedIPs = 10.0.0.0/8\nEndpoint = 192.0.2.10:51820\n',
    probePort: async () => simulateIpRace && ++probeCalls === 2,
    run: async (binary, args, input, _timeout, envOverride) => { commands.push({ binary, args, input }); if (binary === 'pkexec') { capturedConfig = await readFile(args[2]!, 'utf8'); capturedConfigMode = (await stat(args[2]!)).mode & 0o777; } const { spawnSync } = await import('node:child_process'); const result = spawnSync(binary, args, { env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOME: home, ...envOverride }, input, timeout: 5000, maxBuffer: 262144 }); if (result.status !== 0) throw new Error('fake-command-failed'); return { stdout: Buffer.from(result.stdout), exitCode: 0 }; },
    spawn: ((binary: string, args: string[], options: any) => { capturedVncArgs = args; return spawn(binary, args, options); }) as any
  });
}
afterEach(async () => { configureNetworkVncForTests(null); if (home) await rm(home, { recursive: true, force: true }); home = ''; });

describe('Network/VNC backend', () => {
  it('defaults disabled and detects only live IPv4 addresses on VPN adapters', async () => {
    await setup();
    const status = await networkVncStatus();
    expect(status.settings).toMatchObject({ enabled: false, startWithApp: false });
    expect(status.vpnInterfaces.map(item => [item.provider, item.interfaceName, item.ipv4])).toEqual([
      ['tailscale', 'tailscale0', '100.100.0.8'], ['wireguard', 'wg0', '10.66.0.7'], ['zerotier', 'ztabc123', '10.147.20.2']
    ]);
    expect(status.monitors.map(item => item.id)).toEqual(['DP-1-0', 'eDP-1', 'HDMI-1-0']);
    expect(status.cells.filter(cell => cell.interfaceName === 'wg0').map(cell => [cell.port, cell.monitorId, cell.scale, cell.clip])).toEqual([[5904,'DP-1-0',1,'1280x1024+0+15'],[5905,'eDP-1',1,'1920x1080+1280+0'],[5906,'HDMI-1-0',1,'1920x1080+3200+0']]);
    expect(status.cells.filter(cell => cell.interfaceName === 'tailscale0').map(cell => [cell.port, cell.monitorId, cell.scale])).toEqual([[5907,'DP-1-0',0.75],[5908,'eDP-1',0.75],[5909,'HDMI-1-0',0.75]]);
  });
  it('reads WireGuard config only from vault and writes it to a private temporary file for pkexec', async () => {
    await setup();
    await connectNetworkVpn({ provider: 'wireguard', interfaceName: 'wg0' });
    const call = commands.find(item => item.binary === 'pkexec');
    expect(call?.args[0]).toBe('wg-quick');
    expect(call?.args[1]).toBe('up');
    const file = call?.args[2];
    expect(file).toMatch(/network-vnc-home-.*wg0\.conf$/);
    expect(capturedConfig).toContain('PrivateKey');
    expect(capturedConfigMode).toBe(0o600);
    expect(call?.args.join(' ')).not.toContain('AAAA');
    expect(commands.find(item => item.binary === 'pkexec')?.input).toBeUndefined();
  });
  it('starts opt-in VNC on selected VPN IPv4 and removes private auth file on stop', async () => {
    await setup();
    await configureNetworkVnc({ enabled: true, basePorts: { wireguard: 5901 } });
    const started = await startNetworkVnc({ interfaceName: 'wg0', address: '10.66.0.7', monitorId: 'DP-1-0', port: 5901 });
    expect(started).toMatchObject({ state: 'running', address: '10.66.0.7', interfaceName: 'wg0', monitorId: 'DP-1-0' });
    const vnc = commands.find(item => item.binary === 'x11vnc' && item.args[0] === '-storepasswd');
    expect(vnc?.args).toContain('-storepasswd');
    expect(capturedVncArgs).toContain('-listen');
    expect(capturedVncArgs).toContain('10.66.0.7');
    expect(capturedVncArgs).toContain('1280x1024+0+15');
    expect(capturedVncArgs).toContain('1');
    expect(capturedVncArgs).toContain('-rfbauth');
    expect(capturedVncArgs.join(' ')).not.toContain(secret);
    const authIndex = capturedVncArgs.indexOf('-rfbauth');
    expect(authIndex).toBeGreaterThan(-1);
    expect(await stat(capturedVncArgs[authIndex + 1]!).then(info => info.mode & 0o777)).toBe(0o600);
    await stopNetworkVnc(5901);
    expect((await networkVncStatus()).ports[0]?.state).toBe('stopped');
    expect((await readdir(home)).some(name => name.startsWith('chatmarks-vnc-'))).toBe(false);
  });
  it('reports legacy listener and requires explicit PID-bound takeover confirmation', async () => {
    await setup();
    await writeFile(join(home, 'legacy-listener'), 'yes');
    await configureNetworkVnc({ enabled: true });
    const status = await networkVncStatus();
    expect(status.cells.find(cell => cell.port === 5904)?.state).toBe('legacy');
    await expect((await import('../src/main/network-vnc.js')).takeoverLegacyNetworkVnc({ port: 5904, pid: 1234, confirm: false as true })).rejects.toThrow(/confirmation/);
    const adopted = await (await import('../src/main/network-vnc.js')).takeoverLegacyNetworkVnc({ port: 5904, pid: 1234, confirm: true });
    expect(adopted).toMatchObject({ port: 5904, state: 'running', address: '10.66.0.7', monitorId: 'DP-1-0' });
  });
  it('revalidates the VPN IPv4 and port immediately before binding', async () => {
    await setup(); await configureNetworkVnc({ enabled: true }); simulateIpRace = true;
    await expect(startNetworkVnc({ interfaceName: 'wg0', address: '10.66.0.7', monitorId: 'DP-1-0', port: 5904 })).rejects.toThrow(/changed-before-bind/);
    expect(capturedVncArgs).toEqual([]);
  });
  it('builds the six CEO default endpoints through bulk start', async () => {
    await setup(); await configureNetworkVnc({ enabled: true });
    const wg = await (await import('../src/main/network-vnc.js')).startNetworkVncBulk({ scope: 'network', provider: 'wireguard' });
    const ts = await (await import('../src/main/network-vnc.js')).startNetworkVncBulk({ scope: 'network', provider: 'tailscale' });
    expect(wg.map(cell => [cell.port, cell.monitorId, cell.scale])).toEqual([[5904,'DP-1-0',1],[5905,'eDP-1',1],[5906,'HDMI-1-0',1]]);
    expect(ts.map(cell => [cell.port, cell.monitorId, cell.scale])).toEqual([[5907,'DP-1-0',0.75],[5908,'eDP-1',0.75],[5909,'HDMI-1-0',0.75]]);
  });
  it('refuses start until opt-in and rejects public or non-VPN addresses', async () => {
    await setup();
    await expect(startNetworkVnc({ interfaceName: 'wg0', address: '10.66.0.7', monitorId: 'DP-1-0', port: 5900 })).rejects.toThrow(/opt-in/);
    await configureNetworkVnc({ enabled: true });
    await expect(startNetworkVnc({ interfaceName: 'eth0', address: '203.0.113.5', monitorId: 'DP-1-0', port: 5900 })).rejects.toThrow();
  });
});
