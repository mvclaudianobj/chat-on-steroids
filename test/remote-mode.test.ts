vi.mock('../src/main/linux-secret-service.js', () => ({ readUnlockedSafeStorageItems: async () => [] }));
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers.js';
import { initDurableStore, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSessionStore, resetSessionStoreForTests, createSession, getSession } from '../src/main/session/store.js';
import { remoteHostsFileForTests, saveRemoteHost } from '../src/main/remote/hosts.js';
import { addRemoteProfileProject, createRemoteProfileProject, assignSessionProject, projectWorkspace, listProjects, migrateRemoteProjectNames, renameProject } from '../src/main/projects.js';
import { remoteModeInstructions, remoteModeView, setChatRemoteMode, mentionedRemoteInstructions } from '../src/main/remote/mode.js';
import { remoteApprovals, requestRemoteApproval, decideRemoteApproval, resetRemoteApprovals } from '../src/main/remote/approval.js';

let directory: string;
const legacyHost = { id: '11111111-1111-4111-8111-111111111111',
  name: 'marks1', type: 'ssh' as const, host: 'one.example', port: 22, user: 'worker' };
async function seedLegacyHost(): Promise<typeof legacyHost> {
  await writeFile(path.join(directory,'hosts.json'),JSON.stringify([legacyHost]));
  return legacyHost;
}
beforeEach(async () => {
  directory = await makeTempDir('marks-mode-');
  initConfigPath(directory); initDurableStore(directory); initSessionStore(directory);
  remoteHostsFileForTests(path.join(directory, 'hosts.json'));
  await mkdir(path.join(directory, 'local'));
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'test', path: directory }] });
});
afterEach(async () => {
  resetRemoteApprovals(); resetSessionStoreForTests(); resetDurableForTests();
  await removeTempDir(directory);
});

it('binds per chat, injects reference-only instructions and revokes grants on profile change or Off', async () => {
  const first = await saveRemoteHost({ name: 'Remote Lab', type: 'ssh', host: 'first.example', port: 22, user: 'worker' });
  const second = await saveRemoteHost({ name: 'Second', type: 'ssh', host: 'second.example', port: 22, user: 'worker' });
  const chat = await createSession({ conversationId: 'conversation-a' });
  await setChatRemoteMode(chat.id, first.id);
  expect((await getSession(chat.id))?.remoteMode).toEqual({ profileId: first.id });
  expect(await remoteModeView(chat.id)).toMatchObject({ name: 'Remote Lab' });
  const instruction = await remoteModeInstructions(chat.id);
  expect(instruction).toContain('remote_exec');
  expect(instruction).toContain('SFTP');
  expect(instruction).toContain('Cofre K');
  const approved = requestRemoteApproval('conversation-a', 'first.example', 'pwd');
  decideRemoteApproval(remoteApprovals()[0]!.id, 'session');
  expect(await approved).toBe(true);
  expect(await requestRemoteApproval('conversation-a', 'first.example', 'ls')).toBe(true);
  await setChatRemoteMode(chat.id, second.id);
  const pending = requestRemoteApproval('conversation-a', 'second.example', 'hostname');
  expect(remoteApprovals()).toHaveLength(1);
  await setChatRemoteMode(chat.id, null);
  expect(await pending).toBe(false);
  expect((await getSession(chat.id))?.remoteMode).toBeNull();
  expect(await remoteModeView(chat.id)).toBeNull();
  expect(await remoteModeInstructions(chat.id)).toContain('REMOTE MODE OFF');
});

it('creates a local mirror and new chats inherit the SSH profile without a grant', async () => {
  const host = await saveRemoteHost({ name: 'Lab', type: 'ssh', host: 'lab.example', port: 2222, user: 'worker' });
  const project = await addRemoteProfileProject(path.join(directory, 'local'), host.id, '/srv/work');
  expect(project.remote).toBeUndefined();
  expect(project.remoteProfile).toEqual({ profileId: host.id, folder: '/srv/work' });
  expect((await projectWorkspace(project.id)).real).toBe(path.join(directory, 'local'));
  const chat = await createSession({ conversationId: 'conversation-b' });
  await assignSessionProject(chat.id, project.id);
  expect((await getSession(chat.id))?.remoteMode).toEqual({ profileId: host.id });
  expect(await remoteModeView(chat.id)).toMatchObject({ name: 'Lab' });
  expect(remoteApprovals()).toEqual([]);
  await setChatRemoteMode(chat.id, null);
  expect(await remoteModeView(chat.id)).toBeNull();
});

it('directs a named host mention to remote_exec, not a local directory', async () => {
  await seedLegacyHost();
  expect(await mentionedRemoteInstructions('conecte no marks1 e avalie os tmps')).toContain('remote_exec');
  expect(await mentionedRemoteInstructions('conecte no marks1 e avalie os tmps')).toContain('not a local filesystem directory');
  expect(await mentionedRemoteInstructions('prefixmarks1suffix')).toBe('');
});

it('creates a private automatic mirror without a local folder picker', async () => {
  const host = await seedLegacyHost();
  const project = await createRemoteProfileProject(directory, host.id, '/var/backups');
  expect(project.remoteProfile).toEqual({ profileId: host.id, folder: '/var/backups' });
  expect(project.path).toContain('remote-mirrors');
  expect(project.name).toBe('marks1');
  const chat = await createSession({ conversationId: 'mirror-chat' });
  await assignSessionProject(chat.id, project.id);
  const prompt = await remoteModeInstructions(chat.id);
  expect(prompt).toContain('directory /var/backups');
  expect(prompt).toContain('NOT local work');
  expect((await getSession(chat.id))?.remoteMode).toEqual({ profileId: host.id });
});

it('names additional remote folders with profile and path, keeping the cache hash internal', async () => {
  const host = await seedLegacyHost();
  const first = await createRemoteProfileProject(directory, host.id, '/srv/first');
  const second = await createRemoteProfileProject(directory, host.id, '/srv/second');
  expect(first.name).toBe('marks1');
  expect(second.name).toBe('marks1 · /srv/second');
  expect(second.path).toMatch(/[a-f0-9]{24}$/);
});

it('migrates only untouched legacy mirror-hash names and never overwrites a customized name', async () => {
  const host = await seedLegacyHost();
  const first = await createRemoteProfileProject(directory, host.id, '/srv/app');
  const second = await createRemoteProfileProject(directory, host.id, '/srv/other');
  const custom = await renameProject(second.id, 'Production SSH');
  await writeDurableNow('projects', [{ ...first, name: path.basename(first.path) }, custom]);
  expect(await migrateRemoteProjectNames()).toBe(1);
  const projects = await listProjects();
  expect(projects.find(p => p.id === first.id)?.name).toBe('marks1 · /srv/app');
  expect(projects.find(p => p.id === second.id)?.name).toBe('Production SSH');
  expect(await migrateRemoteProjectNames()).toBe(0);
  expect((await listProjects()).find(p => p.id === first.id)?.path).toBe(first.path);
  expect((await renameProject(first.id, '  Important Remote  ')).name).toBe('Important Remote');
  await expect(renameProject(first.id, '   ')).rejects.toThrow();
  await expect(renameProject(first.id, 'a'.repeat(161))).rejects.toThrow();
});
