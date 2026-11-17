vi.mock('../src/main/linux-secret-service.js', () => ({ readUnlockedSafeStorageItems: async () => [] }));
import { expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ kills: 0, started: 0, blocked: false, lastChild: null as unknown }));
vi.mock('../src/main/markspanel-auth.js', () => ({ markspanelAccessBlocked: () => fixture.blocked }));
vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    execFile: vi.fn(),
    spawn: vi.fn(() => {
      fixture.started++;
      const child = new EventEmitter() as InstanceType<typeof EventEmitter> & {
        stdout: InstanceType<typeof EventEmitter>; stderr: InstanceType<typeof EventEmitter>; kill: () => boolean
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => { fixture.kills++; queueMicrotask(() => child.emit('close', null)); return true; };
      fixture.lastChild = child;
      return child;
    })
  };
});

it('retains custody after an SSH error until the close event proves the child ended', async () => {
  fixture.blocked = false;
  fixture.kills = 0;
  const host = normalizeHost({ name: 'synthetic', type: 'ssh', host: 'example.invalid', port: 22, user: 'worker' });
  const running = executeRemoteHost(host, 'echo synthetic');
  const child = fixture.lastChild as import('node:events').EventEmitter;
  child.emit('error', new Error('synthetic transport error'));
  await expect(running).rejects.toThrow(/System SSH unavailable/);
  fixture.blocked = true;
  expect(abortRemoteHostCommands()).toBe(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(fixture.kills).toBe(1);
  expect(abortRemoteHostCommands()).toBe(false);
  fixture.blocked = false;
});

import { abortRemoteHostCommands, executeRemoteHost, normalizeHost } from '../src/main/remote/hosts.js';

it('cancels an admitted remote command and refuses a successful result after proof loss', async () => {
  fixture.blocked = false;
  fixture.kills = 0;
  fixture.started = 0;
  const host = normalizeHost({ name: 'synthetic', type: 'ssh', host: 'example.invalid', port: 22, user: 'worker' });
  const running = executeRemoteHost(host, 'echo synthetic');
  expect(fixture.started).toBe(1);
  fixture.blocked = true;
  expect(abortRemoteHostCommands()).toBe(true);
  await expect(running).rejects.toThrow(/Remote command exceeded/);
  expect(fixture.kills).toBe(1);
  expect(abortRemoteHostCommands()).toBe(false);
  fixture.blocked = false;
});

it('does not replay a mutating command when remote stderr resembles a transport failure', async () => {
  fixture.blocked = false;
  fixture.started = 0;
  const host = normalizeHost({ name: 'synthetic', type: 'ssh', host: 'external.invalid',
    internalHost: 'internal.invalid', port: 22, user: 'worker' });
  const running = executeRemoteHost(host, 'touch /tmp/synthetic-side-effect');
  const probe = fixture.lastChild as import('node:events').EventEmitter;
  probe.emit('close', 0);
  await new Promise<void>(resolve => setImmediate(resolve));
  const mutation = fixture.lastChild as import('node:events').EventEmitter & { stderr: import('node:events').EventEmitter };
  expect(mutation).not.toBe(probe);
  mutation.stderr.emit('data', Buffer.from('Connection refused'));
  mutation.emit('close', 1);
  await expect(running).rejects.toThrow();
  expect(fixture.started).toBe(2);
});
