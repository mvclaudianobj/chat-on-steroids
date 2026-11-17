import { describe, expect, it, vi } from 'vitest';
import { ConnectionSupervisor } from '../src/main/connection-supervisor.js';

describe('per-slot connection generations', () => {
  it('keeps the other slot alive when one slot is drained and restarted', () => {
    const supervisor = new ConnectionSupervisor();
    const first = supervisor.begin(1, 'core', 'profile-a', 'token-a');
    const second = supervisor.begin(2, 'core', 'profile-b', 'token-b');
    expect(supervisor.verifying(first)).toBe(true);
    expect(supervisor.verifying(second)).toBe(true);
    expect(supervisor.confirmHandshake(first, 10)).toBe(true);
    expect(supervisor.confirmHandshake(second, 11)).toBe(true);
    expect(supervisor.admit(1, 'core', first.generation, 'token-a', 'profile-a')).toBe(true);
    supervisor.revoke(second);
    expect(supervisor.admit(2, 'core', second.generation, 'token-b', 'profile-b')).toBe(false);
    expect(supervisor.admit(1, 'core', first.generation, 'token-a', 'profile-a')).toBe(true);
    expect(supervisor.retired(second)).toBe(true);
    const restarted = supervisor.begin(2, 'core', 'profile-b', 'token-c');
    expect(restarted.generation).toBe(second.generation + 1);
    expect(supervisor.confirmHandshake(second, 20)).toBe(false);
    expect(supervisor.admit(2, 'core', restarted.generation, 'token-c', 'profile-b')).toBe(false);
    expect(supervisor.verifying(restarted)).toBe(true);
    expect(supervisor.confirmHandshake(restarted, 21)).toBe(true);
    expect(supervisor.admit(2, 'core', restarted.generation, 'token-c', 'profile-b')).toBe(true);
  });

  it('fences old generations and disallows cross-surface or cross-profile tokens', () => {
    const supervisor = new ConnectionSupervisor();
    const core = supervisor.begin(1, 'core', 'profile-a', 'token-a');
    const desktop = supervisor.begin(1, 'desktop', 'profile-a', 'token-d');
    expect(() => supervisor.begin(2, 'plugins', 'profile-b', 'token-a')).toThrow(/already bound/);
    supervisor.verifying(core);
    supervisor.confirmHandshake(core, 10);
    expect(supervisor.admit(1, 'desktop', core.generation, 'token-a', 'profile-a')).toBe(false);
    expect(supervisor.admit(1, 'core', core.generation, 'token-a', 'profile-b')).toBe(false);
    expect(supervisor.confirmHandshake(desktop, 12)).toBe(false);
    supervisor.revoke(core);
    expect(supervisor.verifying(core)).toBe(false);
    expect(supervisor.confirmHandshake(core, 20)).toBe(false);
    expect(supervisor.retired(core)).toBe(true);
    const next = supervisor.begin(1, 'core', 'profile-a', 'token-b');
    expect(supervisor.failed(core)).toBe(false);
    expect(supervisor.snapshot(1, 'core')?.generation).toBe(next.generation);
  });

  it('withdraws admission on recovery until a new handshake', () => {
    const supervisor = new ConnectionSupervisor();
    const lease = supervisor.begin(3, 'plugins', 'profile-c', 'token-c');
    supervisor.verifying(lease);
    supervisor.confirmHandshake(lease, 15);
    expect(supervisor.recovering(lease)).toBe(true);
    expect(supervisor.admit(3, 'plugins', lease.generation, 'token-c', 'profile-c')).toBe(false);
    supervisor.verifying(lease);
    expect(supervisor.confirmHandshake(lease, 16)).toBe(true);
  });

  it('refuses to overwrite a failed lease before retirement', () => {
    const supervisor = new ConnectionSupervisor();
    const failed = supervisor.begin(1, 'core', 'profile-a', 'token-a');
    expect(supervisor.failed(failed)).toBe(true);
    expect(supervisor.verifying(failed)).toBe(false);
    expect(() => supervisor.begin(1, 'core', 'profile-b', 'token-b')).toThrow(/drain/);
    supervisor.revoke(failed);
    expect(supervisor.retired(failed)).toBe(true);
    expect(supervisor.begin(1, 'core', 'profile-b', 'token-b').generation).toBe(failed.generation + 1);
  });

  it('refuses unknown owners at the ingress boundary', () => {
    const supervisor = new ConnectionSupervisor();
    expect(() => supervisor.begin(99 as 1, 'core', 'profile-a', 'token-a')).toThrow(/Unknown/);
    expect(() => supervisor.begin(1, 'unknown' as 'core', 'profile-a', 'token-a')).toThrow(/Unknown/);
  });

  it('does not let a stale revocation drain a replacement generation', () => {
    const supervisor = new ConnectionSupervisor();
    const old = supervisor.begin(1, 'core', 'a', 'token-a');
    supervisor.revoke(old);
    supervisor.retired(old);
    const current = supervisor.begin(1, 'core', 'b', 'token-b');
    expect(supervisor.revoke(old)).toBeNull();
    expect(supervisor.retired(old)).toBe(false);
    expect(supervisor.snapshot(1, 'core')?.phase).toBe('STARTING');
    expect(supervisor.verifying(current)).toBe(true);
  });

  it('drains a replaced handle before publishing the next one', async () => {
    const supervisor = new ConnectionSupervisor();
    const lease = supervisor.begin(1, 'core', 'profile-a', 'token-a');
    let finishStop!: () => void;
    const waiting = new Promise<void>(resolve => { finishStop = resolve; });
    const oldHandle = { stop: vi.fn(() => waiting) };
    const nextHandle = { stop: vi.fn(async () => {}) };
    expect(await supervisor.attach(lease, oldHandle)).toBe(true);
    let attached = false;
    const replacement = supervisor.attach(lease, nextHandle).then(value => { attached = value; return value; });
    expect(oldHandle.stop).toHaveBeenCalledTimes(1);
    expect(attached).toBe(false);
    finishStop();
    expect(await replacement).toBe(true);
    expect(supervisor.revoke(lease)).toBe(nextHandle);
  });

  it('keeps the old handle on stop failure and refuses publication after concurrent revocation', async () => {
    const supervisor = new ConnectionSupervisor();
    const lease = supervisor.begin(2, 'desktop', 'profile-b', 'token-b');
    const oldHandle = { stop: vi.fn(async () => { throw new Error('stop failed'); }) };
    const newHandle = { stop: vi.fn(async () => {}) };
    await supervisor.attach(lease, oldHandle);
    await expect(supervisor.attach(lease, newHandle)).rejects.toThrow('stop failed');
    expect(supervisor.revoke(lease)).toBe(oldHandle);
    expect(await supervisor.attach(lease, newHandle)).toBe(false);
  });
});
