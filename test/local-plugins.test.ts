import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { localPluginsSnapshot, resolveLocalPluginSkill, setLocalPluginsDirectory } from '../src/main/local-plugins.js';

let temp = '';
let plugins = '';

beforeEach(async () => {
  temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-local-plugins-'));
  plugins = path.join(temp, 'plugins');
  await fs.mkdir(plugins);
  initDurableStore(temp);
});

afterEach(async () => {
  resetDurableForTests();
  if (temp) await fs.rm(temp, { recursive: true, force: true });
});

describe('local plugin discovery', () => {
  it('defaults to an empty private folder and discovers only supported local entries', async () => {
    expect(await localPluginsSnapshot()).toEqual({ directory: null, status: 'unconfigured', plugins: [], skills: [], skillsTruncated: false });
    const skill = path.join(plugins, 'freevideo', 'skills', 'sample');
    const standaloneSkill = path.join(plugins, 'misc', 'second-skill');
    await fs.writeFile(path.join(plugins, 'SKILL.md'), 'Root container is not itself an importable Skill.');
    await fs.mkdir(skill, { recursive: true });
    await fs.mkdir(standaloneSkill, { recursive: true });
    await fs.writeFile(path.join(plugins, 'freevideo', 'freevideo-cli.mjs'), '');
    await fs.writeFile(path.join(skill, 'SKILL.md'), '---\nname: sample\ndescription: test\n---\n');
    await fs.writeFile(path.join(standaloneSkill, 'SKILL.md'), '---\nname: second\ndescription: test\n---\n');
    await setLocalPluginsDirectory(plugins);
    const snapshot = await localPluginsSnapshot();
    expect(snapshot.directory).toBe(await fs.realpath(plugins));
    expect(snapshot.status).toBe('ready');
    expect(snapshot.skillsTruncated).toBe(false);
    expect(snapshot.skills.some(item => item.key === '.')).toBe(false);
    expect(snapshot.plugins.find(plugin => plugin.id === 'freevideo')).toMatchObject({
      available: true,
      skills: [{ key: 'freevideo/skills/sample', relativePath: 'freevideo/skills/sample', name: 'sample' }]
    });
    await expect(resolveLocalPluginSkill('freevideo/skills/sample')).resolves.toEqual({ directory: skill, root: await fs.realpath(plugins) });
    await expect(resolveLocalPluginSkill('misc/second-skill')).resolves.toEqual({ directory: standaloneSkill, root: await fs.realpath(plugins) });
  });

  it.skipIf(process.platform === 'win32')('does not follow links and does not resolve renderer-supplied paths', async () => {
    const outside = path.join(temp, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'SKILL.md'), '---\nname: outside\ndescription: test\n---\n');
    await fs.mkdir(path.join(plugins, 'chat-marks-control'), { recursive: true });
    await fs.mkdir(path.join(plugins, 'credentials-private'), { recursive: true });
    await fs.symlink(outside, path.join(plugins, 'chat-marks-control', 'linked-skill'));
    await fs.writeFile(path.join(plugins, 'credentials-private', 'SKILL.md'), 'must not be discovered');
    await setLocalPluginsDirectory(plugins);
    const snapshot = await localPluginsSnapshot();
    expect(snapshot.plugins.find(plugin => plugin.id === 'chat-marks-control')?.skills).toEqual([]);
    expect(snapshot.skills).toEqual([]);
    await expect(resolveLocalPluginSkill('../../outside')).rejects.toThrow('Select a listed local Skill');
  });

  it('leaves the configured root visibly empty if the selected folder disappears', async () => {
    await setLocalPluginsDirectory(plugins);
    await fs.rm(plugins, { recursive: true, force: true });
    expect(await localPluginsSnapshot()).toEqual({ directory: await fs.realpath(plugins).catch(() => plugins), status: 'unavailable', plugins: [], skills: [], skillsTruncated: false });
  });

  it('reports when the bounded scan finds more than 128 Skills', async () => {
    for (let index = 0; index < 129; index++) {
      const skill = path.join(plugins, `skill-${index}`);
      await fs.mkdir(skill);
      await fs.writeFile(path.join(skill, 'SKILL.md'), 'content');
    }
    await setLocalPluginsDirectory(plugins);
    const snapshot = await localPluginsSnapshot();
    expect(snapshot.status).toBe('ready');
    expect(snapshot.skills).toHaveLength(128);
    expect(snapshot.skillsTruncated).toBe(true);
  });
});
