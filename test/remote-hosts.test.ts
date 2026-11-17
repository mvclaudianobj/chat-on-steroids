vi.mock('../src/main/linux-secret-service.js', () => ({ readUnlockedSafeStorageItems: async () => [] }));
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSshHostArgs, deleteRemoteHost, importRemoteHosts, listRemoteHosts, listRemovedHosts, restoreRemoteHost, REMOVED_HOST_RETENTION_MS, normalizeHost, parseRemoteTargets, previewRemoteTargets, remoteHostsFileForTests, saveRemoteHost } from '../src/main/remote/hosts.js';
import { decideRemoteApproval, remoteApprovals, requestRemoteApproval, resetRemoteApprovals, revokeRemoteChat } from '../src/main/remote/approval.js';

let directory: string;
const fixture = { name: 'Lab', type: 'ssh', host: 'server.example', port: 2222, user: 'tester' };
beforeEach(async () => { directory = await mkdtemp(path.join(os.tmpdir(), 'marks-hosts-')); remoteHostsFileForTests(path.join(directory, 'hosts.json')); });
afterEach(async () => { resetRemoteApprovals(); await rm(directory, { recursive: true, force: true }); });

it('persists metadata without secret fields, serializes writes and rejects duplicate names', async () => {
  const first = await saveRemoteHost({ ...fixture, password: 'synthetic-password' });
  await expect(saveRemoteHost({ ...fixture, name: 'lab' })).rejects.toThrow('already exists');
  await Promise.all([saveRemoteHost({ ...fixture, name: 'Other' }), saveRemoteHost({ ...first, port: 2200 })]);
  expect(await listRemoteHosts()).toHaveLength(2);
  expect(await readFile(path.join(directory, 'hosts.json'), 'utf8')).not.toContain('synthetic-password');
  await deleteRemoteHost(first.id);
  expect((await listRemoteHosts()).map(row => row.name)).toEqual(['Other']);
});
it('retains removed host identity for seven days and restores the same id without changing projects',async()=>{
  const first=await saveRemoteHost(fixture);
  const removed=await deleteRemoteHost(first.id);
  expect(removed.profile).toEqual(first);
  expect(await listRemoteHosts()).toEqual([]);
  expect(await listRemovedHosts(removed.removedAt+REMOVED_HOST_RETENTION_MS-1)).toHaveLength(1);
  expect(await listRemovedHosts(removed.removedAt+REMOVED_HOST_RETENTION_MS)).toEqual([]);
  await expect(saveRemoteHost({...fixture,name:'new label'})).rejects.toThrow('Restore the removed host');
  expect(await restoreRemoteHost(first.id)).toEqual(first);
  expect(await listRemoteHosts()).toEqual([first]);
  expect(await listRemovedHosts()).toEqual([]);
});
it('does not allow identity reuse by changing endpoint and blocks duplicate host names',async()=>{
  const first=await saveRemoteHost(fixture);
  await deleteRemoteHost(first.id);
  await expect(saveRemoteHost({...first,host:'other.example'})).rejects.toThrow('identity');
  await saveRemoteHost({...fixture,name:'Lab',host:'other.example'});
  await expect(restoreRemoteHost(first.id)).rejects.toThrow('already exists');
});

it('keeps dual-address SSH identities exclusive across profiles',async()=>{
  await saveRemoteHost({...fixture,name:'A',host:'external.example',internalHost:'vpn.example',preferredAddress:'internal'});
  await expect(saveRemoteHost({...fixture,name:'B',host:'vpn.example'}))
    .rejects.toThrow(/already belongs/);
  await expect(saveRemoteHost({...fixture,name:'C',host:'other.example',internalHost:'external.example'}))
    .rejects.toThrow(/already belongs/);
  expect(await listRemoteHosts()).toHaveLength(1);
});
it('rejects overlapping internal and external addresses in an atomic import',async()=>{
  const incoming=parseRemoteTargets(JSON.stringify([
    {...fixture,name:'A',host:'external.example',internalHost:'vpn.example'},
    {...fixture,name:'B',host:'vpn.example'}
  ]));
  await expect(importRemoteHosts(incoming)).rejects.toThrow(/already belongs/);
  expect(await listRemoteHosts()).toEqual([]);
});

it('previews an original file without changing its bytes or importing credentials', async () => {
  const source = path.join(directory, 'remote-targets.json');
  const text = JSON.stringify([{ ...fixture, encrypted_password: 'encoded-credential', metadata: 'private' }]);
  await writeFile(source, text);
  const preview = await previewRemoteTargets(source);
  expect(preview[0]).toMatchObject(fixture);
  expect(JSON.stringify(preview)).not.toMatch(/encoded-credential|private|encrypted_password/);
  expect(await readFile(source, 'utf8')).toBe(text);
  expect(await listRemoteHosts()).toEqual([]);
});

it('rejects malformed imports and ambiguous names before producing a preview', () => {
  for (const text of ['{}', 'null', '[null]', JSON.stringify([{ ...fixture, port: 0 }]), JSON.stringify([fixture, fixture])]) {
    expect(() => parseRemoteTargets(text)).toThrow();
  }
});

it('imports atomically when a later profile collides with an existing name', async () => {
  await saveRemoteHost(fixture);
  const preview = parseRemoteTargets(JSON.stringify([{ ...fixture, name: 'New' }, fixture]));
  await expect(importRemoteHosts(preview)).rejects.toThrow('already exists');
  expect((await listRemoteHosts()).map(row => row.name)).toEqual(['Lab']);
});

it('rejects imports of a removed host endpoint instead of orphaning its old identity',async()=>{
  const first=await saveRemoteHost(fixture);
  await deleteRemoteHost(first.id);
  const incoming=parseRemoteTargets(JSON.stringify([{...fixture,name:'Lab imported'}]));
  await expect(importRemoteHosts(incoming)).rejects.toThrow(/Restore|removed host/i);
  expect(await listRemoteHosts()).toEqual([]);
  expect((await listRemovedHosts())[0]?.profile.id).toBe(first.id);
  expect((await restoreRemoteHost(first.id)).id).toBe(first.id);
});

it.each(['ssh', 'winrm', 'powershell', 'whm', 'custom'] as const)('prepares %s profiles but only builds SSH invocations', type => {
  const profile = normalizeHost({ ...fixture, type });
  if (type !== 'ssh') { expect(() => buildSshHostArgs(profile, 'hostname')).toThrow('not available'); return; }
  const command = "printf '%s' 'hello; world'";
  const args = buildSshHostArgs(profile, command);
  expect(args).toContain('BatchMode=yes');
  expect(args).toContain('StrictHostKeyChecking=yes');
  expect(args.slice(-3)).toEqual(['--', 'tester@server.example', command]);
  expect(args).toContain(path.join(os.homedir(), '.ssh', 'marks-key-mestra'));
});

it('rejects option injection, invalid users and NUL commands', () => {
  for (const patch of [{ host: '-oProxyCommand=bad' }, { user: 'a b' }, { host: 'x\nother' }, { port: 65536 }]) {
    expect(() => normalizeHost({ ...fixture, ...patch })).toThrow();
  }
  expect(() => buildSshHostArgs(normalizeHost(fixture), 'echo\0bad')).toThrow();
});

it.each(['marks1', 'MARKS12', 'marks999', 'marks-coo', 'MARKS-CTO', 'marks-cqo', 'marks-cio', 'marks-cpo', 'marks-cko', 'marks-cco', 'marks-anyrole'])(
  'refuses reserved Company name %s on new host save', async name => {
    await expect(saveRemoteHost({ ...fixture, name })).rejects.toThrow(/reserved for Company employees/);
    expect(await listRemoteHosts()).toEqual([]);
  }
);

it('rejects renaming an existing host to a seat or role and preserves its saved identity', async () => {
  const saved = await saveRemoteHost({ ...fixture, name: 'server1' });
  for (const name of ['MARKS2', 'marks-cto']) {
    await expect(saveRemoteHost({ ...saved, name })).rejects.toThrow(/reserved for Company employees/);
    expect(await listRemoteHosts()).toEqual([saved]);
  }
  await saveRemoteHost({ ...saved, name: 'server2' });
  expect((await listRemoteHosts())[0]).toMatchObject({ id: saved.id, name: 'server2' });
});

it('rejects a reserved host in atomic imports without affecting existing profiles', async () => {
  const saved = await saveRemoteHost({ ...fixture, name: 'server1' });
  const candidates = parseRemoteTargets(JSON.stringify([
    { ...fixture, name: 'server3', host: 'other.example' },
    { ...fixture, name: 'mArKs-CpO', host: 'role.example' }
  ]));
  await expect(importRemoteHosts(candidates)).rejects.toThrow(/reserved for Company employees/);
  expect(await listRemoteHosts()).toEqual([saved]);
});

it('keeps legacy reserved profiles operational, updates by the same identity and lets them be renamed or restored', async () => {
  const legacy = { ...fixture, name: 'MARKS4', id: '11111111-1111-4111-8111-111111111111' };
  await writeFile(path.join(directory, 'hosts.json'), JSON.stringify([legacy]));
  expect(await listRemoteHosts()).toEqual([legacy]);
  // Updating an existing legacy ID (including endpoint changes) keeps identity stable.
  expect(await saveRemoteHost({ ...legacy, port: 2201 })).toMatchObject({ ...legacy, port: 2201 });
  expect(await listRemoteHosts()).toHaveLength(1);
  await expect(saveRemoteHost({ ...legacy, id: '22222222-2222-4222-8222-222222222222' }))
    .rejects.toThrow(/reserved for Company employees/);
  await expect(saveRemoteHost({ ...legacy, name: 'marks-cto' })).rejects.toThrow(/reserved for Company employees/);
  await expect(saveRemoteHost({ ...legacy, name: 'marks4' })).rejects.toThrow(/reserved for Company employees/);
  await expect(saveRemoteHost({ ...fixture, name: 'MARKS4' })).rejects.toThrow(/reserved for Company employees/);
  await deleteRemoteHost(legacy.id);
  await expect(saveRemoteHost(legacy)).rejects.toThrow(/reserved for Company employees/);
  expect(await restoreRemoteHost(legacy.id)).toEqual({ ...legacy, port: 2201 });
  expect(await listRemoteHosts()).toEqual([{ ...legacy, port: 2201 }]);
  const renamed = await saveRemoteHost({ ...legacy, port: 2201, name: 'server4' });
  expect(renamed.id).toBe(legacy.id);
  expect(await listRemoteHosts()).toEqual([renamed]);
});

it('requires an exact one-time decision and isolates then revokes chat grants', async () => {
  const first = requestRemoteApproval('chat-a', 'tester@server.example:2222', 'hostname');
  const offered = remoteApprovals()[0]!;
  expect(offered).toMatchObject({ chat: 'chat-a', host: 'tester@server.example:2222', command: 'hostname' });
  expect(decideRemoteApproval('wrong-id', 'once')).toBe(false);
  expect(decideRemoteApproval(offered.id, 'session')).toBe(true);
  expect(await first).toBe(true);
  expect(decideRemoteApproval(offered.id, 'once')).toBe(false);
  expect(await requestRemoteApproval('chat-a', offered.host, 'pwd')).toBe(true);
  const other = requestRemoteApproval('chat-b', offered.host, 'pwd');
  revokeRemoteChat('chat-b'); expect(await other).toBe(false);
  revokeRemoteChat('chat-a');
  const revoked = requestRemoteApproval('chat-a', offered.host, 'pwd');
  expect(remoteApprovals()).toHaveLength(1);
  resetRemoteApprovals(); expect(await revoked).toBe(false);
});
