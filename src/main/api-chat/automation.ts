/**
 * The `app` driver of Goal, Loop and Schedule for API/CLI chats (shared/cli-automation.ts has the
 * rules). One durable automation per chat (`marks-cli-automation`); a 3 s tick looks at each active
 * one: when its turn ended it applies `afterTurn`, and when nothing runs and the next turn is due it
 * sends that turn through the engine's ordinary `send`. So the engine's own approvals, sandbox and
 * the ApprovalGate are exactly those of a typed message; a pending approval, a running turn or a
 * Mixed mode switch only make the driver wait. A stopped or failed turn pauses it. The driver never
 * answers an approval and never enables an engine's own cron/loop tool.
 *
 * Messages typed while it runs are queued (`queue`, ordered, durable) and go out as ONE message at the
 * next safe boundary, before the next automation turn (SEND-QUEUE-GOAL: the queue's owner is this
 * interface, `queueUserMessage`; the API send is not edited).
 */
import { randomUUID } from 'node:crypto';
import { getConfig } from '../config.js';
import { readDurable, writeDurableNow } from '../durable.js';
import { logInfo, logWarn } from '../logger.js';
import { notifyChanged } from '../session/recorder.js';
import { getSession, readEvents } from '../session/store.js';
import {
  afterTurn, DEFAULT_MAX_MINUTES, MAX_FAILURES, MAX_QUEUE, planSend, type AutomationKind, type AutomationView, type CliAutomation, type QueuedMessage
} from '../../shared/cli-automation.js';
import { engineForChat } from '../agent-engine/registry.js';
import type { AgentEngine } from '../agent-engine/types.js';
import { mixedTransitionOpen } from '../mixed-mode/runtime.js';

export const AUTOMATION_STATE = 'marks-cli-automation';
const TICK_MS = 3_000;
const RETRY_MS = 30_000;
/** A turn that is not running and left no end record: the process that ran it is gone. */
const LOST_TURN_MS = 2 * 60_000;
const MAX_PROMPT_PREVIEW = 160;

export type { AutomationView };

export interface AutomationDeps {
  now(): number;
  load(): Promise<Record<string, CliAutomation>>;
  save(all: Record<string, CliAutomation>): Promise<void>;
  engineForChat(sessionId: string): Promise<AgentEngine>;
  /** The settled result of a turn, or null while it has no end record. */
  turnResult(sessionId: string, turnId: string): Promise<{ outcome: string; answer: string } | null>;
  contextTokens(sessionId: string): Promise<number>;
  advisoryTokens(): number;
  mixedBusy(sessionId: string): boolean;
  changed(sessionId: string): void;
  /** Runs soon, off the caller's turn: starting or resuming wakes the tick without waiting for its interval. */
  defer(work: () => void): void;
}

const realDeps: AutomationDeps = {
  now: () => Date.now(),
  load: async () => (await readDurable<Record<string, CliAutomation>>(AUTOMATION_STATE)) ?? {},
  save: all => writeDurableNow(AUTOMATION_STATE, all),
  engineForChat,
  turnResult: async (sessionId, turnId) => {
    const events = (await readEvents(sessionId, { kinds: ['turn_end', 'assistant_message'] })).filter(event => 'turnId' in event && event.turnId === turnId);
    const end = events.find(event => event.kind === 'turn_end');
    if (!end || end.kind !== 'turn_end') return null;
    const answer = events.filter(event => event.kind === 'assistant_message' && (event.final === true || event.state === 'final'))
      .map(event => event.kind === 'assistant_message' ? event.message.text : '').join('\n\n');
    return { outcome: end.outcome, answer };
  },
  contextTokens: async sessionId => { const summary = await getSession(sessionId).catch(() => null); return summary?.contextTokens || summary?.estimatedTokens || 0; },
  advisoryTokens: () => getConfig().sessions.advisoryTokens,
  mixedBusy: mixedTransitionOpen,
  changed: notifyChanged,
  defer: work => { setTimeout(work, 50).unref?.(); }
};

const live = (automation: CliAutomation | null | undefined): automation is CliAutomation =>
  !!automation && (automation.status === 'active' || automation.status === 'paused');

export function createAutomationDriver(overrides: Partial<AutomationDeps> = {}) {
  const deps: AutomationDeps = { ...realDeps, ...overrides };
  let cache: Record<string, CliAutomation> | null = null;
  let writes: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | null = null;
  let ticking: Promise<void> | null = null;
  const lastSeenRunning = new Map<string, number>();

  async function all(): Promise<Record<string, CliAutomation>> { return cache ??= await deps.load(); }

  /** Serialized read-modify-write; memory follows the durable write. */
  function change<T>(work: (current: Record<string, CliAutomation>) => T): Promise<T> {
    const next = writes.then(async () => {
      const current = { ...await all() };
      const result = work(current);
      await deps.save(current);
      cache = current;
      return result;
    });
    writes = next.catch(() => undefined);
    return next;
  }

  async function get(sessionId: string): Promise<CliAutomation | null> { return (await all())[sessionId] ?? null; }

  async function patch(sessionId: string, id: string, update: Partial<CliAutomation>): Promise<void> {
    await change(current => { const row = current[sessionId]; if (row?.id === id) current[sessionId] = { ...row, ...update }; });
    deps.changed(sessionId);
  }

  async function view(sessionId: string): Promise<AutomationView | null> {
    const row = await get(sessionId);
    if (!row) return null;
    const engine = await deps.engineForChat(sessionId).catch(() => null);
    const running = engine ? (await engine.view(sessionId).catch(() => null))?.running === true : false;
    return { sessionId, id: row.id, kind: row.kind, status: row.status, reason: row.reason, turns: row.turns, maxTurns: row.maxTurns, nextRunAt: row.nextRunAt,
      queued: row.queue.length, preview: row.prompt.slice(0, MAX_PROMPT_PREVIEW), running };
  }

  /** Durable active and paused chats, without exposing their instruction text. */
  async function list(): Promise<import('../../shared/cli-automation.js').AutomationSummary[]> {
    const rows = Object.values(await all()).filter(row => live(row));
    return Promise.all(rows.map(async row => {
      const state = await view(row.sessionId);
      return state ? { sessionId: state.sessionId, kind: state.kind, status: state.status, nextRunAt: state.nextRunAt,
        turns: state.turns, maxTurns: state.maxTurns, running: state.running } : null;
    })).then(rows => rows.filter((row): row is import('../../shared/cli-automation.js').AutomationSummary => row !== null));
  }

  async function start(sessionId: string, input: { kind: AutomationKind; prompt: string; maxTurns: number; intervalMs: number; firstRunAt: number | null }): Promise<CliAutomation> {
    const now = deps.now();
    return change(current => {
      if (live(current[sessionId])) throw new Error('Stop the current Goal, Loop or Schedule of this chat first.');
      const row: CliAutomation = {
        id: randomUUID(), sessionId, kind: input.kind, prompt: input.prompt, status: 'active', reason: null, createdAt: now, startedAt: now, updatedAt: now,
        maxTurns: input.maxTurns, maxMinutes: DEFAULT_MAX_MINUTES, turns: 0, intervalMs: input.intervalMs, nextRunAt: input.firstRunAt ?? now,
        inFlight: null, failures: 0, queue: []
      };
      current[sessionId] = row;
      return row;
    }).then(row => { logInfo(`Automation ${row.kind} started on chat ${sessionId.slice(0, 8)} (max ${row.maxTurns} turns)`); deps.changed(sessionId); kick(); return row; });
  }

  async function control(sessionId: string, action: 'pause' | 'resume' | 'stop'): Promise<CliAutomation> {
    const now = deps.now();
    const row = await change(current => {
      const existing = current[sessionId];
      if (!live(existing)) throw new Error('This chat has no Goal, Loop or Schedule running.');
      if (action === 'resume' && existing.status !== 'paused') throw new Error('It is not paused.');
      const next: CliAutomation = action === 'pause' ? { ...existing, status: 'paused', reason: 'Paused by you.', nextRunAt: null, updatedAt: now }
        : action === 'stop' ? { ...existing, status: 'stopped', reason: 'Stopped by you.', nextRunAt: null, queue: existing.queue, updatedAt: now }
          // A resumed run gets a fresh time budget and a clean failure count; turns already done stay counted.
          : { ...existing, status: 'active', reason: null, nextRunAt: now, startedAt: now, failures: 0, updatedAt: now };
      current[sessionId] = next;
      return next;
    });
    logInfo(`Automation ${action} on chat ${sessionId.slice(0, 8)}`);
    deps.changed(sessionId);
    if (action === 'resume') kick();
    return row;
  }

  /** Requests one ordinary automation turn through the existing tick and approval guards. */
  async function runNow(sessionId: string): Promise<CliAutomation> {
    const now = deps.now();
    const row = await change(current => {
      const existing = current[sessionId];
      if (!existing || existing.status !== 'active' || existing.inFlight)
        throw new Error('This automation is paused, missing or already running');
      const next = { ...existing, nextRunAt: now, updatedAt: now };
      current[sessionId] = next;
      return next;
    });
    logInfo(`Automation run requested for chat ${sessionId.slice(0, 8)}`);
    deps.changed(sessionId);
    kick();
    return row;
  }

  /** Whether a typed message should wait in the queue instead of being refused or typed as a draft. */
  async function shouldQueue(sessionId: string): Promise<boolean> {
    const row = await get(sessionId);
    if (row?.status !== 'active') return false;
    const engine = await deps.engineForChat(sessionId).catch(() => null);
    const state = engine ? await engine.view(sessionId).catch(() => null) : null;
    return !!row.inFlight || state?.running === true || state?.pending != null;
  }

  async function queueUserMessage(sessionId: string, text: string, id: string = randomUUID()): Promise<{ queued: number }> {
    const now = deps.now();
    return change(current => {
      const row = current[sessionId];
      if (row?.status !== 'active') throw new Error('This chat has no Goal, Loop or Schedule running.');
      if (row.queue.some(item => item.id === id)) return { queued: row.queue.length };
      if (row.queue.length >= MAX_QUEUE) throw new Error('The message queue of this chat is full.');
      const order = Math.max(0, ...row.queue.map(item => item.queueOrder)) + 1;
      const item: QueuedMessage = { id, text, queueOrder: order, dueAt: now };
      current[sessionId] = { ...row, queue: [...row.queue, item], updatedAt: now };
      return { queued: row.queue.length + 1 };
    }).then(result => { deps.changed(sessionId); return result; });
  }

  async function forget(sessionId: string): Promise<void> {
    if (!(await all())[sessionId]) return;
    await change(current => { delete current[sessionId]; });
  }

  async function step(row: CliAutomation): Promise<void> {
    const sessionId = row.sessionId;
    const now = deps.now();
    const engine = await deps.engineForChat(sessionId).catch(() => null);
    const state = engine ? await engine.view(sessionId).catch(() => null) : null;
    if (!engine || !state) return;
    if (state.running) lastSeenRunning.set(sessionId, now);
    if (row.inFlight) {
      const result = await deps.turnResult(sessionId, row.inFlight.turnId);
      if (!result) {
        // No end record and nothing running for a long while: the turn is gone (restart before recovery closed it).
        if (!state.running && now - Math.max(row.inFlight.sentAt, lastSeenRunning.get(sessionId) ?? 0) > LOST_TURN_MS)
          await patch(sessionId, row.id, { ...afterTurn(row, { outcome: 'interrupted', answer: '' }, { now, contextTokens: 0, advisoryTokens: 0 }) });
        return;
      }
      await patch(sessionId, row.id, afterTurn(row, result, { now, contextTokens: await deps.contextTokens(sessionId), advisoryTokens: deps.advisoryTokens() }));
      return;
    }
    const plan = planSend(row, { running: state.running, pending: state.pending != null, mixed: deps.mixedBusy(sessionId) }, now);
    if (plan.kind === 'wait') return;
    if (plan.kind === 'end') { await patch(sessionId, row.id, plan.patch); return; }
    try {
      const sent = await engine.send(sessionId, plan.text);
      await change(current => {
        const latest = current[sessionId];
        if (latest?.id !== row.id) return;
        current[sessionId] = { ...latest, inFlight: { turnId: sent.turnId, sentAt: now, source: plan.source }, nextRunAt: null, failures: 0,
          queue: latest.queue.filter(item => !plan.queueIds.includes(item.id)), updatedAt: now };
      });
      deps.changed(sessionId);
    } catch (error) {
      const failures = row.failures + 1;
      logWarn(`Automation on chat ${sessionId.slice(0, 8)}: the engine did not accept the turn: ${(error as Error).message.slice(0, 200)}`);
      await patch(sessionId, row.id, failures >= MAX_FAILURES
        ? { status: 'paused', failures, nextRunAt: null, reason: 'Paused: the engine did not accept the next turn.', updatedAt: now }
        : { failures, nextRunAt: now + RETRY_MS, updatedAt: now });
    }
  }

  /** One pass over every active automation. Exposed for tests; the interval calls it. */
  function tick(): Promise<void> {
    if (ticking) return ticking;
    ticking = (async () => {
      for (const row of Object.values(await all())) {
        if (row.status !== 'active') continue;
        await step(row).catch(error => logWarn(`Automation tick failed: ${(error as Error).message.slice(0, 200)}`));
      }
    })().finally(() => { ticking = null; });
    return ticking;
  }

  function kick(): void { deps.defer(() => { void tick(); }); }
  function startDriver(): void { if (!timer) { timer = setInterval(() => { void tick(); }, TICK_MS); timer.unref?.(); kick(); } }
  function stopDriver(): void { if (timer) clearInterval(timer); timer = null; }

  return { get, view, list, start, control, runNow, shouldQueue, queueUserMessage, forget, tick, startDriver, stopDriver };
}

export type AutomationDriver = ReturnType<typeof createAutomationDriver>;
let singleton: AutomationDriver | null = null;
export const automationDriver = (): AutomationDriver => singleton ??= createAutomationDriver();
export function resetAutomationForTests(): void { singleton?.stopDriver(); singleton = null; }
