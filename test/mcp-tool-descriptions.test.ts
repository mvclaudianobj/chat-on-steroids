import { expect, it } from 'vitest';
import { buildServer, type ToolContext } from '../src/main/mcp/tools.js';
import { SURFACES } from '../src/main/mcp/surfaces.js';
import { DEFAULT_CAPABILITIES } from '../src/shared/types.js';
import type { PluginToolSchema } from '../src/shared/plugin-refresh.js';

function collectSchemaDescriptions(value: unknown, result: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectSchemaDescriptions(item, result);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'description' && typeof item === 'string') result.push(item);
      else collectSchemaDescriptions(item, result);
    }
  }
  return result;
}

async function publishedDescriptions(surface: 'core' | 'desktop') {
  const ctx: ToolContext = {
    roots: [], caps: { ...DEFAULT_CAPABILITIES }, exposedCaps: { ...DEFAULT_CAPABILITIES },
    readOnly: false, privacyScreenshots: false, sessionTools: true, agentTools: true,
    exposedSessionTools: true, exposedAgentTools: true, exposedFinishTool: true,
    exposedUserRequests: true, exposedLinuxDesktop: true, exposedFind: true,
    exposedCoreChatTools: true
  };
  let tools: PluginToolSchema[] = [];
  const server = buildServer(ctx, surface, (_name, _version, _instructions, declarations) => { tools = declarations; });
  await server.close();
  return tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    schemaDescriptions: collectSchemaDescriptions(tool.inputSchema)
  }));
}

it('snapshots the published Core and Desktop tool and field descriptions', async () => {
  const core = await publishedDescriptions('core');
  const desktop = await publishedDescriptions('desktop');
  expect({ surfaces: Object.fromEntries(Object.entries(SURFACES).map(([key, value]) => [key, value.description])), core, desktop })
    .toMatchSnapshot();
});

it('keeps published tool descriptions descriptive rather than imperative or compositional', async () => {
  const core = await publishedDescriptions('core');
  const desktop = await publishedDescriptions('desktop');
  const all = [...core, ...desktop].flatMap(tool => [tool.description, ...tool.schemaDescriptions]);
  const imperative = /(?:^|[.!?]\s+)(?:use|never|do not|don't|must|should|prefer|choose|select|call|keep|send|report|wait|observe|start|open|inspect|attach|release|read(?!-only)|write|run|pass|wrap|forward|batch|avoid|omit|copy|quote|continue|name|return|type|click|set|replace|move|scroll|activate)\b/i;
  const findings = all.filter(description => imperative.test(description));
  expect(findings).toEqual([]);
});
