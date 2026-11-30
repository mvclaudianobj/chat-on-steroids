import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginManager } from '../src/main/plugins/manager.js';

function managerWithLiveFixture() {
  const manager = new PluginManager();
  const tools = [{ name: 'list_skills', inputSchema: { type: 'object', properties: {} } }];
  const client = {
    callTool: vi.fn(async () => ({ isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ skills: [
      { id: 'design-review', name: 'Design Review', description: 'Review a layout' },
    ] }) }] })),
    readResource: vi.fn(async () => ({ contents: [{ uri: 'od://skills/design-review/SKILL.md', text: '# Design Review' }] })),
  };
  const live = { client, tools, users: 0 };
  const internal = manager as unknown as {
    records: Array<{ id: string; catalogId: string; enabled: boolean; status: string; disabledTools: string[] }>;
    live: Map<string, typeof live>;
  };
  internal.records.push({ id: 'od-row', catalogId: 'opendesign', enabled: true, status: 'ready', disabledTools: [] });
  internal.live.set('od-row', live);
  return { manager, client, live, internal };
}

describe('OpenDesign PluginManager Skills', () => {
  afterEach(() => vi.restoreAllMocks());

  it('lists and reads Skills through the exact ready MCP owner', async () => {
    const { manager, client } = managerWithLiveFixture();
    const rows = await manager.openDesignSkills();
    expect(rows).toMatchObject([{ id: 'design-review', name: 'Design Review' }]);
    const text = await manager.readOpenDesignSkill('design-review', rows[0]!.revision);
    expect(text).toBe('# Design Review');
    expect(client.callTool).toHaveBeenCalled();
    expect(client.readResource).toHaveBeenCalledWith({ uri: 'od://skills/design-review/SKILL.md' }, expect.any(Object));
  });

  it('refuses stale revisions and a live connection replaced while listing', async () => {
    const stale = managerWithLiveFixture();
    await expect(stale.manager.readOpenDesignSkill('design-review', '0'.repeat(64))).rejects.toThrow(/changed/);
    expect(stale.client.readResource).not.toHaveBeenCalled();

    const rebound = managerWithLiveFixture();
    rebound.client.callTool.mockImplementationOnce(async () => {
      rebound.internal.live.set('od-row', { ...rebound.live, client: { ...rebound.live.client } });
      return { isError: false, content: [{ type: 'text', text: JSON.stringify({ skills: [
        { id: 'design-review', name: 'Design Review', description: 'Review a layout' },
      ] }) }] };
    });
    await expect(rebound.manager.openDesignSkills(true)).resolves.toEqual([]);
  });

  it('does not expose Skills from a disabled, non-ready or unrelated plugin', async () => {
    const { manager, client, internal } = managerWithLiveFixture();
    internal.records[0]!.enabled = false;
    await expect(manager.openDesignSkills()).resolves.toEqual([]);
    internal.records[0]!.enabled = true;
    internal.records[0]!.status = 'connecting';
    await expect(manager.openDesignSkills()).resolves.toEqual([]);
    internal.records[0]!.status = 'ready';
    internal.records[0]!.catalogId = 'other-plugin';
    await expect(manager.openDesignSkills()).resolves.toEqual([]);
    expect(client.callTool).not.toHaveBeenCalled();
  });

  it('does not invoke list_skills when the user disabled that plugin tool', async () => {
    const { manager, client, internal } = managerWithLiveFixture();
    internal.records[0]!.disabledTools.push('list_skills');
    await expect(manager.openDesignSkills(true)).resolves.toEqual([]);
    expect(client.callTool).not.toHaveBeenCalled();
  });
});
