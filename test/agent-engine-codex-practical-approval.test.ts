import { describe, expect, it } from 'vitest';
import { codexApprovalBinding } from '../src/main/agent-engine/codex-protocol.js';
import { codexApprovalWhy, codexRoutineApproval, codexSessionCommandPrefix } from '../src/main/agent-engine/codex-practical-approval.js';

function eligible(command: string, cwd = '/work/app'): boolean {
  const binding = codexApprovalBinding(1, 'item/commandExecution/requestApproval', {
    threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', command, cwd
  }, undefined)!;
  return codexRoutineApproval(binding, ['/work/app']);
}

describe('Codex CLI practical routine requests', () => {
  it('grants only a narrow server-derived session prefix for complete safe commands', () => {
    const prefix = (command: string) => {
      const binding = codexApprovalBinding(3, 'item/commandExecution/requestApproval',
        { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', command, cwd: '/work/app' }, undefined)!;
      return codexSessionCommandPrefix(binding, ['/work/app']);
    };
    expect(prefix('git status --short')).toBe('git status');
    expect(prefix('/bin/bash -lc "git status --short"')).toBe('git status');
    expect(prefix('git diff --check')).toBe('git diff');
    expect(prefix('npm run typecheck')).toBe('npm run typecheck');
    expect(prefix('npx vitest run test/example.test.ts')).toBe('npx vitest run test/');
    for (const command of ['git status --ignored', 'git diff --output=file',
      'git log --format=%x00', 'git status; rm -rf /', 'git status --short && echo secret',
      'npm run typecheck -- --watch', 'npx vitest run test/../../secrets.test.ts',
      'git push', 'curl https://example.org', 'sudo git status']) {
      expect(prefix(command), command).toBeNull();
    }
  });
  it('permits only safe complete commands inside this chat workspace', () => {
    for (const command of ['git status', 'git diff', 'git log --oneline', 'npm run typecheck',
      'npx vitest run test/agent-engine-codex.test.ts']) {
      expect(eligible(command), command).toBe(true);
    }
    expect(eligible('git status', '/work/app/nested')).toBe(true);
  });
  it('holds max-risk requests, network, shell wrappers, unknown effects and outside roots', () => {
    for (const command of ['rm -rf foo', 'sudo git status', 'ssh host', 'cat .env',
      'curl https://example.com', 'bash -c "git status; rm -rf /"', 'git push --force',
      'git status; rm foo', 'npx vitest run test/a.test.ts && whoami',
      'npm install', 'python -c "print(1)"', 'git status > file']) {
      expect(eligible(command), command).toBe(false);
    }
    expect(eligible('git status', '/work/other')).toBe(false);
    expect(eligible('git status', '/work/app/../other')).toBe(false);
    expect(eligible('', '/work/app')).toBe(false);
  });
  it('Full Access widens the local root but never auto-accepts risk, secrets or network', () => {
    const binding = (command: string, cwd = '/tmp/work') => codexApprovalBinding(9, 'item/commandExecution/requestApproval', {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', command, cwd
    }, undefined)!;
    expect(codexRoutineApproval(binding('git status'), ['/'])).toBe(true);
    for (const command of ['rm -rf /', 'cat ~/.ssh/id_rsa', 'curl https://example.com', 'git push'])
      expect(codexRoutineApproval(binding(command), ['/']), command).toBe(false);
  });
  it('holds file changes until the full native patch and root provenance are available', () => {
    const patch = codexApprovalBinding(2, 'item/fileChange/requestApproval', {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-2', grantRoot: '/work/app'
    }, [{ path: 'src/main.ts', kind: 'update', diff: 'diff' }])!;
    expect(codexRoutineApproval(patch, ['/work/app'])).toBe(false);
  });
  it('explains network and outside-root refusals without asserting an unproven cause', () => {
    const binding = codexApprovalBinding(7, 'item/commandExecution/requestApproval', {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', command: 'git fetch', cwd: '/work/app'
    }, undefined)!;
    expect(codexApprovalWhy(binding, ['/work/app'], false)).toContain('rede desativada');
    expect(codexApprovalWhy(binding, ['/work/app'], true)).toContain('Codex exigiu');
    expect(codexApprovalWhy(binding, ['/work/other'], true)).toContain('fora das pastas');
  });
});
