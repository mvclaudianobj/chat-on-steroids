import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOpenDesignCli, planOpenDesignCli, undoOpenDesignCli } from '../src/main/plugins/open-design-cli.js';
import type { OpenDesignCli } from '../src/shared/plugins.js';

const roots: string[] = [];
async function sandbox(): Promise<{ home: string; stateFile: string }> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'chatmarks-opendesign-home-'));
  roots.push(home);
  return { home, stateFile: path.join(home, 'app-data', 'state', 'opendesign.json') };
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

function cli(home: string, calls: string[][], fail?: string) {
  return async ({ args, home: cliHome }: { executable: string; args: string[]; home: string }): Promise<string> => {
    expect(cliHome).toBe(home);
    calls.push(args);
    if (args.includes('--print')) return '{"name":"open-design"}';
    const kind = args[2] === 'claude-code' ? 'claude' : 'codex' as OpenDesignCli;
    if (fail === kind && !args.includes('--uninstall')) throw new Error('fake CLI failure');
    if (kind === 'claude') {
      const file = path.join(home, '.claude.json');
      let config: Record<string, unknown> = {};
      try { config = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>; } catch { /* New file. */ }
      const servers = (config.mcpServers ?? {}) as Record<string, unknown>;
      if (args.includes('--uninstall')) delete servers['open-design'];
      else servers['open-design'] = { command: '/fixture/open-design-od', args: ['mcp'] };
      config.mcpServers = servers;
      if (Object.keys(servers).length === 0) delete config.mcpServers;
      await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    } else {
      const file = path.join(home, '.codex', 'config.toml');
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      let current = '';
      try { current = await readFile(file, 'utf8'); } catch { /* New file. */ }
      const without = current.replace(/\n?\[mcp_servers\."?open-design"?\][\s\S]*?(?=\n\[|$)/g, '').trimEnd();
      const next = args.includes('--uninstall') ? without : `${without}${without ? '\n\n' : ''}[mcp_servers.open-design]\ncommand = "/fixture/open-design-od"\nargs = ["mcp"]`;
      await writeFile(file, next ? `${next}\n` : '', { mode: 0o600 });
    }
    return 'OpenDesign MCP configuration updated';
  };
}

const executable = { command: '/fixture/open-design-od', version: '0.27.2' };

describe('OpenDesign CLI setup', () => {
  it('uses the official CLI to install only missing registrations and records owned targets', async () => {
    const { home, stateFile } = await sandbox();
    await writeFile(path.join(home, '.claude.json'), '{"theme":"dark","mcpServers":{"other":{"command":"keep"}}}\n', { mode: 0o600 });
    const calls: string[][] = [];
    const runner = cli(home, calls);
    expect((await planOpenDesignCli(home, stateFile)).targets.map(row => row.state)).toEqual(['ready', 'missing']);

    const result = await applyOpenDesignCli({ home, stateFile, selected: ['claude', 'codex'], executable, confirmed: true, runner });
    expect(result).toEqual({ applied: ['claude', 'codex'], skipped: [] });
    expect(calls).toEqual([
      ['mcp', 'install', 'claude-code', '--print'], ['mcp', 'install', 'claude-code'],
      ['mcp', 'install', 'codex', '--print'], ['mcp', 'install', 'codex'],
    ]);
    expect(JSON.parse(await readFile(path.join(home, '.claude.json'), 'utf8'))).toMatchObject({
      theme: 'dark', mcpServers: { other: { command: 'keep' }, 'open-design': { command: '/fixture/open-design-od' } },
    });
    expect((await planOpenDesignCli(home, stateFile)).targets.map(row => row.state)).toEqual(['managed', 'managed']);
  });

  it('undoes through the official CLI and preserves user changes and other MCP entries', async () => {
    const { home, stateFile } = await sandbox();
    await writeFile(path.join(home, '.claude.json'), '{"theme":"dark","mcpServers":{"other":{"command":"keep"}}}\n', { mode: 0o600 });
    const calls: string[][] = [];
    const runner = cli(home, calls);
    await applyOpenDesignCli({ home, stateFile, selected: ['claude'], executable, confirmed: true, runner });

    const configFile = path.join(home, '.claude.json');
    const config = JSON.parse(await readFile(configFile, 'utf8')) as Record<string, unknown>;
    config.theme = 'light';
    await writeFile(configFile, `${JSON.stringify(config)}\n`, { mode: 0o600 });
    const result = await undoOpenDesignCli(home, stateFile, executable, runner);

    expect(result).toEqual({ restored: ['claude'], skipped: [] });
    expect(calls.at(-1)).toEqual(['mcp', 'install', 'claude-code', '--uninstall']);
    expect(JSON.parse(await readFile(configFile, 'utf8'))).toEqual({ theme: 'light', mcpServers: { other: { command: 'keep' } } });
    await expect(readFile(stateFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not replace an OpenDesign entry that was already configured by the user', async () => {
    const { home, stateFile } = await sandbox();
    const original = '{"mcpServers":{"open-design":{"command":"user-choice"}}}\n';
    await writeFile(path.join(home, '.claude.json'), original, { mode: 0o600 });
    const calls: string[][] = [];
    const result = await applyOpenDesignCli({ home, stateFile, selected: ['claude'], executable, confirmed: true, runner: cli(home, calls) });
    expect(result.applied).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(calls).toEqual([]);
    await expect(readFile(path.join(home, '.claude.json'), 'utf8')).resolves.toBe(original);
  });

  it('preserves an OpenDesign entry the user edited after setup and keeps undo ownership for review', async () => {
    const { home, stateFile } = await sandbox();
    const configFile = path.join(home, '.claude.json');
    const calls: string[][] = [];
    const runner = cli(home, calls);
    await applyOpenDesignCli({ home, stateFile, selected: ['claude'], executable, confirmed: true, runner });

    const config = JSON.parse(await readFile(configFile, 'utf8')) as Record<string, unknown>;
    const servers = config.mcpServers as Record<string, unknown>;
    servers['open-design'] = { command: '/user/selected/od', args: ['mcp', '--custom'] };
    await writeFile(configFile, `${JSON.stringify(config)}\n`, { mode: 0o600 });

    expect((await planOpenDesignCli(home, stateFile)).targets[0]).toMatchObject({ cli: 'claude', state: 'changed' });
    const result = await undoOpenDesignCli(home, stateFile, executable, runner);
    expect(result).toEqual({ restored: [], skipped: [{ cli: 'claude', reason: 'OpenDesign entry changed since setup; it was preserved.' }] });
    expect(calls.some(args => args.includes('--uninstall'))).toBe(false);
    expect(JSON.parse(await readFile(configFile, 'utf8'))).toMatchObject({
      mcpServers: { 'open-design': { command: '/user/selected/od', args: ['mcp', '--custom'] } },
    });
    await expect(readFile(stateFile, 'utf8')).resolves.toContain('claude');
  });

  it('reports CLI failure without claiming ownership of a target', async () => {
    const { home, stateFile } = await sandbox();
    const calls: string[][] = [];
    const result = await applyOpenDesignCli({ home, stateFile, selected: ['codex'], executable, confirmed: true, runner: cli(home, calls, 'codex') });
    expect(result).toEqual({ applied: [], skipped: [{ cli: 'codex', reason: 'fake CLI failure' }] });
    await expect(readFile(stateFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
