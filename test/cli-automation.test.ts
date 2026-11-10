import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  afterTurn, goalMarker, goalTurnText, GOAL_BLOCKED_MARKER, GOAL_DONE_MARKER, MIN_COOLDOWN_MS, parseAutomationArgs, planSend, type CliAutomation
} from '../src/shared/cli-automation.js';
import { createAutomationDriver, type AutomationDeps } from '../src/main/api-chat/automation.js';
import { runSlashCommand, type SlashDeps } from '../src/main/api-chat/slash-commands.js';
import type { AgentEngine } from '../src/main/agent-engine/types.js';
import type { ApiChatView } from '../src/shared/api-chat.js';
import type { ProjectorSink } from '../src/main/agent-engine/projector.js';
import type { SessionSummary } from '../src/shared/session.js';

const NOW = new Date(2026, 10, 4, 10, 0, 0).getTime();

const base = (over: Partial<CliAutomation> = {}): CliAutomation => ({
  id: 'a1', sessionId: 's1', kind: 'loop', prompt: 'check the build', status: 'active', reason: null, createdAt: NOW, startedAt: NOW, updatedAt: NOW,
  maxTurns: 3, maxMinutes: 240, turns: 0, intervalMs: 0, nextRunAt: NOW, inFlight: null, failures: 0, queue: [], ...over
});

describe('automation arguments', () => {
  it('parses control words and refuses an empty command', () => {
    for (const word of ['pause', 'resume', 'stop', 'status'] as const) expect(parseAutomationArgs('goal', word.toUpperCase(), NOW)).toEqual({ action: word });
    expect(parseAutomationArgs('loop', '', NOW)).toMatchObject({ action: 'error' });
  });
  it('/goal takes a trailing turn limit', () => {
    expect(parseAutomationArgs('goal', 'make the tests pass x20', NOW)).toMatchObject({ action: 'start', prompt: 'make the tests pass', maxTurns: 20, intervalMs: 0 });
    expect(parseAutomationArgs('goal', 'ship it', NOW)).toMatchObject({ maxTurns: 10 });
    expect(parseAutomationArgs('goal', 'ship it x500', NOW)).toMatchObject({ action: 'error' });
  });
  it('/loop takes an interval and a turn limit', () => {
    expect(parseAutomationArgs('loop', 'every 5m x4 poll the deploy', NOW)).toMatchObject({ action: 'start', prompt: 'poll the deploy', intervalMs: 300_000, maxTurns: 4 });
    expect(parseAutomationArgs('loop', 'poll', NOW)).toMatchObject({ intervalMs: 0, maxTurns: 10 });
    expect(parseAutomationArgs('loop', 'every 2s poll', NOW)).toMatchObject({ action: 'error' });
    expect(parseAutomationArgs('loop', 'every banana poll', NOW)).toMatchObject({ action: 'error' });
  });
  it('/schedule takes in, at and every', () => {
    expect(parseAutomationArgs('schedule', 'in 30m send report', NOW)).toMatchObject({ prompt: 'send report', maxTurns: 1, firstRunAt: NOW + 1_800_000, intervalMs: 0 });
    expect(parseAutomationArgs('schedule', 'every 1h x5 sync', NOW)).toMatchObject({ maxTurns: 5, intervalMs: 3_600_000, firstRunAt: NOW + 3_600_000 });
    const later = parseAutomationArgs('schedule', 'at 14:30 deploy', NOW);
    expect(later).toMatchObject({ maxTurns: 1 });
    expect(later.action === 'start' && new Date(later.firstRunAt!).getHours()).toBe(14);
    const tomorrow = parseAutomationArgs('schedule', 'at 09:00 deploy', NOW);
    expect(tomorrow.action === 'start' && tomorrow.firstRunAt! > NOW + 20 * 3_600_000).toBe(true);
    expect(parseAutomationArgs('schedule', 'send report', NOW)).toMatchObject({ action: 'error' });
    expect(parseAutomationArgs('schedule', 'every 10s x2 sync', NOW)).toMatchObject({ action: 'error' });
    expect(parseAutomationArgs('schedule', 'at 25:99 deploy', NOW)).toMatchObject({ action: 'error' });
  });
});

describe('automation decisions', () => {
  it('the goal ends only on a marker alone on the last line', () => {
    expect(goalMarker(`Done.\n${GOAL_DONE_MARKER}\n`)).toBe('done');
    expect(goalMarker(`I need a key.\n${GOAL_BLOCKED_MARKER}`)).toBe('blocked');
    expect(goalMarker(`If finished, write ${GOAL_DONE_MARKER} on its own line.`)).toBeNull();
    expect(goalMarker(`${GOAL_DONE_MARKER}\nbut more work remains`)).toBeNull();
    expect(goalTurnText('fix it', true)).toContain('Goal: fix it');
    expect(goalTurnText('fix it', false)).toContain('Continue working toward the goal');
  });
  const ctx = { now: NOW + 1000, contextTokens: 1000, advisoryTokens: 120_000 };
  const flying = (over: Partial<CliAutomation> = {}) => base({ inFlight: { turnId: 't1', sentAt: NOW, source: 'automation' }, ...over });
  it('counts the turn, waits the cooldown, and ends at the turn limit', () => {
    expect(afterTurn(flying(), { outcome: 'completed', answer: 'ok' }, ctx)).toMatchObject({ status: 'active', turns: 1, inFlight: null, nextRunAt: ctx.now + MIN_COOLDOWN_MS });
    expect(afterTurn(flying({ intervalMs: 60_000 }), { outcome: 'completed', answer: 'ok' }, ctx)).toMatchObject({ nextRunAt: ctx.now + 60_000 });
    expect(afterTurn(flying({ turns: 2 }), { outcome: 'completed', answer: 'ok' }, ctx)).toMatchObject({ status: 'done', reason: 'The turn limit was reached.' });
  });
  it('a stopped or failed turn pauses; a goal marker ends or pauses; a large context pauses', () => {
    expect(afterTurn(flying(), { outcome: 'stopped', answer: '' }, ctx)).toMatchObject({ status: 'paused', failures: 1, reason: 'Paused: the last turn was stopped.' });
    expect(afterTurn(flying(), { outcome: 'failed', answer: '' }, ctx)).toMatchObject({ status: 'paused', reason: 'Paused: the last turn did not complete.' });
    const goal = flying({ kind: 'goal' });
    expect(afterTurn(goal, { outcome: 'completed', answer: `x\n${GOAL_DONE_MARKER}` }, ctx)).toMatchObject({ status: 'done', reason: 'The goal was reached.' });
    expect(afterTurn(goal, { outcome: 'completed', answer: `x\n${GOAL_BLOCKED_MARKER}` }, ctx)).toMatchObject({ status: 'paused' });
    // A loop never reads markers.
    expect(afterTurn(flying(), { outcome: 'completed', answer: `x\n${GOAL_DONE_MARKER}` }, ctx)).toMatchObject({ status: 'active' });
    expect(afterTurn(flying(), { outcome: 'completed', answer: 'ok' }, { ...ctx, contextTokens: 130_000 })).toMatchObject({ status: 'paused', reason: expect.stringContaining('/compact') });
    expect(afterTurn(flying({ startedAt: NOW - 241 * 60_000 }), { outcome: 'completed', answer: 'ok' }, ctx)).toMatchObject({ status: 'done', reason: 'The time limit was reached.' });
  });
  it('sends only when idle and due; queued messages go first as ONE message and are not counted', () => {
    const idle = { running: false, pending: false, mixed: false };
    expect(planSend(base(), idle, NOW)).toMatchObject({ kind: 'send', text: 'check the build', source: 'automation' });
    expect(planSend(base({ nextRunAt: NOW + 5000 }), idle, NOW)).toEqual({ kind: 'wait' });
    for (const busy of [{ ...idle, running: true }, { ...idle, pending: true }, { ...idle, mixed: true }]) expect(planSend(base(), busy, NOW)).toEqual({ kind: 'wait' });
    expect(planSend(base({ status: 'paused' }), idle, NOW)).toEqual({ kind: 'wait' });
    expect(planSend(base({ inFlight: { turnId: 't', sentAt: NOW, source: 'automation' } }), idle, NOW)).toEqual({ kind: 'wait' });
    const queued = base({ nextRunAt: NOW + 60_000, queue: [{ id: 'q2', text: 'second', queueOrder: 2, dueAt: NOW }, { id: 'q1', text: 'first', queueOrder: 1, dueAt: NOW }] });
    expect(planSend(queued, idle, NOW)).toEqual({ kind: 'send', text: 'first\n\nsecond', source: 'queue', queueIds: ['q1', 'q2'] });
    const fromQueue = base({ inFlight: { turnId: 't', sentAt: NOW, source: 'queue' } });
    expect(afterTurn(fromQueue, { outcome: 'completed', answer: 'ok' }, ctx)).toMatchObject({ turns: 0 });
    expect(planSend(base({ turns: 3 }), idle, NOW)).toMatchObject({ kind: 'end' });
    expect(planSend(base({ kind: 'goal', turns: 1 }), idle, NOW)).toMatchObject({ kind: 'send', text: expect.stringContaining('Continue working') });
  });
});

// ------------------------------------------------------------------ the driver with a fake engine and clock

function harness(over: Partial<AutomationDeps> = {}) {
  let clock = NOW;
  let stored: Record<string, CliAutomation> = {};
  const sent: string[] = [];
  const results = new Map<string, { outcome: string; answer: string }>();
  const state = { running: false, pending: false, failSend: false, turn: 0 };
  const engine = {
    id: 'codex', label: 'Codex',
    view: async () => ({ running: state.running, pending: state.pending ? { approvalId: 'x' } : null }) as unknown as ApiChatView,
    send: async (_id: string, text: string) => { if (state.failSend) throw new Error('refused'); sent.push(text); return { turnId: `t${++state.turn}` }; },
    approve: async () => { throw new Error('the driver must never answer an approval'); }
  } as unknown as AgentEngine;
  const options: Partial<AutomationDeps> = {
    now: () => clock, load: async () => structuredClone(stored), save: async next => { stored = structuredClone(next); }, engineForChat: async () => engine,
    turnResult: async (_id, turnId) => results.get(turnId) ?? null, contextTokens: async () => 1000, advisoryTokens: () => 120_000,
    mixedBusy: () => false, changed: () => undefined, defer: () => undefined, ...over
  };
  const driver = createAutomationDriver(options);
  return { driver, sent, results, state, advance: (ms: number) => { clock += ms; }, stored: () => stored, options, engine };
}

describe('automation driver', () => {
  it('a loop runs its turns one after another with the cooldown, then ends at the limit', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'loop', prompt: 'poll', maxTurns: 2, intervalMs: 0, firstRunAt: null });
    await h.driver.tick();
    expect(h.sent).toEqual(['poll']);
    await h.driver.tick();
    expect(h.sent).toHaveLength(1);
    h.results.set('t1', { outcome: 'completed', answer: 'a' });
    await h.driver.tick();
    expect(await h.driver.view('s1')).toMatchObject({ turns: 1, status: 'active', queued: 0 });
    await h.driver.tick();
    expect(h.sent).toHaveLength(1);
    h.advance(MIN_COOLDOWN_MS + 1);
    await h.driver.tick();
    expect(h.sent).toEqual(['poll', 'poll']);
    h.results.set('t2', { outcome: 'completed', answer: 'b' });
    await h.driver.tick();
    expect(await h.driver.view('s1')).toMatchObject({ turns: 2, status: 'done', reason: 'The turn limit was reached.' });
    h.advance(60_000);
    await h.driver.tick();
    expect(h.sent).toHaveLength(2);
  });

  it('waits while the chat runs or has an approval pending, and never answers an approval', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'loop', prompt: 'poll', maxTurns: 3, intervalMs: 0, firstRunAt: null });
    h.state.pending = true;
    await h.driver.tick();
    h.state.pending = false; h.state.running = true;
    await h.driver.tick();
    expect(h.sent).toEqual([]);
    h.state.running = false;
    await h.driver.tick();
    expect(h.sent).toEqual(['poll']);
  });

  it('a stopped turn pauses it; resume continues with a fresh time budget', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'loop', prompt: 'poll', maxTurns: 5, intervalMs: 0, firstRunAt: null });
    await h.driver.tick();
    h.results.set('t1', { outcome: 'stopped', answer: '' });
    await h.driver.tick();
    expect(await h.driver.view('s1')).toMatchObject({ status: 'paused', reason: 'Paused: the last turn was stopped.' });
    h.advance(60_000);
    await h.driver.tick();
    expect(h.sent).toHaveLength(1);
    await h.driver.control('s1', 'resume');
    await h.driver.tick();
    expect(h.sent).toHaveLength(2);
  });

  it('stop ends it for good; a second automation is refused while one is live', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'goal', prompt: 'fix', maxTurns: 5, intervalMs: 0, firstRunAt: null });
    await expect(h.driver.start('s1', { kind: 'loop', prompt: 'x', maxTurns: 5, intervalMs: 0, firstRunAt: null })).rejects.toThrow('Stop the current');
    await h.driver.control('s1', 'stop');
    await h.driver.tick();
    expect(h.sent).toEqual([]);
    expect(await h.driver.view('s1')).toMatchObject({ status: 'stopped' });
    await expect(h.driver.control('s1', 'pause')).rejects.toThrow('no Goal, Loop or Schedule');
    await h.driver.start('s1', { kind: 'loop', prompt: 'again', maxTurns: 5, intervalMs: 0, firstRunAt: null });
  });

  it('lists active and paused chats with schedule state but never the private prompt', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'schedule', prompt: 'private CEO instructions', maxTurns: 1, intervalMs: 0, firstRunAt: NOW + 60_000 });
    await h.driver.start('s2', { kind: 'goal', prompt: 'another private instruction', maxTurns: 3, intervalMs: 0, firstRunAt: null });
    await h.driver.control('s1', 'pause');
    const rows = await h.driver.list();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: 's1', kind: 'schedule', status: 'paused', nextRunAt: null, running: false }),
      expect.objectContaining({ sessionId: 's2', kind: 'goal', status: 'active', nextRunAt: NOW, running: false })
    ]));
    expect(JSON.stringify(rows)).not.toContain('private');
  });

  it('a goal sends the objective, continues, and ends on the marker', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'goal', prompt: 'make tests pass', maxTurns: 5, intervalMs: 0, firstRunAt: null });
    await h.driver.tick();
    expect(h.sent[0]).toContain('Goal: make tests pass');
    h.results.set('t1', { outcome: 'completed', answer: 'working' });
    await h.driver.tick();
    h.advance(MIN_COOLDOWN_MS + 1);
    await h.driver.tick();
    expect(h.sent[1]).toContain('Continue working toward the goal: make tests pass');
    h.results.set('t2', { outcome: 'completed', answer: `all green\n${GOAL_DONE_MARKER}` });
    await h.driver.tick();
    expect(await h.driver.view('s1')).toMatchObject({ status: 'done', reason: 'The goal was reached.', turns: 2 });
  });

  it('a schedule waits for its time, then sends once', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'schedule', prompt: 'report', maxTurns: 1, intervalMs: 0, firstRunAt: NOW + 600_000 });
    await h.driver.tick();
    expect(h.sent).toEqual([]);
    h.advance(600_001);
    await h.driver.tick();
    expect(h.sent).toEqual(['report']);
    h.results.set('t1', { outcome: 'completed', answer: 'ok' });
    await h.driver.tick();
    expect(await h.driver.view('s1')).toMatchObject({ status: 'done' });
  });

  it('messages typed while a turn runs wait in the durable queue and go out as one, before the next turn', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'loop', prompt: 'poll', maxTurns: 5, intervalMs: 600_000, firstRunAt: null });
    await h.driver.tick();
    h.state.running = true;
    expect(await h.driver.shouldQueue('s1')).toBe(true);
    await h.driver.queueUserMessage('s1', 'first thing', 'id1');
    await h.driver.queueUserMessage('s1', 'second thing', 'id2');
    await h.driver.queueUserMessage('s1', 'second thing', 'id2');
    expect(await h.driver.view('s1')).toMatchObject({ queued: 2 });
    h.state.running = false;
    h.results.set('t1', { outcome: 'completed', answer: 'ok' });
    await h.driver.tick();
    await h.driver.tick();
    expect(h.sent).toEqual(['poll', 'first thing\n\nsecond thing']);
    expect(await h.driver.view('s1')).toMatchObject({ queued: 0, turns: 1 });
    h.results.set('t2', { outcome: 'completed', answer: 'ok' });
    await h.driver.tick();
    expect(await h.driver.view('s1')).toMatchObject({ turns: 1, status: 'active' });
    // Not queued when nothing runs or when paused: the message just sends.
    expect(await h.driver.shouldQueue('s1')).toBe(false);
    await h.driver.control('s1', 'pause');
    h.state.running = true;
    expect(await h.driver.shouldQueue('s1')).toBe(false);
  });

  it('survives a restart: a new driver on the same store continues the same automation', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'loop', prompt: 'poll', maxTurns: 3, intervalMs: 0, firstRunAt: null });
    await h.driver.tick();
    const again = createAutomationDriver(h.options);
    h.results.set('t1', { outcome: 'completed', answer: 'ok' });
    await again.tick();
    expect(await again.view('s1')).toMatchObject({ turns: 1, status: 'active' });
  });

  it('pauses after repeated engine refusals instead of retrying forever, and a turn lost in a restart pauses', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'loop', prompt: 'poll', maxTurns: 3, intervalMs: 0, firstRunAt: null });
    h.state.failSend = true;
    await h.driver.tick();
    expect(await h.driver.view('s1')).toMatchObject({ status: 'active' });
    h.advance(31_000);
    await h.driver.tick();
    expect(await h.driver.view('s1')).toMatchObject({ status: 'paused', reason: 'Paused: the engine did not accept the next turn.' });
    h.state.failSend = false;
    await h.driver.control('s1', 'resume');
    await h.driver.tick();
    expect(h.sent).toEqual(['poll']);
    h.advance(3 * 60_000);
    await h.driver.tick();
    expect(await h.driver.view('s1')).toMatchObject({ status: 'paused' });
  });

  it('forgets a deleted chat', async () => {
    const h = harness();
    await h.driver.start('s1', { kind: 'loop', prompt: 'poll', maxTurns: 3, intervalMs: 0, firstRunAt: null });
    await h.driver.forget('s1');
    expect(await h.driver.view('s1')).toBeNull();
  });
});

// ------------------------------------------------------------------ the slash commands

describe('/goal, /loop and /schedule', () => {
  function slash(over: { running?: boolean; mixedLogical?: boolean } = {}) {
    const h = harness();
    const written: string[] = [];
    const sink = (): ProjectorSink => ({
      upsertMessage: async event => { written.push(`${event.kind}:${event.message.text}`); },
      append: async event => { written.push(event.kind); }, storedText: async text => ({ text, truncated: false, chars: text.length }),
      openTurn: async () => undefined, closeTurn: async () => undefined, changed: () => undefined, now: () => 1
    });
    const view = { sessionId: 's1', conversationId: 'cosapi-1', engine: 'codex', model: 'm', effort: null, running: !!over.running, approval: 'ask', pending: null } as unknown as ApiChatView;
    const engine = { ...(h.engine as object), view: async () => view } as unknown as AgentEngine;
    const driver = createAutomationDriver({ ...h.options, engineForChat: async () => engine });
    const deps: SlashDeps = {
      engineForChat: async () => engine, createChat: async () => view, getSession: async () => ({ id: 's1', title: 'T', conversationId: 'cosapi-1', updatedAt: 1, contextTokens: 0, estimatedTokens: 0 }) as unknown as SessionSummary,
      chatRecords: async () => ({}), advisoryTokens: () => 120_000, mixedBusy: () => false, mixedLogical: async () => !!over.mixedLogical, sink, now: () => NOW, automation: () => driver
    };
    return { deps, written, driver, h };
  }

  it('starts with ONE timeline entry that says the approval rules are unchanged', async () => {
    const f = slash();
    await runSlashCommand('s1', '/loop every 5m x3 poll the deploy', f.deps);
    expect(f.written).toEqual(['user_message:/loop every 5m x3 poll the deploy', 'turn_start', expect.stringContaining('assistant_message:Loop started on Codex'), 'turn_end']);
    expect(f.written[2]).toContain('exactly like a message you type');
    expect(await f.driver.view('s1')).toMatchObject({ kind: 'loop', maxTurns: 3, status: 'active' });
  });

  it('routes /loop to the native Claude CLI only for a chat with its own switch on', async () => {
    const f = slash();
    const sent: string[] = [];
    const owner = {
      ...(f.h.engine as object), id: 'claude',
      view: async () => ({ sessionId: 's1', conversationId: 'cosapi-1', engine: 'claude', model: null,
        effort: null, approval: 'ask', running: false, pending: null, claudeNativeLoop: true }),
      send: async (_id: string, message: string) => { sent.push(message); return { turnId: 'native-1' }; }
    } as unknown as AgentEngine;
    f.deps.engineForChat = async () => owner;
    const result = await runSlashCommand('s1', '/loop every 5m check the deploy', f.deps);
    expect(result).toMatchObject({ command: 'loop', turnId: 'native-1' });
    expect(sent).toEqual(['/loop every 5m check the deploy']);
    expect(await f.driver.view('s1')).toBeNull();
    expect(f.written).toEqual([]);
  });

  it('refuses a start while a turn runs, a second one, bad arguments and Mixed logical chats', async () => {
    await expect(runSlashCommand('s1', '/goal fix it', slash({ running: true }).deps)).rejects.toThrow('Wait for the answer');
    await expect(runSlashCommand('s1', '/goal fix it', slash({ mixedLogical: true }).deps)).rejects.toThrow('one logical session');
    const f = slash();
    await runSlashCommand('s1', '/goal fix it', f.deps);
    await expect(runSlashCommand('s1', '/loop poll', f.deps)).rejects.toThrow('Stop the current');
    await expect(runSlashCommand('s1', '/schedule soon send', f.deps)).rejects.toThrow('Say when');
  });

  it('pause, resume and stop work while a turn runs and leave no entry inside that turn', async () => {
    const f = slash();
    await runSlashCommand('s1', '/goal fix it', f.deps);
    const before = f.written.length;
    const running = slash({ running: true });
    await running.driver.start('s1', { kind: 'goal', prompt: 'fix it', maxTurns: 3, intervalMs: 0, firstRunAt: null });
    expect(await runSlashCommand('s1', '/goal pause', running.deps)).toMatchObject({ turnId: '' });
    await expect(runSlashCommand('s1', '/goal resume', running.deps)).rejects.toThrow('Wait for the answer');
    expect(await runSlashCommand('s1', '/goal stop', running.deps)).toMatchObject({ turnId: '' });
    expect(running.written).toEqual([]);
    expect(f.written.length).toBe(before);
    const idle = slash();
    await runSlashCommand('s1', '/loop poll', idle.deps);
    await runSlashCommand('s1', '/loop status', idle.deps);
    expect(idle.written.at(-2)).toContain('Loop: active, turn 0/10');
  });
});

const KEYS: string[] = ["Keep working on a goal until it is reached", "Repeat a prompt in this chat", "Send a prompt later or on a schedule", "Paused by you.", "Stopped by you.", "Paused: the last turn was stopped.", "Paused: the last turn did not complete.", "The goal was reached.", "Paused: the engine needs you to continue.", "The turn limit was reached.", "The time limit was reached.", "Paused: the context is large. Run /compact, then resume.", "Paused: the engine did not accept the next turn.", "Add what to do, or use pause, resume, stop or status.", "The interval must be between 10 seconds and 7 days, like 5m or 1h.", "Say when: in 30m, at 14:30 or every 1h.", "The interval must be between 1 minute and 7 days, like 30m or 1h.", "The turn limit must be between 1 and 100.", "The text is too long.", "Stop the current Goal, Loop or Schedule of this chat first.", "This chat has no Goal, Loop or Schedule running.", "It is not paused.", "The message queue of this chat is full.", "Goal", "Loop", "Schedule", "Running", "Paused", "Done", "Stopped", "Next: {0}", "{0} queued", "Pause", "Resume", "Stop"];

describe('automation catalogs', () => {
  const locales = ['es', 'zh-CN', 'zh-TW', 'ja', 'ko', 'ru', 'tr', 'vi', 'fr', 'pt-PT', 'pt-BR', 'de'];
  const keys: string[] = KEYS;
  it.each(locales)('%s translates every automation string', locale => {
    const catalog = JSON.parse(readFileSync(`src/renderer/locales/${locale}.json`, 'utf8')) as Record<string, string>;
    for (const key of keys) {
      expect(catalog[key], `${locale}: ${key}`).toBeTruthy();
      expect([...key.matchAll(/\{\d\}/g)].length).toBe([...catalog[key]!.matchAll(/\{\d\}/g)].length);
    }
  });
});
