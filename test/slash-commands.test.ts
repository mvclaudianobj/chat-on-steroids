import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_ENGINE_IDS, type AgentEngineId } from '../src/shared/agent-engine.js';
import {
  isSlashCommandText, parseSlash, slashAvailability, slashMenu, SLASH_COMMAND_NAMES, SLASH_COMMANDS, SLASH_RUNNING_REASON
} from '../src/shared/slash-commands.js';
import { runSlashCommand, type SlashDeps } from '../src/main/api-chat/slash-commands.js';
import type { ProjectorSink } from '../src/main/agent-engine/projector.js';
import type { AgentEngine } from '../src/main/agent-engine/types.js';
import type { ApiChatView } from '../src/shared/api-chat.js';
import type { SessionSummary } from '../src/shared/session.js';
import { createAutomationDriver } from '../src/main/api-chat/automation.js';
import type { CliAutomation } from '../src/shared/cli-automation.js';

const LIVE: AgentEngineId[] = ['codex', 'claude', 'opencode', 'cliproxy'];

describe('slash command registry per engine', () => {
  it('lists the first slice and parses only real commands', () => {
    expect(SLASH_COMMAND_NAMES).toEqual(['compact', 'resume', 'clear', 'model', 'permissions', 'status', 'help', 'goal', 'loop', 'schedule']);
    expect(parseSlash('/model gpt-6 ')).toEqual({ name: 'model', args: 'gpt-6' });
    expect(parseSlash('/usr/bin/env')).toBeNull();
    expect(isSlashCommandText('/compact')).toBe(true);
    // Engine-native commands that are not ours reach the engine as an ordinary message.
    expect(isSlashCommandText('/init')).toBe(false);
    expect(isSlashCommandText('please /compact')).toBe(false);
  });

  it.each(LIVE)('%s: every command is available except what the engine does not expose', engine => {
    for (const name of SLASH_COMMAND_NAMES) {
      const state = slashAvailability(name, engine);
      if (name === 'compact' && engine === 'cliproxy') {
        expect(state).toMatchObject({ ok: false, reason: { key: expect.stringContaining('nothing to compact') } });
      } else if (name === 'permissions' && engine !== 'codex') expect(state.ok).toBe(false);
      else expect(state.ok).toBe(true);
    }
  });

  it('a reserved engine exposes nothing and names the engine in the reason', () => {
    const state = slashAvailability('status', 'markscode');
    expect(state).toMatchObject({ ok: false, reason: { args: ['MarksCode', '/status'] } });
    expect(AGENT_ENGINE_IDS).toContain('markscode');
  });

  it('the menu filters by prefix, only while the name is being typed, and disables while a turn runs', () => {
    expect(slashMenu('hello', 'codex', false)).toEqual([]);
    expect(slashMenu('/model x', 'codex', false)).toEqual([]);
    expect(slashMenu('/', 'codex', false).map(entry => entry.name)).toEqual(SLASH_COMMANDS.map(command => command.name));
    expect(slashMenu('/c', 'codex', false).map(entry => entry.name)).toEqual(['compact', 'clear']);
    expect(slashMenu('/', 'codex', true).filter(entry => entry.enabled).map(entry => entry.name)).toEqual(['goal', 'loop', 'schedule']);
    expect(slashMenu('/CO', 'claude', false).map(entry => entry.name)).toEqual(['compact']);
    expect(slashMenu('/zzz', 'codex', false)).toEqual([]);
    const busy = slashMenu('/', 'codex', true);
    expect(busy.filter(entry => entry.blockedWhileRunning).every(entry => !entry.enabled && entry.reason?.key === SLASH_RUNNING_REASON)).toBe(true);
    const proxy = slashMenu('/compact', 'cliproxy', false)[0]!;
    expect(proxy.enabled).toBe(false);
    expect(proxy.reason?.key).toContain('nothing to compact');
  });
});

// ------------------------------------------------------------------ executor with fakes

interface Written { kind: string; text?: string; turnId?: string; outcome?: string }

function fixture(engineId: AgentEngineId, over: { running?: boolean; pending?: boolean; mixedBusy?: boolean; mixedLogical?: boolean; model?: string } = {}) {
  const written: Written[] = [];
  const calls: string[] = [];
  const sink = (): ProjectorSink => ({
    upsertMessage: async event => { written.push({ kind: event.kind, text: event.message.text }); },
    append: async event => { written.push({ kind: event.kind, ...('turnId' in event && event.turnId ? { turnId: event.turnId } : {}), ...('outcome' in event ? { outcome: event.outcome } : {}) }); },
    storedText: async text => ({ text, truncated: false, chars: text.length }),
    openTurn: async () => undefined, closeTurn: async () => undefined, changed: () => undefined, now: () => 1
  });
  const view = { sessionId: 'sess-main-1', conversationId: 'cosapi-1', engine: engineId, model: over.model ?? 'gpt-6', effort: null, running: !!over.running,
    approval: 'ask', ...(engineId === 'codex' ? { codexPermissions: 'read-only' } : {}), pending: over.pending ? { approvalId: 'a' } : null, route: 'direct' } as unknown as ApiChatView;
  const engine = {
    id: engineId, label: engineId, terminalMode: null,
    view: async () => view,
    send: async (_id: string, text: string) => { calls.push(`send:${text}`); return { turnId: 'api-1' }; },
    ...(engineId === 'codex' ? { compact: async () => { calls.push('compact'); return { turnId: 'api-2' }; } } : {}),
    models: async (query: { query?: string }) => {
      const all = [{ id: 'gpt-6', label: 'GPT 6' }, { id: 'gpt-6-mini' }].filter(item => !query.query || item.id.includes(query.query));
      return { models: all, total: all.length };
    },
    setChatSettings: async (_id: string, patch: { model?: string; codexPermissions?: 'read-only' | 'auto' }) => {
      calls.push(patch.codexPermissions ? `permissions:${patch.codexPermissions}` : `model:${patch.model}`); return view;
    },
    approve: async () => { calls.push('APPROVE'); return view; }
  } as unknown as AgentEngine;
  const summary = (id: string, title: string, updatedAt: number, extra: Partial<SessionSummary> = {}) =>
    ({ id, title, conversationId: `cosapi-${id}`, updatedAt, contextTokens: 12_345, estimatedTokens: 0, ...extra }) as unknown as SessionSummary;
  const sessions: Record<string, SessionSummary> = {
    'sess-main-1': summary('sess-main-1', 'Main', 10),
    'aaaa1111-old': summary('aaaa1111-old', 'Older chat', 5),
    'bbbb2222-new': summary('bbbb2222-new', 'Newer chat', 8),
    'cccc3333-gone': summary('cccc3333-gone', 'Archived chat', 9, { archivedAt: 1 }),
    'dddd4444-other': summary('dddd4444-other', 'Other project', 9, { projectId: 'p2' })
  };
  const records = { 'sess-main-1': { engine: engineId }, 'aaaa1111-old': { engine: engineId }, 'bbbb2222-new': { engine: engineId },
    'cccc3333-gone': { engine: engineId }, 'dddd4444-other': { engine: engineId }, 'eeee5555-x': { engine: engineId === 'codex' ? 'claude' : 'codex' } };
  let stored: Record<string, CliAutomation> = {};
  const driver = createAutomationDriver({
    now: () => 1_000_000, load: async () => stored, save: async next => { stored = next; }, engineForChat: async () => engine,
    turnResult: async () => null, contextTokens: async () => 0, advisoryTokens: () => 120_000, mixedBusy: () => false, changed: () => undefined, defer: () => undefined
  });
  const deps: SlashDeps = {
    engineForChat: async () => engine,
    createChat: async (id, options) => { calls.push(`create:${id}:${options.model}:${options.projectId}`); return { sessionId: 'sess-fresh-1' } as ApiChatView; },
    getSession: async id => sessions[id] ?? null,
    chatRecords: async () => records as never,
    advisoryTokens: () => 120_000,
    mixedBusy: () => !!over.mixedBusy,
    mixedLogical: async () => !!over.mixedLogical,
    sink, now: () => 1_000_000, automation: () => driver
  };
  return { deps, written, calls, driver };
}

describe('slash command executor', () => {
  it('/permissions is Codex-only and cannot enable Full Access without the native chat selector', async () => {
    const codex = fixture('codex');
    await runSlashCommand('sess-main-1', '/permissions auto', codex.deps);
    expect(codex.calls).toEqual(['permissions:auto']);
    expect(codex.written.find(item => item.kind === 'assistant_message')?.text).toContain('Codex permissions: Auto');
    await expect(runSlashCommand('sess-main-1', '/permissions full-access', codex.deps)).rejects.toThrow(/native ceo confirmation/i);
    await expect(runSlashCommand('sess-main-1', '/permissions auto', fixture('claude').deps)).rejects.toThrow(/does not expose/);
  });
  it('/compact uses each engine\'s own mechanism and records no local entry', async () => {
    const codex = fixture('codex');
    expect(await runSlashCommand('sess-main-1', '/compact', codex.deps)).toMatchObject({ command: 'compact', turnId: 'api-2' });
    expect(codex.calls).toEqual(['compact']);
    const claude = fixture('claude');
    await runSlashCommand('sess-main-1', '/compact focus on tests', claude.deps);
    expect(claude.calls).toEqual(['send:/compact focus on tests']);
    const opencode = fixture('opencode');
    await runSlashCommand('sess-main-1', '/compact', opencode.deps);
    expect(opencode.calls).toEqual(['send:/compact']);
    for (const f of [codex, claude, opencode]) expect(f.written).toEqual([]);
    await expect(runSlashCommand('sess-main-1', '/compact now', fixture('opencode').deps)).rejects.toThrow('without instructions');
    await expect(runSlashCommand('sess-main-1', '/compact', fixture('cliproxy').deps)).rejects.toThrow('nothing to compact');
  });

  it('never approves anything and is blocked while a turn runs or waits for approval', async () => {
    const busy = fixture('codex', { running: true });
    await expect(runSlashCommand('sess-main-1', '/status', busy.deps)).rejects.toThrow(SLASH_RUNNING_REASON);
    await expect(runSlashCommand('sess-main-1', '/compact', busy.deps)).rejects.toThrow(SLASH_RUNNING_REASON);
    const waiting = fixture('claude', { pending: true });
    await expect(runSlashCommand('sess-main-1', '/model gpt-6', waiting.deps)).rejects.toThrow(SLASH_RUNNING_REASON);
    const ok = fixture('codex');
    for (const text of ['/status', '/help', '/model', '/resume', '/clear', '/compact']) await runSlashCommand('sess-main-1', text, ok.deps);
    expect([...busy.calls, ...waiting.calls, ...ok.calls]).not.toContain('APPROVE');
    expect(busy.calls).toEqual([]);
  });

  it('Mixed mode: a switch in progress blocks changes; a logical chat refuses /clear and /resume', async () => {
    const switching = fixture('codex', { mixedBusy: true });
    await expect(runSlashCommand('sess-main-1', '/compact', switching.deps)).rejects.toThrow('Mixed mode switch is in progress');
    await expect(runSlashCommand('sess-main-1', '/model gpt-6', switching.deps)).rejects.toThrow('Mixed mode switch');
    await runSlashCommand('sess-main-1', '/status', switching.deps);
    const logical = fixture('codex', { mixedLogical: true });
    await expect(runSlashCommand('sess-main-1', '/clear', logical.deps)).rejects.toThrow('one logical session');
    await expect(runSlashCommand('sess-main-1', '/resume', logical.deps)).rejects.toThrow('one logical session');
    await runSlashCommand('sess-main-1', '/compact', logical.deps);
    const status = fixture('codex', { mixedLogical: true });
    await runSlashCommand('sess-main-1', '/status', status.deps);
    expect(status.written.find(item => item.kind === 'assistant_message')?.text).toContain('Mixed mode');
  });

  it('/status writes ONE turn: the command, one answer, its end', async () => {
    const f = fixture('codex');
    const result = await runSlashCommand('sess-main-1', '/status', f.deps);
    expect(result.turnId).toMatch(/^slash-/);
    expect(f.written.map(item => item.kind)).toEqual(['user_message', 'turn_start', 'assistant_message', 'turn_end']);
    expect(f.written[0]!.text).toBe('/status');
    const answer = f.written[2]!.text!;
    expect(answer).toContain('Engine: Codex');
    expect(answer).toContain('Model: gpt-6');
    expect(answer).toContain('12,345 tokens');
    expect(answer).toContain('120,000');
    expect(f.written[3]).toMatchObject({ outcome: 'completed' });
  });

  it('/model lists, switches through the chat settings, and refuses an unknown id', async () => {
    const f = fixture('codex');
    await runSlashCommand('sess-main-1', '/model', f.deps);
    expect(f.written.find(item => item.kind === 'assistant_message')?.text).toContain('- gpt-6-mini');
    await runSlashCommand('sess-main-1', '/model gpt-6-mini', f.deps);
    expect(f.calls).toEqual(['model:gpt-6-mini']);
    await expect(runSlashCommand('sess-main-1', '/model nope', f.deps)).rejects.toThrow('Unknown model');
    expect(f.calls).toEqual(['model:gpt-6-mini']);
  });

  it('/clear starts a new chat of the same engine, model and project and answers its id', async () => {
    const f = fixture('claude');
    const result = await runSlashCommand('sess-main-1', '/clear', f.deps);
    expect(result.openSessionId).toBe('sess-fresh-1');
    expect(f.calls).toEqual(['create:claude:gpt-6:null']);
    expect(f.written.filter(item => item.kind === 'turn_start')).toHaveLength(1);
  });

  it('/resume lists same-engine, same-project, non-archived chats and opens one by number or id prefix', async () => {
    const f = fixture('codex');
    await runSlashCommand('sess-main-1', '/resume', f.deps);
    const listing = f.written.find(item => item.kind === 'assistant_message')!.text!;
    expect(listing).toContain('1. Newer chat (bbbb2222)');
    expect(listing).toContain('2. Older chat (aaaa1111)');
    expect(listing).not.toContain('Archived chat');
    expect(listing).not.toContain('Other project');
    expect(listing).not.toContain('Main');
    expect((await runSlashCommand('sess-main-1', '/resume 2', f.deps)).openSessionId).toBe('aaaa1111-old');
    expect((await runSlashCommand('sess-main-1', '/resume bbbb', f.deps)).openSessionId).toBe('bbbb2222-new');
    await expect(runSlashCommand('sess-main-1', '/resume 9', f.deps)).rejects.toThrow('No such earlier chat');
  });

  it('/help marks what the engine does not expose and unknown commands are refused', async () => {
    const f = fixture('cliproxy');
    await runSlashCommand('sess-main-1', '/help', f.deps);
    const text = f.written.find(item => item.kind === 'assistant_message')!.text!;
    expect(text).toContain('/compact - Compact the context of this chat (not available on this engine)');
    expect(text).toContain('/status - ');
    await expect(runSlashCommand('sess-main-1', '/nope', f.deps)).rejects.toThrow('Unknown command');
  });
});

// ------------------------------------------------------------------ menu in the composer

describe('slash menu in the composer', () => {
  let dom: JSDOM;
  const old = { document: globalThis.document, window: globalThis.window };
  beforeEach(() => {
    vi.resetModules();
    dom = new JSDOM('<form id="composer"><textarea id="chatInput"></textarea></form>', { url: 'http://localhost' });
    Object.assign(globalThis, { document: dom.window.document, window: dom.window, Event: dom.window.Event, KeyboardEvent: dom.window.KeyboardEvent });
  });
  afterEach(() => { Object.assign(globalThis, old); dom.window.close(); });

  async function mount(engine: AgentEngineId | null, running = false) {
    const { createSlashMenu } = await import('../src/renderer/slash-menu.js');
    const input = document.getElementById('chatInput') as HTMLTextAreaElement;
    const menu = createSlashMenu({ composer: document.getElementById('composer')!, input, engine: () => engine, running: () => running });
    const type = (value: string) => { input.value = value; input.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
    const key = (name: string) => { const event = new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }); input.dispatchEvent(event); return event; };
    const options = () => [...document.querySelectorAll<HTMLElement>('#apiSlashMenu .slash-menu-option')];
    return { menu, input, type, key, options };
  }

  it('shows the commands of the chat\'s engine, filtered, and closes elsewhere', async () => {
    const { menu, type, options } = await mount('codex');
    type('/');
    expect(options().map(item => item.dataset.command)).toEqual(['compact', 'resume', 'clear', 'model', 'permissions', 'status', 'help', 'goal', 'loop', 'schedule']);
    type('/c');
    expect(options().map(item => item.dataset.command)).toEqual(['compact', 'clear']);
    type('/c x');
    expect(menu.open()).toBe(false);
    type('hello');
    expect(menu.open()).toBe(false);
  });

  it('stays closed outside an engine chat', async () => {
    const { type, menu } = await mount(null);
    type('/');
    expect(menu.open()).toBe(false);
  });

  it('keyboard: arrows move, Tab completes, Enter on a finished name falls through, Escape closes', async () => {
    const { input, type, key, options, menu } = await mount('claude');
    type('/');
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true');
    key('ArrowDown');
    expect(options()[1]!.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe('apiSlashOption-resume');
    expect(key('Tab').defaultPrevented).toBe(true);
    expect(input.value).toBe('/resume ');
    type('/st');
    expect(key('Enter').defaultPrevented).toBe(true);
    expect(input.value).toBe('/status');
    expect(key('Enter').defaultPrevented).toBe(false);
    type('/c');
    key('Escape');
    expect(menu.open()).toBe(false);
  });

  it('mouse: clicking completes; a disabled command explains instead of completing', async () => {
    const { input, type, options } = await mount('cliproxy');
    type('/comp');
    const compact = options()[0]!;
    expect(compact.getAttribute('aria-disabled')).toBe('true');
    expect(compact.textContent).toContain('nothing to compact');
    compact.click();
    expect(input.value).toBe('/comp');
    type('/mod');
    options()[0]!.click();
    expect(input.value).toBe('/model ');
  });

  it('every command is disabled with the running reason while a turn runs', async () => {
    const { type, options } = await mount('codex', true);
    type('/');
    expect(options().slice(0, 7).every(item => item.getAttribute('aria-disabled') === 'true')).toBe(true);
    expect(options()[0]!.title).toBe(SLASH_RUNNING_REASON);
    expect(options().slice(7).every(item => item.getAttribute('aria-disabled') === 'false')).toBe(true);
  });
});

// ------------------------------------------------------------------ catalogs

describe('13-language catalogs', () => {
  const locales = ['es', 'zh-CN', 'zh-TW', 'ja', 'ko', 'ru', 'tr', 'vi', 'fr', 'pt-PT', 'pt-BR', 'de'];
  const keys = [
    'Slash commands', ...SLASH_COMMANDS.map(command => command.help),
    'Wait for the answer to finish before running a command.', 'A Mixed mode switch is in progress for this chat.',
    'This Mixed mode chat is one logical session; use the Mixed mode switch instead.',
    'CLIProxy chats send the stored history on every request; there is nothing to compact.', '{0} does not expose {1} to Chat Marks.',
    'Unknown command. Type /help to list the commands of this chat.', 'The command argument is too long.', 'Codex compaction is not available in this build.',
    'This engine compacts without instructions: use /compact alone.', 'No such earlier chat. Type /resume to list them.', 'Unknown model. Type /model to list them.'
  ];
  it.each(locales)('%s translates every new string and keeps its placeholders', locale => {
    const catalog = JSON.parse(readFileSync(`src/renderer/locales/${locale}.json`, 'utf8')) as Record<string, string>;
    for (const key of keys) {
      expect(catalog[key], `${locale}: ${key}`).toBeTruthy();
      expect(catalog[key]).not.toBe(key);
      expect([...key.matchAll(/\{\d\}/g)].map(match => match[0]).sort()).toEqual([...catalog[key]!.matchAll(/\{\d\}/g)].map(match => match[0]).sort());
    }
  });
});
