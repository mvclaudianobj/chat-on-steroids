import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));
import { runOwnedInstaller } from '../src/main/cli-source-install.js';

describe.skipIf(process.platform !== 'linux')('Linux owned CLI installer, actual process tree', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it.each(['abort', 'timeout'] as const)('kills an inherited grandchild on %s', async mode => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marks-owned-os-'));
    dirs.push(dir);
    const ready = path.join(dir, 'ready');
    const late = path.join(dir, 'late');
    const script = path.join(dir, 'installer.cjs');
    writeFileSync(script, `const fs = require('node:fs'); const { spawn } = require('node:child_process');\n` +
      `spawn(process.execPath, ['-e', ${JSON.stringify(`setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(late)}, 'late'), 750); setInterval(() => {}, 1000);`)}], { stdio: 'ignore' });\n` +
      `fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setInterval(() => {}, 1000);\n`);
    const controller = new AbortController();
    const operation = runOwnedInstaller(process.execPath, [script], { cwd: dir, timeout: mode === 'timeout' ? 200 : 4_000 }, controller);
    try {
      for (let n = 0; n < 150 && !existsSync(ready); n++) await new Promise(resolve => setTimeout(resolve, 10));
      expect(existsSync(ready)).toBe(true);
      if (mode === 'abort') controller.abort();
      await expect(operation).rejects.toThrow();
      await new Promise(resolve => setTimeout(resolve, 950));
      expect(existsSync(late)).toBe(false);
    } finally {
      controller.abort();
      // Only the test's own new process group may be cleaned up.
      if (existsSync(ready)) {
        const pid = Number(readFileSync(ready, 'utf8'));
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
        }
      }
      await operation.catch(() => undefined);
    }
  }, 10_000);

  it('reaps an inherited grandchild when the installer parent exits successfully first', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'marks-owned-os-'));
    dirs.push(dir);
    const ready = path.join(dir, 'ready');
    const late = path.join(dir, 'late');
    const owner = path.join(dir, 'owner');
    const script = path.join(dir, 'installer-early-exit.cjs');
    writeFileSync(script, `const fs = require('node:fs'); const { spawn } = require('node:child_process');\n` +
      `fs.writeFileSync(${JSON.stringify(owner)}, String(process.pid));\n` +
      `spawn(process.execPath, ['-e', ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(ready)}, 'child-started'); setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(late)}, 'late'), 750); setInterval(() => {}, 1000);`)}], { stdio: 'ignore' });\n` +
      `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(ready)})) { clearInterval(timer); process.exit(0); } }, 10);\n`);
    const controller = new AbortController();
    try {
      await runOwnedInstaller(process.execPath, [script], { cwd: dir, timeout: 3_000 }, controller);
      expect(existsSync(ready)).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 950));
      expect(existsSync(late)).toBe(false);
    } finally {
      controller.abort();
      if (existsSync(owner)) {
        const pid = Number(readFileSync(owner, 'utf8'));
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* own group already gone */ }
        }
      }
    }
  }, 10_000);
});
