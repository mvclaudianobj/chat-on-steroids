import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readlinkSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const fixture = vi.hoisted(() => ({
  home: '', fail: false, latest: '1.2.3', commands: [] as string[][],
  claudeNativeReady: false, claudePostinstallCalls: 0, wslCommands: [] as string[][],
  pauseExec: '' as '' | 'npm' | 'node', enteredExec: null as (() => void) | null,
  childSignal: null as AbortSignal | null, childDetached: null as boolean | null
}));
vi.mock('electron', () => ({ app: { getPath: () => fixture.home } }));
vi.mock('../src/main/npm-release.js', () => ({
  NPM_REGISTRY: 'https://registry.npmjs.org/',
  fetchNpmVersion: vi.fn(async (name: string, version: string) => ({ name, version: version === 'latest' ? fixture.latest : version,
    tarball: `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version === 'latest' ? fixture.latest : version}.tgz`, integrity: 'sha512-synthetic' })),
  npmTarballUrl: (name: string, version: string) => `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`,
  downloadNpmTarball: vi.fn(async () => Buffer.from('verified fixture'))
}));
vi.mock('../src/main/upstream/install.js', () => ({
  localRunner: { run: vi.fn(async (_file: string, args: string[]) => ({
    stdout: args.at(-1) === '--version' ? (args.at(-2)?.endsWith('/claude') ?
      (fixture.claudeNativeReady ? '1.2.3 (Claude Code)\n' : '') : 'codex-cli 1.2.3\n') : '',
    stderr: args.at(-1) === '--version' && args.at(-2)?.endsWith('/claude') && !fixture.claudeNativeReady
      ? 'Error: claude native binary not installed (postinstall did not run)\n' : ''
  })) },
  wslRunner: { run: vi.fn(async (file: string, args: string[]) => {
    fixture.wslCommands.push([file, ...args]);
    if (args.includes('printenv') && args.includes('HOME')) return { stdout: '/home/test\n', stderr: '' };
    if (args.includes('printenv') && args.includes('PATH')) return { stdout: '/usr/bin:/bin\n', stderr: '' };
    if (file === '/usr/bin/wslpath') return { stdout: '/mnt/c/fixture/release.tgz\n', stderr: '' };
    if (file === '/usr/bin/sha512sum') {
      const { createHash } = await import('node:crypto');
      return { stdout: createHash('sha512').update('verified fixture').digest('hex') + '  release.tgz\n', stderr: '' };
    }
    if (args.includes('-p') && args.some(arg => arg.endsWith('/package.json')))
      return { stdout: '{"name":"@anthropic-ai/claude-code","version":"1.2.3"}\n', stderr: '' };
    if (args.some(arg => arg.endsWith('/install.cjs'))) fixture.claudeNativeReady = true;
    if (args.at(-1) === '--version') return { stdout: fixture.claudeNativeReady ? '1.2.3 (Claude Code)\n' : '', stderr: '' };
    return { stdout: '', stderr: '' };
  }) }, probeEnvironment: (home: string) => [`HOME=${home}`, 'PATH=/usr/bin:/bin']
}));
vi.mock('node:child_process', () => {
  const { EventEmitter } = require('node:events') as typeof import('node:events');
  const execFile = vi.fn();
  const simulate = async (file: string, args: string[], options?: { signal?: AbortSignal; detached?: boolean }) => {
    fixture.commands.push([file, ...args]);
    if (fixture.pauseExec === file) {
      fixture.childSignal = options?.signal ?? null;
      fixture.childDetached = options?.detached ?? null;
      fixture.enteredExec?.();
      await new Promise<never>((_resolve, reject) => {
        if (options?.signal?.aborted) { reject(new Error('synthetic child aborted')); return; }
        options?.signal?.addEventListener('abort', () => reject(new Error('synthetic child aborted')), { once: true });
      });
    }
    if (file === 'npm' && args[0] === 'install') {
      if (fixture.fail) throw new Error('synthetic npm failure');
      const prefix = args.find(arg => arg.startsWith('--prefix='))!.slice('--prefix='.length);
      const bin = path.join(prefix, 'node_modules/.bin/codex');
      mkdirSync(path.dirname(bin), { recursive: true });
      writeFileSync(bin, 'codex fixture', { mode: 0o755 });
      const claudePackage = path.join(prefix, 'node_modules/@anthropic-ai/claude-code');
      mkdirSync(claudePackage, { recursive: true });
      writeFileSync(path.join(claudePackage, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '1.2.3' }));
      writeFileSync(path.join(claudePackage, 'install.cjs'), '/* synthetic official fixture */');
      writeFileSync(path.join(prefix, 'node_modules/.bin/claude'), 'stub fixture', { mode: 0o755 });
    }
    if (file === 'node' && args[0]?.endsWith('/@anthropic-ai/claude-code/install.cjs')) {
      fixture.claudePostinstallCalls++;
      fixture.claudeNativeReady = true;
    }
    return { stdout: '', stderr: '' };
  };
  (execFile as any)[Symbol.for('nodejs.util.promisify.custom')] = simulate;
  const spawn = vi.fn((file: string, args: string[], options?: { signal?: AbortSignal; detached?: boolean }) => {
    const child = new EventEmitter() as InstanceType<typeof EventEmitter> & {
      pid: number; stdout: InstanceType<typeof EventEmitter>; stderr: InstanceType<typeof EventEmitter>;
      kill: () => boolean
    };
    child.pid = 0; // synthetic fixture: never signal an actual operating-system process
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => { queueMicrotask(() => child.emit('close', null)); return true; };
    void simulate(file, args, options).then(
      () => queueMicrotask(() => child.emit('close', 0)),
      () => queueMicrotask(() => child.emit('close', 1))
    );
    return child;
  });
  return { execFile, spawn };
});

import { installPublishedCli, publishedLatest, publishedUpdateAvailable, abortPublishedCliInstallations } from '../src/main/cli-source-install.js';
import { downloadNpmTarball } from '../src/main/npm-release.js';

describe.skipIf(process.platform !== 'linux')('published CLI module updates', () => {
  beforeEach(() => { fixture.home = mkdtempSync(path.join(os.tmpdir(), 'marks-cli-test-')); fixture.fail = false; fixture.latest = '1.2.3'; fixture.commands = []; fixture.wslCommands = []; fixture.claudeNativeReady = false; fixture.claudePostinstallCalls = 0; fixture.pauseExec = ''; fixture.enteredExec = null; fixture.childSignal = null; fixture.childDetached = null; });
  afterEach(() => { vi.restoreAllMocks(); if (fixture.home) rmSync(fixture.home, { recursive: true, force: true }); });

  it('does not start npm after proof loss during the tarball download', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(downloadNpmTarball).mockImplementationOnce(async () => {
      entered(); await gate; return Buffer.from('verified fixture');
    });
    let blocked = false;
    const authorize = () => { if (blocked) throw Error('MarksPanel blocked'); };
    const operation = installPublishedCli('codex', '@openai/codex', '1.2.3', 'install', null, undefined, authorize);
    await reached;
    blocked = true;
    release();
    await expect(operation).rejects.toThrow('MarksPanel blocked');
    expect(fixture.commands.filter(row => row[0] === 'npm')).toHaveLength(0);
  });

  it('requires an exact official version and preserves the installed launcher on failure', async () => {
    expect(await publishedLatest('codex')).toBe('1.2.3');
    expect(publishedUpdateAvailable('1.2.2', '1.2.3')).toBe(true);
    expect(publishedUpdateAvailable('1.2.3', '1.2.3')).toBe(false);
    await expect(installPublishedCli('codex', '@untrusted/codex', '1.2.3', 'install')).rejects.toThrow('unexpected_package');
    await expect(installPublishedCli('codex', '@openai/codex', '1.2.2', 'install')).rejects.toThrow('version_changed');
    await installPublishedCli('codex', '@openai/codex', '1.2.3', 'install');
    const launcher = path.join(fixture.home, 'modules/codex/bin/codex');
    const before = readlinkSync(launcher);
    expect(before).toContain('versions/v1.2.3-');
    expect(fixture.commands.find(row => row[0] === 'npm')).toEqual(expect.arrayContaining(['--ignore-scripts']));
    fixture.fail = true;
    await expect(installPublishedCli('codex', '@openai/codex', '1.2.3', 'update')).rejects.toThrow(/CLI installer exited/);
    expect(readlinkSync(launcher)).toBe(before);
    expect(existsSync(path.join(fixture.home, 'modules/codex/versions'))).toBe(true);
  });

  it('rechecks active turns after staging and before mutating an external npm prefix', async () => {
    const prefix = path.join(os.homedir(), '.local');
    let checks = 0;
    await expect(installPublishedCli('codex', '@openai/codex', '1.2.3', 'update-external', prefix, async () => {
      checks++;
      throw new Error('turn_started_during_download');
    })).rejects.toThrow('turn_started_during_download');
    expect(checks).toBe(1);
    expect(fixture.commands.filter(row => row.includes('--global'))).toHaveLength(0);
  });

  it('prepares the official Claude native binary before version verification, without running arbitrary npm lifecycle scripts', async () => {
    await installPublishedCli('claude', '@anthropic-ai/claude-code', '1.2.3', 'install');
    expect(fixture.claudePostinstallCalls).toBe(1);
    expect(fixture.commands.filter(row => row[0] === 'node')).toHaveLength(1);
    expect(fixture.commands.filter(row => row[0] === 'npm')).toEqual([
      expect.arrayContaining(['--ignore-scripts'])
    ]);
    expect(readlinkSync(path.join(fixture.home, 'modules/claude/bin/claude'))).toContain('versions/v1.2.3-');
  });

  it('never mutates the external Claude installation if native preparation fails', async () => {
    fixture.fail = true;
    await expect(installPublishedCli('claude', '@anthropic-ai/claude-code', '1.2.3', 'update-external',
      path.join(os.homedir(), '.local'))).rejects.toThrow(/CLI installer exited/);
    expect(fixture.commands.some(row => row.includes('--global'))).toBe(false);
  });

  it('prepares Claude native installer inside WSL before probing and publishing its launcher', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    await installPublishedCli('claude', '@anthropic-ai/claude-code', '1.2.3', 'install');
    const installIndex = fixture.wslCommands.findIndex(row => row.includes('node') && row.some(arg => arg.endsWith('/install.cjs')));
    const versionIndex = fixture.wslCommands.findIndex(row => row.at(-1) === '--version');
    const publishIndex = fixture.wslCommands.findIndex(row => row[0] === '/bin/mv' && row.includes('-f') && row.some(arg => arg.includes('/bin/.next-')));
    expect(installIndex).toBeGreaterThan(-1);
    expect(versionIndex).toBeGreaterThan(installIndex);
    expect(publishIndex).toBeGreaterThan(versionIndex);
    expect(fixture.wslCommands[installIndex]!.some(arg => arg.startsWith('HOME=/home/test/.local/share/chat-marks-modules/claude/.stage-'))).toBe(true);
  });

  it.each(['codex', 'claude'] as const)('aborts an already running %s installer child on proof loss', async id => {
    // Revocation is terminal in production. Use a new module instance per
    // synthetic scenario rather than resetting a revoked production state.
    vi.resetModules();
    const installer = await import('../src/main/cli-source-install.js');
    fixture.pauseExec = id === 'codex' ? 'npm' : 'node';
    // The Claude fixture completes npm staging before holding its native installer.
    const reached = new Promise<void>(resolve => { fixture.enteredExec = resolve; });
    const operation = installer.installPublishedCli(id, id === 'codex' ? '@openai/codex' : '@anthropic-ai/claude-code', '1.2.3', 'install');
    await reached;
    expect(fixture.childSignal).not.toBeNull();
    // Only an owned POSIX group can be cancelled without leaving npm/Claude
    // descendants running after their direct parent receives AbortSignal.
    expect(fixture.childDetached).toBe(true);
    expect(fixture.childSignal?.aborted).toBe(false);
    expect(installer.abortPublishedCliInstallations()).toBe(true);
    expect(fixture.childSignal?.aborted).toBe(true);
    await expect(operation).rejects.toThrow(/cancelled/);
  });

  it('starts no further WSL command after revocation while an earlier WSL operation is pending', async () => {
    vi.resetModules();
    const installer = await import('../src/main/cli-source-install.js');
    const { wslRunner } = await import('../src/main/upstream/install.js');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    let entered!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(wslRunner.run).mockImplementationOnce(async () => {
      entered();
      await gate;
      return { stdout: '/home/test\n', stderr: '' };
    });
    const operation = installer.installPublishedCli('codex', '@openai/codex', '1.2.3', 'install');
    await reached;
    expect(installer.abortPublishedCliInstallations()).toBe(true);
    release();
    await expect(operation).rejects.toThrow(/MarksPanel session revoked/);
    expect(wslRunner.run).toHaveBeenCalledTimes(1);
  });

  it('releases the WSL AbortController if the initial environment probe fails before staging', async () => {
    vi.resetModules();
    const installer = await import('../src/main/cli-source-install.js');
    const { wslRunner } = await import('../src/main/upstream/install.js');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.mocked(wslRunner.run).mockRejectedValueOnce(new Error('synthetic WSL unavailable'));
    await expect(installer.installPublishedCli('codex', '@openai/codex', '1.2.3', 'install'))
      .rejects.toThrow('synthetic WSL unavailable');
    expect(wslRunner.run).toHaveBeenCalledTimes(1);
    // There is no admitted installation or child to drain: recovery may stay open.
    expect(installer.abortPublishedCliInstallations()).toBe(false);
  });

  it('does not continue a local version probe or publish a launcher after logout during probe', async () => {
    vi.resetModules();
    const installer = await import('../src/main/cli-source-install.js');
    const { localRunner } = await import('../src/main/upstream/install.js');
    let entered!: () => void;
    let release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(localRunner.run).mockImplementationOnce(async () => {
      entered();
      await gate;
      return { stdout: '', stderr: '' };
    });
    const operation = installer.installPublishedCli('codex', '@openai/codex', '1.2.3', 'install');
    await reached;
    expect(installer.abortPublishedCliInstallations()).toBe(true);
    release();
    await expect(operation).rejects.toThrow(/MarksPanel session revoked/);
    expect(localRunner.run).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(fixture.home, 'modules/codex/bin/codex'))).toBe(false);
  });

  it('on proof loss marks an admitted download unsafe and prevents any later npm child', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(downloadNpmTarball).mockImplementationOnce(async () => {
      entered(); await gate; return Buffer.from('synthetic fixture');
    });
    const operation = installPublishedCli('codex', '@openai/codex', '1.2.3', 'install');
    await reached;
    expect(abortPublishedCliInstallations()).toBe(true);
    release();
    await expect(operation).rejects.toThrow(/MarksPanel session revoked/);
    expect(fixture.commands.filter(row => row[0] === 'npm')).toHaveLength(0);
    await expect(installPublishedCli('codex', '@openai/codex', '1.2.3', 'install')).rejects.toThrow(/MarksPanel session revoked/);
  });
});
