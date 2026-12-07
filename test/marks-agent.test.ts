import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/test/app' } }));
import {
  MARKS_AGENT_ROOT_INSTALL_SCRIPT,
  marksAgentAction, marksAgentCancelLogin, marksAgentLogin, marksAgentOpenDeviceApproval, marksAgentStatus,
  setMarksAgentOpsForTests
} from '../src/main/marks-agent.js';

const packageFile = new URL('../resources/marks-agent/linux/x64/marks-agent_0.7.63-1_amd64.deb', import.meta.url);
const packageBytesPromise = readFile(packageFile);
const packageVersion = '0.7.63-1';
const packageDigestPromise = packageBytesPromise.then(bytes => createHash('sha256').update(bytes).digest('hex'));
const manifest = async (): Promise<Buffer> => Buffer.from(JSON.stringify({
  version: packageVersion, file: `marks-agent_${packageVersion}_amd64.deb`, sha256: await packageDigestPromise
}));
const resourceReads = async (file: string): Promise<Buffer> => file.endsWith('/manifest.json') ? manifest() : packageBytesPromise;
const status = (patch: Record<string, unknown> = {}): string => JSON.stringify({
  version: '0.7.59', package_version: '0.7.59-1', service_state: 'inactive', service_active: false,
  host_id: null, logged_in: false, inference_credential_present: false, inference_plan: null, last_heartbeat_at: null,
  ...patch
});

class FakeAgentChild extends EventEmitter {
  stdout = new PassThrough();
  kill = vi.fn(() => true);
  finish(code: number | null, signal: NodeJS.Signals | null = null): void { this.emit('close', code, signal); }
}

function owner(): WebContents {
  const target = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: vi.fn() });
  return target as unknown as WebContents;
}

afterEach(() => setMarksAgentOpsForTests(null));

describe('Marks Agent main-process owner', () => {
  it('reports not installed without running a system command when the binary is absent', async () => {
    const exec = vi.fn();
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => false, exec, readFile: resourceReads });
    await expect(marksAgentStatus()).resolves.toMatchObject({ supported: true, installed: false, availablePackageVersion: packageVersion, serviceActive: false, hostId: null });
    expect(exec).not.toHaveBeenCalled();
  });

  it('uses only status --json and exposes its validated non-secret projection', async () => {
    const exec = vi.fn(async (file: string) => ({ stdout: file === '/usr/bin/systemctl' ? 'enabled\n' : status({ service_state: 'active', service_active: true, host_id: 'host-123', logged_in: true,
      inference_credential_present: true, inference_plan: 'full', last_heartbeat_at: 1796300374599 }), stderr: 'secret must not escape' }));
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true, exec, readFile: resourceReads });
    await expect(marksAgentStatus()).resolves.toMatchObject({ supported: true, installed: true, serviceActive: true,
      availablePackageVersion: packageVersion, serviceEnabled: true, hostId: 'host-123', loggedIn: true, inferenceCredentialPresent: true, inferencePlan: 'full', lastHeartbeatAt: 1796300374599 });
    expect(exec).toHaveBeenCalledWith('/usr/bin/marks_agent', ['status', '--json'], 8_000);
    expect(exec).toHaveBeenCalledWith('/usr/bin/systemctl', ['is-enabled', 'marks-agent.service'], 8_000);
  });

  it('rejects malformed status without exposing the raw process output', async () => {
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true, readFile: resourceReads,
      exec: async () => ({ stdout: '{"token":"private"}', stderr: '' }) });
    await expect(marksAgentStatus()).rejects.toThrow('Marks Agent returned an incomplete status.');
  });

  it('does not request elevation when the bundled package digest is wrong', async () => {
    const exec = vi.fn(async () => ({ stdout: status({ package_version: '0.7.58-1' }), stderr: '' }));
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true, exec,
      readFile: async file => file.endsWith('/manifest.json') ? manifest() : Buffer.from('wrong package') });
    await expect(marksAgentAction('install')).rejects.toThrow('failed its integrity check');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec).not.toHaveBeenCalledWith('/usr/bin/pkexec', expect.anything(), expect.anything());
  });

  it('asks PolicyKit to install only the fixed, SHA-verified resource snapshot', async () => {
    const calls: Array<[string, string[]]> = [];
    let statusReads = 0;
    setMarksAgentOpsForTests({
      platform: 'linux', arch: 'x64', resourcesPath: '/fixed/resources/marks-agent', exists: async () => true,
      packagePath: file => `/fixed/resources/marks-agent/${file}`,
      readFile: resourceReads,
      exec: async (file, args) => {
        calls.push([file, args]);
        if (file === '/usr/bin/marks_agent') {
          statusReads += 1;
          return { stdout: status({ package_version: statusReads > 1 ? packageVersion : '0.7.58-1' }), stderr: '' };
        }
        if (file === '/usr/bin/systemctl') return { stdout: 'enabled\n', stderr: '' };
        return { stdout: '', stderr: '' };
      }
    });
    await marksAgentAction('install');
    const installCall = calls.find(([file, args]) => file === '/usr/bin/pkexec' && args[0] === '/usr/bin/python3');
    expect(installCall?.[1]).toEqual(['/usr/bin/python3', '-c', MARKS_AGENT_ROOT_INSTALL_SCRIPT,
      `/fixed/resources/marks-agent/marks-agent_${packageVersion}_amd64.deb`, packageVersion, await packageDigestPromise]);
    expect(installCall?.[1]).not.toContain('/usr/bin/apt-get');
    expect(MARKS_AGENT_ROOT_INSTALL_SCRIPT).toContain('["/usr/bin/dpkg", "--compare-versions", installed, "ge", target_version]');
  });

  it.each(['0.7.63-1', '0.7.63-2', '0.7.64-1'])('refuses to replace equal or newer installed package %s', async package_version => {
    const exec = vi.fn(async () => ({ stdout: status({ package_version }), stderr: '' }));
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true, exec, readFile: resourceReads });
    await expect(marksAgentAction('install')).rejects.toThrow('already up to date or newer');
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec).not.toHaveBeenCalledWith('/usr/bin/pkexec', expect.anything(), expect.anything());
  });

  it('does not request administrator permission when the installed version cannot be verified', async () => {
    const exec = vi.fn(async () => ({ stdout: status({ package_version: null }), stderr: '' }));
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true, exec, readFile: resourceReads });
    await expect(marksAgentAction('install')).rejects.toThrow('version cannot be verified');
    expect(exec).not.toHaveBeenCalledWith('/usr/bin/pkexec', expect.anything(), expect.anything());
  });

  it('uses fixed systemd arguments and never accepts a renderer command', async () => {
    const calls: Array<[string, string[]]> = [];
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true, readFile: resourceReads,
      exec: async (file, args) => { calls.push([file, args]); return { stdout: file === '/usr/bin/systemctl' && args[0] === 'is-enabled' ? 'disabled\n' : status(), stderr: '' }; } });
    await marksAgentAction('start');
    expect(calls).toContainEqual(['/usr/bin/pkexec', ['/usr/bin/systemctl', 'start', 'marks-agent.service']]);
  });

  it.each(['enable', 'disable'] as const)('runs fixed systemctl %s action', async action => {
    const calls: Array<[string, string[]]> = [];
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true, readFile: resourceReads,
      exec: async (file, args) => { calls.push([file, args]); return { stdout: file === '/usr/bin/systemctl' && args[0] === 'is-enabled' ? 'disabled\n' : status(), stderr: '' }; } });
    await marksAgentAction(action);
    expect(calls).toContainEqual(['/usr/bin/pkexec', ['/usr/bin/systemctl', action, 'marks-agent.service']]);
  });

  it('streams a validated device code, opens only its exact approval URL and confirms only after exit 0', async () => {
    const child = new FakeAgentChild();
    const target = owner();
    const spawn = vi.fn(() => child as any);
    const open = vi.fn(async () => undefined);
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true,
      exec: async () => ({ stdout: status(), stderr: '' }), spawn, openDeviceApproval: open });
    const login = marksAgentLogin(target);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    const expires = Math.floor(Date.now() / 1000) + 60;
    const url = 'https://marks.ia.br/cliente/auth/device?user_code=ABCD-EFGH';
    const deviceLine = JSON.stringify({ event: 'device_code', url, user_code: 'ABCD-EFGH', expires }) + '\n';
    child.stdout.write(deviceLine.slice(0, -4));
    await new Promise<void>(resolve => setTimeout(resolve, 10));
    expect(target.send).not.toHaveBeenCalledWith('marksAgent:login-event', expect.objectContaining({ type: 'device-code' }));
    child.stdout.write(deviceLine.slice(-4));
    await vi.waitFor(() => expect(target.send).toHaveBeenCalledWith('marksAgent:login-event', { type: 'device-code', userCode: 'ABCD-EFGH', expiresAt: expires * 1000 }));
    await marksAgentOpenDeviceApproval(target);
    expect(open).toHaveBeenCalledWith(url);
    child.stdout.write(JSON.stringify({ event: 'approved', host_id: 'host-123', host_alias: 'workstation', modules: { guardian: true },
      inference_credential_present: true, inference_plan: 'full' }) + '\n');
    await new Promise<void>(resolve => setTimeout(resolve, 10));
    child.finish(0);
    await expect(login).resolves.toBe(true);
    expect(target.send).toHaveBeenCalledWith('marksAgent:login-event', { type: 'approved', hostId: 'host-123', hostAlias: 'workstation',
      inferenceCredentialPresent: true, inferencePlan: 'full' });
  });

  it('rejects an approval URL outside the exact Marks device page', async () => {
    const child = new FakeAgentChild(); const target = owner();
    const spawn = vi.fn(() => child as any);
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true,
      exec: async () => ({ stdout: status(), stderr: '' }), spawn });
    const login = marksAgentLogin(target);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    child.stdout.write(JSON.stringify({ event: 'device_code', url: 'https://evil.example/cliente/auth/device?user_code=ABCD-EFGH',
      user_code: 'ABCD-EFGH', expires: Math.floor(Date.now() / 1000) + 60 }) + '\n');
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith('SIGTERM'));
    child.finish(null, 'SIGTERM');
    await expect(login).resolves.toBe(false);
    expect(target.send).toHaveBeenCalledWith('marksAgent:login-event', { type: 'error', code: 'LOGIN_PROTOCOL_INVALID' });
  });

  it('does not call a reported approval successful when the process exits nonzero', async () => {
    const child = new FakeAgentChild(); const target = owner();
    const spawn = vi.fn(() => child as any);
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true,
      exec: async () => ({ stdout: status(), stderr: '' }), spawn });
    const login = marksAgentLogin(target);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    child.stdout.write(JSON.stringify({ event: 'approved', host_id: 'host-123', inference_credential_present: false, inference_plan: null }) + '\n');
    await new Promise<void>(resolve => setTimeout(resolve, 10));
    child.finish(1);
    await expect(login).resolves.toBe(false);
    expect(target.send).toHaveBeenCalledWith('marksAgent:login-event', { type: 'error', code: 'LOGIN_FAILED' });
    expect(target.send).not.toHaveBeenCalledWith('marksAgent:login-event', expect.objectContaining({ type: 'approved' }));
  });

  it('passes through only a bounded agent error code, without raw process output', async () => {
    const child = new FakeAgentChild(); const target = owner();
    const spawn = vi.fn(() => child as any);
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true,
      exec: async () => ({ stdout: status(), stderr: '' }), spawn });
    const login = marksAgentLogin(target);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    child.stdout.write(JSON.stringify({ event: 'error', code: 'AUTH_REJECTED', secret: 'must-not-cross' }) + '\n');
    await vi.waitFor(() => expect(target.send).toHaveBeenCalledWith('marksAgent:login-event', { type: 'error', code: 'AUTH_REJECTED' }));
    child.finish(1);
    await expect(login).resolves.toBe(false);
    expect(target.send).toHaveBeenCalledTimes(1);
    const sentCalls = (target.send as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    expect(JSON.stringify(sentCalls)).not.toContain('must-not-cross');
  });

  it('cancels only the exact window-owned login', async () => {
    const child = new FakeAgentChild(); const target = owner(); const other = owner();
    const spawn = vi.fn(() => child as any);
    setMarksAgentOpsForTests({ platform: 'linux', arch: 'x64', exists: async () => true,
      exec: async () => ({ stdout: status(), stderr: '' }), spawn });
    const login = marksAgentLogin(target);
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
    expect(marksAgentCancelLogin(other)).toBe(false);
    expect(marksAgentCancelLogin(target)).toBe(true);
    child.finish(null, 'SIGTERM');
    await expect(login).resolves.toBe(false);
    expect(target.send).toHaveBeenCalledWith('marksAgent:login-event', { type: 'cancelled' });
  });
});
