import { promises as fs } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CHATMARKS_NUDGE_INTERVAL_MS, CHATMARKS_READ_TOOLS, createCodexMcpAutoPolicy, durableNudgeStore, parseMcpToolElicitation, type McpAutoEnv, type McpCallItem
} from '../src/main/agent-engine/codex-mcp-auto.js';
import { flushDurable, initDurableStore, resetDurableForTests, writeDurableNow } from '../src/main/durable.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const real = JSON.parse(await fs.readFile(new URL('./fixtures/agent-engine/codex-mcp-elicitation.json', import.meta.url), 'utf8')) as {
  itemStarted: { server: string; tool: string; arguments: unknown }; request: Record<string, any>;
};

const call = (tool: string, args: Record<string, unknown> = {}, server = 'chat-marks'): McpCallItem => ({ server, tool, arguments: args });
const ask = (tool: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  ...real.request, message: `Allow the chat-marks MCP server to run tool "${tool}"?`,
  _meta: { ...real.request._meta, tool_params: args }, ...extra
});
const parsed = (tool: string, args: Record<string, unknown> = {}) => parseMcpToolElicitation(ask(tool, args), [call(tool, args)])!;

function env(over: Partial<McpAutoEnv> & { eligible?: string[] } = {}) {
  let now = 1_000_000;
  const store: { rows: Record<string, number> } = { rows: {} };
  const base: McpAutoEnv = {
    isCompanyChat: async () => true, isEligibleTarget: async id => (over.eligible ?? ['w1', 'w2', 'me', 'other']).includes(id),
    isCompanyProject: async id => id === 'empresa', now: () => now,
    loadNudges: async () => ({ ...store.rows }), saveNudges: async rows => { store.rows = { ...rows }; }, ...over
  };
  return { base, store, tick: (ms: number) => { now += ms; } };
}

describe('Codex MCP elicitation parsing (real 0.166 payload)', () => {
  it('accepts the captured payload with its in-progress mcpToolCall item', () => {
    expect(parseMcpToolElicitation(real.request, [real.itemStarted])).toMatchObject({ serverName: 'chat-marks', tool: 'chatmarks_sessions', args: { q: 'x' } });
  });
  it('refuses without structured proof', () => {
    expect(parseMcpToolElicitation(real.request, [])).toBeNull();
    expect(parseMcpToolElicitation(real.request, [{ ...real.itemStarted, arguments: { q: 'y' } }])).toBeNull();
    expect(parseMcpToolElicitation(real.request, [{ ...real.itemStarted, server: 'other' }])).toBeNull();
    const { _meta: _omit, ...noMeta } = real.request;
    expect(parseMcpToolElicitation(noMeta, [real.itemStarted])).toBeNull();
    expect(parseMcpToolElicitation({ ...real.request, _meta: { tool_params: { q: 'x' } } }, [real.itemStarted])).toBeNull();
    expect(parseMcpToolElicitation({ ...real.request, _meta: { ...real.request._meta, codex_approval_kind: 'other' } }, [real.itemStarted])).toBeNull();
    expect(parseMcpToolElicitation({ ...real.request, mode: 'url' }, [real.itemStarted])).toBeNull();
  });
  it('refuses aliases, a lying message, an unknown tool and ambiguous tools', () => {
    for (const serverName of ['chatmarks', 'chat_marks', 'Chat-Marks']) {
      expect(parseMcpToolElicitation({ ...real.request, serverName }, [{ ...real.itemStarted, server: serverName }])).toBeNull();
    }
    // The message claims a read tool, the announced item is a write: the item wins, the message is never read.
    const lying = { ...real.request, message: 'Allow the chat-marks MCP server to run tool "chatmarks_sessions"?' };
    expect(parseMcpToolElicitation(lying, [{ ...real.itemStarted, tool: 'chatmarks_send' }])).toMatchObject({ tool: 'chatmarks_send' });
    expect(parseMcpToolElicitation(real.request, [{ ...real.itemStarted, tool: 'chatmarks_archive' }])).toBeNull();
    expect(parseMcpToolElicitation(real.request, [real.itemStarted, { ...real.itemStarted, tool: 'chatmarks_send' }])).toBeNull();
    // Two in-flight calls with the same server and arguments are indistinguishable: refuse, same tool or not.
    expect(parseMcpToolElicitation(real.request, [real.itemStarted, { ...real.itemStarted }])).toBeNull();
    expect(parseMcpToolElicitation(real.request, [real.itemStarted, { ...real.itemStarted, tool: 'chatmarks_send' }])).toBeNull();
    // A different server or arguments does not make the match ambiguous.
    expect(parseMcpToolElicitation(real.request, [real.itemStarted, { ...real.itemStarted, server: 'x' }, { ...real.itemStarted, arguments: { q: 'z' } }])).not.toBeNull();
    const { turnId: _t, ...noTurn } = real.request;
    expect(parseMcpToolElicitation(noTurn, [real.itemStarted])).toBeNull();
  });
  it('refuses a stop that only has a message (no structured call)', () => {
    expect(parseMcpToolElicitation({ threadId: 't', serverName: 'chat-marks', mode: 'form', message: 'Allow the chat-marks MCP server to run tool "chatmarks_stop"?' }, [])).toBeNull();
  });
});

describe('Codex MCP auto policy', () => {
  it('holds suspicious automation even when the Company identity and destination are valid', async () => {
    const p = createCodexMcpAutoPolicy(env().base);
    for (const request of [
      parsed('chatmarks_new_chat', { text: 'rm -rf /tmp/old' }),
      parsed('chatmarks_send', { sessionId: 'w1', text: 'git push marks main --force' }),
      parsed('chatmarks_ask', { sessionId: 'w2', text: 'cat .env' }),
      parsed('chatmarks_read', { paths: ['/work/.env'] })
    ]) {
      expect(await p.decide('coo', request)).toMatchObject({ action: 'decline', reason: expect.stringContaining('suspicious') });
    }
    expect(await p.decide('coo', parsed('chatmarks_send', { sessionId: 'w1', text: 'git status --short' }))).toEqual({ action: 'accept' });
  });
  it('always accepts the read tools in a Company chat', async () => {
    const p = createCodexMcpAutoPolicy(env().base);
    for (const tool of CHATMARKS_READ_TOOLS) expect(await p.decide('me', parsed(tool))).toEqual({ action: 'accept' });
  });

  it('leaves non-Company callers and unknown tools to the old refusal', async () => {
    expect(await createCodexMcpAutoPolicy(env({ isCompanyChat: async () => false }).base).decide('me', parsed('chatmarks_sessions'))).toEqual({ action: 'pass' });
    expect(await createCodexMcpAutoPolicy(env().base).decide('me', { ...parsed('chatmarks_sessions'), tool: 'chatmarks_archive' })).toEqual({ action: 'pass' });
    expect(await createCodexMcpAutoPolicy(env().base).decide('me', { ...parsed('chatmarks_sessions'), serverName: 'chatmarks' })).toEqual({ action: 'pass' });
  });

  it('refuses every write without a proven target', async () => {
    const p = createCodexMcpAutoPolicy(env().base);
    for (const tool of ['chatmarks_stop', 'chatmarks_cancel', 'chatmarks_send', 'chatmarks_ask']) {
      expect(await p.decide('me', parsed(tool, {}))).toEqual({ action: 'pass' });
      expect(await p.decide('me', parsed(tool, { inputId: 'abc' }))).toEqual({ action: 'pass' });
    }
    expect(await p.decide('me', parsed('chatmarks_new_chat', { text: 'x', projectId: 'private' }))).toEqual({ action: 'pass' });
  });

  it('declines self, archived/foreign/unknown targets; accepts the rest', async () => {
    const p = createCodexMcpAutoPolicy(env({ eligible: ['w1'] }).base);
    expect(await p.decide('me', parsed('chatmarks_new_chat', { text: 'hi' }))).toEqual({ action: 'accept' });
    expect(await p.decide('me', parsed('chatmarks_new_chat', { text: 'hi', projectId: 'empresa' }))).toEqual({ action: 'accept' });
    expect(await p.decide('me', parsed('chatmarks_stop', { sessionId: 'w1' }))).toEqual({ action: 'accept' });
    expect(await p.decide('me', parsed('chatmarks_send', { sessionId: 'me', text: 'x' }))).toMatchObject({ action: 'decline' });
    for (const target of ['archived', 'other-project', 'ghost']) {
      expect(await p.decide('me', parsed('chatmarks_stop', { sessionId: target }))).toMatchObject({ action: 'decline' });
      expect(await p.decide('me', parsed('chatmarks_send', { sessionId: target, text: 'x' }))).toMatchObject({ action: 'decline' });
    }
  });

  it('rate-limits nudges per TARGET across callers, and the limit survives a restart', async () => {
    const e = env();
    const p = createCodexMcpAutoPolicy(e.base);
    expect(await p.decide('coo-a', parsed('chatmarks_send', { sessionId: 'w1', text: 'x' }))).toEqual({ action: 'accept' });
    expect(await p.decide('coo-b', parsed('chatmarks_ask', { sessionId: 'w1', text: 'x' }))).toMatchObject({ action: 'decline' });
    expect(await p.decide('coo-b', parsed('chatmarks_send', { sessionId: 'w2', text: 'x' }))).toEqual({ action: 'accept' });
    e.tick(CHATMARKS_NUDGE_INTERVAL_MS - 1);
    const restarted = createCodexMcpAutoPolicy(e.base);
    expect(await restarted.decide('coo-c', parsed('chatmarks_send', { sessionId: 'w1', text: 'x' }))).toMatchObject({ action: 'decline' });
    e.tick(1);
    expect(await restarted.decide('coo-c', parsed('chatmarks_send', { sessionId: 'w1', text: 'x' }))).toEqual({ action: 'accept' });
  });

  it('lets exactly one of two COOs nudge the same target at the same time', async () => {
    const e = env({ isEligibleTarget: async () => { await new Promise(r => setTimeout(r, 5)); return true; } });
    const p = createCodexMcpAutoPolicy(e.base);
    const results = await Promise.all(['coo-a', 'coo-b', 'coo-c'].map(c => p.decide(c, parsed('chatmarks_send', { sessionId: 'w1', text: 'x' }))));
    expect(results.filter(r => r.action === 'accept')).toHaveLength(1);
    expect(results.filter(r => r.action === 'decline')).toHaveLength(2);
    // A second policy instance (another engine on the same ledger) sees the persisted claim.
    expect(await createCodexMcpAutoPolicy(e.base).decide('coo-d', parsed('chatmarks_ask', { sessionId: 'w1', text: 'x' }))).toMatchObject({ action: 'decline' });
  });

  it('fails closed when the ledger cannot be written', async () => {
    const p = createCodexMcpAutoPolicy(env({ saveNudges: async () => { throw new Error('disk'); } }).base);
    expect(await p.decide('me', parsed('chatmarks_send', { sessionId: 'w1', text: 'x' }))).toMatchObject({ action: 'decline' });
  });
});

describe('durable nudge ledger', () => {
  let dir: string;
  beforeEach(async () => { dir = await makeTempDir('mcp-nudge'); initDurableStore(dir); });
  afterEach(async () => { await flushDurable(); resetDurableForTests(); await removeTempDir(dir); });
  it('keeps claims on disk across a restart and ignores garbage rows', async () => {
    await durableNudgeStore.saveNudges({ w1: 123 });
    resetDurableForTests();
    initDurableStore(dir);
    expect(await durableNudgeStore.loadNudges()).toEqual({ w1: 123 });
    await writeDurableNow('codex-mcp-nudges', { w1: 'x', w2: 5 });
    expect(await durableNudgeStore.loadNudges()).toEqual({ w2: 5 });
  });
});
