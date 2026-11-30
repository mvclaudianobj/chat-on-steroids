import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyOpenDesignCli, planOpenDesignCli, undoOpenDesignCli } from '../src/main/plugins/open-design-cli.js';

const roots: string[] = [];
async function sandbox(): Promise<{ home: string; stateFile: string }> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'chatmarks-opendesign-home-'));
  roots.push(home);
  const stateFile = path.join(home, 'app-data', 'state', 'opendesign.json');
  return { home, stateFile };
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

describe('OpenDesign CLI setup CAS safety', () => {
  it('fails closed before touching existing or missing CLI configs when conditional replacement is unavailable', async () => {
    const { home, stateFile } = await sandbox();
    const config = path.join(home, '.claude.json');
    const original = '{"theme":"dark"}\n';
    await writeFile(config, original, { mode: 0o600 });
    await expect(applyOpenDesignCli({ home, stateFile, selected: ['claude', 'codex'],
      executable: { command: path.join(home, 'open-design-od'), version: '0.27.2' }, confirmed: true }))
      .rejects.toThrow('Safe automatic CLI file updates are unavailable');
    await expect(readFile(config, 'utf8')).resolves.toBe(original);
    await expect(readFile(path.join(home, '.codex', 'config.toml'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(stateFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await planOpenDesignCli(home, stateFile)).targets.map(row => row.state)).toEqual(['unavailable', 'unavailable']);
  });

  it('preserves the current CLI file and safety backup when undo cannot conditionally replace it', async () => {
    const { home, stateFile } = await sandbox();
    const config = path.join(home, '.claude.json');
    const backupFile = path.join(`${stateFile}.backups`, 'claude-test.bak');
    const before = '{"theme":"dark"}\n';
    const applied = '{"theme":"dark","mcpServers":{"open-design":{"command":"/fake/od"}}}\n';
    const newer = '{"theme":"light","mcpServers":{"open-design":{"command":"other"}}}\n';
    await mkdir(path.dirname(config), { recursive: true, mode: 0o700 });
    await mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    await mkdir(path.dirname(backupFile), { recursive: true, mode: 0o700 });
    await chmod(path.dirname(backupFile), 0o700);
    await writeFile(config, newer, { mode: 0o600 });
    await writeFile(backupFile, before, { mode: 0o600 });
    await writeFile(stateFile, `${JSON.stringify({ schema: 1, snapshots: [{ cli: 'claude', file: config, existed: true,
      backupFile, beforeHash: hash(before), afterHash: hash(applied) }] })}\n`, { mode: 0o600 });

    const result = await undoOpenDesignCli(home, stateFile);
    expect(result.restored).toEqual([]);
    expect(result.skipped).toEqual([{ cli: 'claude', reason: expect.stringContaining('Safe automatic restore or deletion is unavailable') }]);
    await expect(readFile(config, 'utf8')).resolves.toBe(newer);
    await expect(readFile(backupFile, 'utf8')).resolves.toBe(before);
    await expect(readFile(stateFile, 'utf8')).resolves.toContain('claude-test.bak');
  });

  it('rejects a journal whose backup escapes the application backup directory', async () => {
    const { home, stateFile } = await sandbox();
    const config = path.join(home, '.claude.json');
    const before = '{}\n';
    await mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    await writeFile(config, before, { mode: 0o600 });
    await writeFile(stateFile, `${JSON.stringify({ schema: 1, snapshots: [{ cli: 'claude', file: config, existed: true,
      backupFile: path.join(home, 'outside', 'claude-test.bak'), beforeHash: hash(before), afterHash: hash(before) }] })}\n`, { mode: 0o600 });
    await expect(undoOpenDesignCli(home, stateFile)).rejects.toThrow('Invalid integration journal target');
    await expect(readFile(config, 'utf8')).resolves.toBe(before);
  });
});
