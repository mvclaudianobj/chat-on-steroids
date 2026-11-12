import { afterEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../scripts/verify-marks-new-history.mjs', import.meta.url));
const folders: string[] = [];
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function run(cwd: string, command: string, args: string[], env?: Record<string, string>) {
  return spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 10000 });
}
function git(dir: string, ...args: string[]) {
  const result = run(dir, 'git', args);
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}
const noreply = '29124339+mvclaudianobj@users.noreply.github.com';
function commit(dir: string, email: string) {
  writeFileSync(path.join(dir, 'fixture.txt'), email);
  git(dir, 'add', 'fixture.txt');
  return git(dir, '-c', 'user.name=Marcos Claudiano', '-c', `user.email=${email}`, 'commit', '-m', 'synthetic fixture');
}

it('checks only newly added commits and rejects a private committer address', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'marks-privacy-fixture-'));
  folders.push(dir);
  git(dir, 'init', '-b', 'main');
  commit(dir, noreply);
  const base = git(dir, 'rev-parse', 'HEAD');
  commit(dir, 'personal@example.com');
  const head = git(dir, 'rev-parse', 'HEAD');
  expect(run(dir, process.execPath, [checker, '--check-range', base, head]).status).toBe(1);
  expect(run(dir, process.execPath, [checker, '--check-range', head, base]).status).toBe(1);
});

it('accepts a single new noreply commit without changing older history', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'marks-privacy-fixture-'));
  folders.push(dir);
  git(dir, 'init', '-b', 'main');
  commit(dir, 'personal@example.com');
  const baseline = git(dir, 'rev-parse', 'HEAD');
  commit(dir, noreply);
  const head = git(dir, 'rev-parse', 'HEAD');
  const result = run(dir, process.execPath, [checker, '--check-range', baseline, head]);
  expect(result.status, result.stderr).toBe(0);
  expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
});
