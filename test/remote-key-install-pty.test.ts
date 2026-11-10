import { expect, it, vi } from 'vitest';
const auth = vi.hoisted(() => ({ blocked: false }));
vi.mock('../src/main/markspanel-auth.js', () => ({ markspanelAccessBlocked: () => auth.blocked }));
import { abortRemoteHostCommands, installMasterKeyWithPassword, normalizeHost } from '../src/main/remote/hosts.js';

it('installs the public half using fake SSH PTY, without putting password in process args', async () => {
  auth.blocked = false;
  const profile = normalizeHost({ name: 'marks1', type: 'ssh', host: 'example.test', port: 22, user: 'worker' });
  const password = 'synthetic-test-password';
  let args: string[] = [], supplied = '';
  const spawn = ((_program: string, argv: string[]) => {
    args = argv;
    let data: ((chunk: string) => void) | undefined;
    let exit: ((event: { exitCode: number }) => void) | undefined;
    queueMicrotask(() => data?.('worker@example.test password:'));
    return {
      onData: (callback: (chunk: string) => void) => { data = callback; },
      onExit: (callback: (event: { exitCode: number }) => void) => { exit = callback; },
      write: (chunk: string) => { supplied = chunk; queueMicrotask(() => exit?.({ exitCode: 0 })); },
      kill: () => undefined
    };
  }) as unknown as typeof import('node-pty').spawn;
  await installMasterKeyWithPassword(profile, password, {
    publicKey: async () => 'ssh-ed25519 AAAA synthetic-public-key', spawn
  });
  expect(supplied).toBe(`${password}\r`);
  expect(JSON.stringify(args)).not.toContain(password);
  expect(args.join(' ')).toContain('StrictHostKeyChecking=yes');
  expect(args.join(' ')).toContain('authorized_keys');
  expect(args.join(' ')).not.toContain('BEGIN OPENSSH PRIVATE KEY');
});

it('never submits an SSH password when proof is lost before the PTY prompt', async () => {
  auth.blocked = false;
  const profile = normalizeHost({ name: 'marks1', type: 'ssh', host: 'example.test', port: 22, user: 'worker' });
  let onData!: (chunk: string) => void;
  let onExit!: (event: { exitCode: number }) => void;
  let writes = 0;
  let kills = 0;
  const spawn = (() => ({
    onData: (callback: (chunk: string) => void) => { onData = callback; },
    onExit: (callback: (event: { exitCode: number }) => void) => { onExit = callback; },
    write: () => { writes++; },
    kill: () => { kills++; }
  })) as unknown as typeof import('node-pty').spawn;
  const operation = installMasterKeyWithPassword(profile, 'synthetic-password', {
    publicKey: async () => 'ssh-ed25519 AAAA synthetic-public-key', spawn
  });
  for (let attempt = 0; attempt < 50 && !onData; attempt++) await new Promise(resolve => setTimeout(resolve, 0));
  expect(onData).toBeTypeOf('function');
  auth.blocked = true;
  onData('worker@example.test password:');
  await expect(operation).rejects.toThrow(/MarksPanel session revoked/);
  expect(writes).toBe(0);
  expect(kills).toBe(1);
  onExit({ exitCode: 1 });
  auth.blocked = false;
});

it('custodies the SSH PTY after password admission and rejects late success on revocation', async () => {
  auth.blocked = false;
  const profile = normalizeHost({ name: 'marks1', type: 'ssh', host: 'example.test', port: 22, user: 'worker' });
  let onData!: (chunk: string) => void;
  let onExit!: (event: { exitCode: number }) => void;
  let writes = 0, kills = 0;
  const spawn = (() => ({
    onData: (callback: (chunk: string) => void) => { onData = callback; },
    onExit: (callback: (event: { exitCode: number }) => void) => { onExit = callback; },
    write: () => { writes++; },
    kill: () => { kills++; }
  })) as unknown as typeof import('node-pty').spawn;
  const operation = installMasterKeyWithPassword(profile, 'synthetic-password', {
    publicKey: async () => 'ssh-ed25519 AAAA synthetic-public-key', spawn
  });
  for (let attempt = 0; attempt < 50 && !onData; attempt++) await new Promise(resolve => setTimeout(resolve, 0));
  onData('worker@example.test password:');
  expect(writes).toBe(1);
  auth.blocked = true;
  expect(abortRemoteHostCommands()).toBe(true);
  onExit({ exitCode: 0 });
  await expect(operation).rejects.toThrow(/revoked|cancelled/i);
  expect(kills).toBeGreaterThan(0);
  expect(abortRemoteHostCommands()).toBe(false);
  auth.blocked = false;
});
