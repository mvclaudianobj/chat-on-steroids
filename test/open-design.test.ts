import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectOpenDesignExecutable, openDesignDaemonHealth, openDesignEnvironment,
  openDesignSkillLibraryId, parseOpenDesignSkillBody, parseOpenDesignSkills } from '../src/main/plugins/open-design.js';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initSkillsPath } from '../src/main/skills.js';
import { listSkillLibrary } from '../src/main/skill-library.js';
import { pluginManager } from '../src/main/plugins/manager.js';

const servers: Server[] = [];
const folders: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  await Promise.all(folders.splice(0).map(folder => fs.rm(folder, { recursive: true, force: true })));
});

describe('OpenDesign local plugin adapter', () => {
  it('detects a per-user wrapper only after identity and MCP checks', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-opendesign-'));
    folders.push(home);
    const wrapper = path.join(home, '.local/share/open-design/bin/open-design-od');
    await fs.mkdir(path.dirname(wrapper), { recursive: true });
    await fs.writeFile(wrapper, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "OpenDesign v0.27.2"; else echo "Usage: OpenDesign mcp [options]"; fi\n');
    await fs.chmod(wrapper, 0o700);
    const found = await detectOpenDesignExecutable({ env: { HOME: home, PATH: '' }, platform: 'linux' });
    expect(found).toEqual({ command: await fs.realpath(wrapper), version: '0.27.2' });
  });

  it('never accepts coreutils od from system search paths', async () => {
    const result = await detectOpenDesignExecutable({ env: { HOME: '/nonexistent', PATH: '/usr/bin:/bin' }, platform: 'linux' });
    expect(result).toBeNull();
  });

  it('uses only loopback health and accepts a bounded healthy response', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, version: '0.27.2' }));
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected local TCP address');
    expect(await openDesignDaemonHealth({ url: `http://127.0.0.1:${address.port}/api/health` }))
      .toEqual({ healthy: true, version: '0.27.2' });
    await expect(openDesignDaemonHealth({ url: 'http://example.com/api/health' })).rejects.toThrow('loopback');
  });

  it('cancels an oversized health response as soon as the byte limit is crossed', async () => {
    let closed = false;
    const fetcher: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(' '.repeat(9_000))); },
      cancel() { closed = true; },
    }), { status: 200 });
    await expect(openDesignDaemonHealth({ url: 'http://127.0.0.1:17456/api/health', fetcher }))
      .resolves.toEqual({ healthy: false, version: null });
    expect(closed).toBe(true);
  });

  it('lists enabled OpenDesign Skills even when managed Skills storage is unavailable', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-opendesign-skills-'));
    folders.push(home);
    initConfigPath(home);
    await saveConfig(defaultConfig());
    await initSkillsPath(home);
    await fs.writeFile(path.join(home, 'skills', '.disabled-skills.json'), '{ invalid');
    await expect(initSkillsPath(home)).rejects.toThrow();
    const listing = vi.spyOn(pluginManager, 'openDesignSkills').mockResolvedValue([{
      id: 'design-review', name: 'Design Review', description: 'Review a design', revision: 'a'.repeat(64),
    }]);
    const library = await listSkillLibrary();
    expect(listing).toHaveBeenCalledOnce();
    expect(library.skills).toMatchObject([{ name: 'Design Review', source: 'opendesign-plugin', openDesign: { skillId: 'design-review' } }]);
    vi.restoreAllMocks();
  });

  it('removes telemetry credentials and enables the documented opt-out', () => {
    expect(openDesignEnvironment({ PATH: '/bin', POSTHOG_KEY: 'secret', LANGFUSE_SECRET_KEY: 'secret2' }))
      .toEqual({ PATH: '/bin', DO_NOT_TRACK: '1' });
  });

  it('bounds MCP skills and produces stable namespaced IDs', () => {
    const rows = parseOpenDesignSkills({ skills: [
      { id: 'design-review', name: 'Design Review', description: 'Check the layout' },
      { id: 'design-review', name: 'Duplicate' },
      { id: '../outside', name: 'Unsafe' },
    ] });
    expect(rows).toHaveLength(1);
    expect(openDesignSkillLibraryId(rows[0]!)).toMatch(/^opendesign-design-review-/);
    expect(parseOpenDesignSkills({ skills: new Array(257).fill({ id: 'a', name: 'A' }) })).toEqual([]);
    expect(parseOpenDesignSkillBody('# Skill')).toBe('# Skill');
    expect(() => parseOpenDesignSkillBody('')).toThrow('invalid or oversized');
  });
});
