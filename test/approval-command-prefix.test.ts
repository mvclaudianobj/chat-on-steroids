import { describe, expect, it } from 'vitest';
import { approvalCommandPrefix, literalApprovalCommand } from '../src/main/approval-command-prefix.js';
import { codexApprovalBinding } from '../src/main/agent-engine/codex-protocol.js';
import { codexSessionCommandPrefix } from '../src/main/agent-engine/codex-practical-approval.js';
import { readCooCoreCommand } from '../src/main/company-coo-broad.js';

describe('single-command shell wrapper approvals', () => {
  it('normalizes only complete literal bash/sh invocations and exact argv', () => {
    for (const command of [
      'git status --short', '/bin/bash -lc "git status --short"',
      '/bin/bash -lc git status --short',
      "/bin/sh -c 'git status --short'", 'bash -c "git status --short"',
      ['bash', '-lc', 'git status --short'], ['/bin/sh', '-c', 'git status --short'],
      ['git', 'status', '--short']
    ]) expect(approvalCommandPrefix(command)).toBe('git status');
    expect(literalApprovalCommand('/bin/bash -lc "npm run typecheck"')).toBe('npm run typecheck');
    expect(approvalCommandPrefix('sh -c "npx vitest run test/a.test.ts"')).toBe('npx vitest run test/');
  });

  it('refuses shell metacharacters and privilege, network, secrets, and malformed wrappers', () => {
    for (const command of [
      '/bin/bash -lc "git status && rm -rf /"', "sh -c 'git status; echo ok'",
      '/bin/bash -lc "git status | cat"', '/bin/bash -lc "git status > file"',
      '/bin/bash -lc "git status $(whoami)"', '/bin/bash -lc "git status `id`"',
      'sh -c "git status || true"', 'bash -lc "git status\nrm x"',
      'bash -lc "git status" trailing',
      'sh -x -c "git status"', '/bin/zsh -lc "git status"',
      'bash -lc "curl https://example.org"', 'bash -lc "sudo git status"',
      'bash -lc "git push --force marks main"', 'bash -lc "cat .env"',
      'bash -lc "git status --ignored"', 'bash -lc "git diff --output=file"',
      'bash -lc "npm run typecheck -- --watch"',
      'bash -lc "npx vitest run test/../../secret.test.ts"',
      ['bash', '-lc', 'git status', 'rm -rf /'],
      ['/bin/bash', '-lc', 'git status; whoami'],
      ['git', 'status', '--short', '&&', 'rm'],
    ]) expect(approvalCommandPrefix(command), JSON.stringify(command)).toBeNull();
  });

  it('keeps native request hashing separate while extracting the same safe family', () => {
    const binding = codexApprovalBinding(5, 'item/commandExecution/requestApproval', {
      threadId: 'thread', turnId: 'turn', itemId: 'item', cwd: '/work/app',
      command: ['/bin/bash', '-lc', 'git status --short']
    }, undefined)!;
    expect(binding.action.command).toEqual(['/bin/bash', '-lc', 'git status --short']);
    expect(codexSessionCommandPrefix(binding, ['/work/app'])).toBe('git status');
    expect(codexSessionCommandPrefix(binding, ['/work/other'])).toBeNull();
  });

  it('recognizes exec_command and command_exec visual cards without broadening untrusted commands', () => {
    for (const tool of ['exec_command', 'command_exec']) {
      expect(readCooCoreCommand([
        `Tool: ${tool}`, 'cmd: /bin/bash -lc "git status --short"'
      ])).toMatchObject({ kind: 'git-status', summary: 'git status' });
      expect(readCooCoreCommand([
        `Tool: ${tool}`, 'command: /bin/sh -c "git diff --stat"'
      ])).toMatchObject({ kind: 'git-diff' });
      expect(readCooCoreCommand([
        `Tool: ${tool}`, 'cmd: /bin/bash -lc "git status && rm -rf /"'
      ])).toBeNull();
      expect(readCooCoreCommand([
        `Tool: ${tool}`, 'cmd: /bin/bash -lc "curl https://example.org"'
      ])).toBeNull();
    }
  });
});
