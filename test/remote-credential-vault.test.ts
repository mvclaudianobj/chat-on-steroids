vi.mock('../src/main/linux-secret-service.js', () => ({ readUnlockedSafeStorageItems: async () => [] }));
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configureVaultForTests, createVault, listVault, useVault } from '../src/main/marks-vault.js';
import { remoteHostsFileForTests, saveRemoteHostWithPassword, listRemoteHosts } from '../src/main/remote/hosts.js';

let folder: string;
let storedKey: string | null;
beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'marks-ssh-vault-'));
  storedKey = null;
  configureVaultForTests(path.join(folder, 'vault.json'), {
    getKey: async () => storedKey,
    setKey: async key => { storedKey = key; }
  });
  remoteHostsFileForTests(path.join(folder, 'hosts.json'));
});
afterEach(async () => {
  configureVaultForTests(path.join(folder, 'unused.json'), null);
  await rm(folder, { recursive: true, force: true });
});

it('saves SSH password only in encrypted Cofre K under the stable profile identity', async () => {
  await createVault('temporary-test-password');
  const profile = await saveRemoteHostWithPassword({ name: 'server1', type: 'ssh', host: 'one.example', port: 22, user: 'worker' }, 'temporary-ssh-pass');
  expect(await listRemoteHosts()).toMatchObject([{ id: profile.id, name: 'server1' }]);
  const text = await readFile(path.join(folder, 'hosts.json'), 'utf8');
  const encrypted = await readFile(path.join(folder, 'vault.json'), 'utf8');
  expect(text).not.toContain('temporary-ssh-pass');
  expect(encrypted).not.toContain('temporary-ssh-pass');
  expect((await listVault()).map(item => item.name)).toEqual([`ssh/${profile.id}/password`]);
  expect(await useVault(`ssh/${profile.id}/password`, async item => item.value)).toBe('temporary-ssh-pass');
  await saveRemoteHostWithPassword({ ...profile, name: 'Renamed host' }, 'new-password');
  expect((await listVault()).map(item => item.name)).toEqual([`ssh/${profile.id}/password`]);
});

it('remembers a password for an already installed legacy profile ID without creating a new reserved host', async () => {
  await createVault('temporary-test-password');
  const legacy = { id:'11111111-1111-4111-8111-111111111111',
    name:'marks1', type:'ssh' as const, host:'one.example', port:22, user:'worker' };
  await writeFile(path.join(folder,'hosts.json'),JSON.stringify([legacy]));
  // install and credential prompts use this exact save after an existing host has been resolved.
  expect(await saveRemoteHostWithPassword(legacy,'remembered-password')).toEqual(legacy);
  expect(await listRemoteHosts()).toEqual([legacy]);
  expect(await useVault(`ssh/${legacy.id}/password`,async entry=>entry.value)).toBe('remembered-password');
  expect(await readFile(path.join(folder,'hosts.json'),'utf8')).not.toContain('remembered-password');
  expect(await readFile(path.join(folder,'vault.json'),'utf8')).not.toContain('remembered-password');
  expect((await listVault()).map(entry=>entry.name)).toEqual([`ssh/${legacy.id}/password`]);
  for(const changed of [
    {...legacy,id:'22222222-2222-4222-8222-222222222222'},
    {...legacy,name:'marks-coo'},
    {...legacy,name:'MARKS1'}
  ]){
    await expect(saveRemoteHostWithPassword(changed,'must-not-be-saved')).rejects.toThrow(/reserved for Company employees/);
  }
  expect(await listRemoteHosts()).toEqual([legacy]);
  expect((await listVault()).map(entry=>entry.name)).toEqual([`ssh/${legacy.id}/password`]);
  expect(await useVault(`ssh/${legacy.id}/password`,async entry=>entry.value)).toBe('remembered-password');
});

it('refuses to store a password when the Cofre is not initialized, without saving a profile', async () => {
  await expect(saveRemoteHostWithPassword({ name: 'host', type: 'ssh', host: 'one.example', port: 22, user: 'worker' }, 'password'))
    .rejects.toThrow('Cofre');
  expect(await listRemoteHosts()).toEqual([]);
});
