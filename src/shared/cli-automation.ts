/**
 * Goal, Loop and Schedule of API/CLI chats (Codex, Claude Code, OpenCode, CLIProxy): the pure part.
 *
 * ChatMarks owns the automation object (durable, one per chat, visible in the header, pausable) and
 * the engine only ever receives ordinary turns through its normal `send`, so every approval stays in
 * the ApprovalGate of that turn. This is the `app` driver, the one that works on every engine. No
 * engine's own goal/loop/cron tool is enabled (audit: .private/reports/cli-goal-loop-schedule-audit.md).
 *
 * This file holds the argument parser and the two decisions the driver makes (what a finished turn
 * means, what to send next); the clock, the engines and the store live in main/api-chat/automation.ts.
 */

export const AUTOMATION_KINDS = ['goal', 'loop', 'schedule'] as const;
export type AutomationKind = typeof AUTOMATION_KINDS[number];
export type AutomationStatus = 'active' | 'paused' | 'done' | 'stopped';

export const DEFAULT_MAX_TURNS = 10;
export const MAX_TURNS_LIMIT = 100;
export const DEFAULT_MAX_MINUTES = 240;
export const MAX_MINUTES_LIMIT = 24 * 60;
/** Gap before the next turn when none was asked for: the previous answer is read, never raced. */
export const MIN_COOLDOWN_MS = 5_000;
export const MIN_LOOP_INTERVAL_MS = 10_000;
export const MIN_SCHEDULE_INTERVAL_MS = 60_000;
export const MAX_INTERVAL_MS = 7 * 24 * 3_600_000;
export const MAX_PROMPT_CHARS = 4_000;
export const MAX_QUEUE = 20;
export const MAX_FAILURES = 2;

export const GOAL_DONE_MARKER = '[[GOAL_DONE]]';
export const GOAL_BLOCKED_MARKER = '[[GOAL_BLOCKED]]';

export interface QueuedMessage {
  id: string;
  text: string;
  /** Delivery order inside the chat (the same idea as the web input model's queueOrder). */
  queueOrder: number;
  dueAt: number;
}

export interface CliAutomation {
  id: string;
  sessionId: string;
  kind: AutomationKind;
  /** The goal's objective, the loop's prompt or the scheduled message. */
  prompt: string;
  status: AutomationStatus;
  /** Why it is paused, done or stopped: an English catalog key. */
  reason: string | null;
  createdAt: number;
  startedAt: number;
  updatedAt: number;
  maxTurns: number;
  maxMinutes: number;
  /** Turns of this automation that finished (queued user messages are not counted). */
  turns: number;
  /** Gap between runs; 0 means right after the previous turn ends (plus the cooldown). */
  intervalMs: number;
  /** When the next turn is due; null while one runs or while paused. */
  nextRunAt: number | null;
  /** The turn this automation sent and is waiting on. */
  inFlight: { turnId: string; sentAt: number; source: 'automation' | 'queue' } | null;
  failures: number;
  /** User messages that arrived during the automation: one delivery, in order, before the next automation turn. */
  queue: QueuedMessage[];
}

export interface AutomationView {
  sessionId: string;
  id: string;
  kind: AutomationKind;
  status: AutomationStatus;
  reason: string | null;
  turns: number;
  maxTurns: number;
  nextRunAt: number | null;
  queued: number;
  /** A readable start of the prompt; never the whole text. */
  preview: string;
  running: boolean;
}

/** Small, safe automation projection for chat headers, session lists and status APIs. */
export interface AutomationSummary {
  sessionId: string;
  kind: AutomationKind;
  status: AutomationStatus;
  nextRunAt: number | null;
  turns: number;
  maxTurns: number;
  running: boolean;
}

// ------------------------------------------------------------------ arguments

export type AutomationCommand =
  | { action: 'start'; kind: AutomationKind; prompt: string; maxTurns: number; intervalMs: number; firstRunAt: number | null }
  | { action: 'pause' | 'resume' | 'stop' | 'status' }
  | { action: 'error'; message: string };

const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseDuration(text: string): number | null {
  const match = /^(\d{1,5})([smhd])$/i.exec(text);
  return match ? Number(match[1]) * UNITS[match[2]!.toLowerCase()]! : null;
}

/** `HH:MM` (24 h, local) as the next time of that clock reading: today when still ahead, else tomorrow. */
export function nextClockTime(text: string, now: number): number | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!match) return null;
  const at = new Date(now);
  at.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

export const AUTOMATION_USAGE: Record<AutomationKind, string> = {
  goal: '/goal <objective> [x10]',
  loop: '/loop [every 5m] [x10] <prompt>',
  schedule: '/schedule <in 30m | at 14:30 | every 1h [x5]> <prompt>'
};

/** Parses what follows `/goal`, `/loop` or `/schedule`. Error messages are English catalog keys. */
export function parseAutomationArgs(kind: AutomationKind, args: string, now: number): AutomationCommand {
  const text = args.trim();
  const word = text.toLowerCase();
  if (word === 'pause' || word === 'resume' || word === 'stop' || word === 'status') return { action: word };
  if (!text) return { action: 'error', message: 'Add what to do, or use pause, resume, stop or status.' };
  let rest = text;
  let maxTurns = DEFAULT_MAX_TURNS;
  let maxTurnsGiven = false;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    const found = pattern.exec(rest);
    if (found) rest = rest.slice(found[0].length).trimStart();
    return found;
  };
  let intervalMs = 0;
  let firstRunAt: number | null = null;
  if (kind === 'loop') {
    const every = take(/^every\s+(\S+)\s*/i);
    if (every) {
      const gap = parseDuration(every[1]!);
      if (gap === null || gap < MIN_LOOP_INTERVAL_MS || gap > MAX_INTERVAL_MS) return { action: 'error', message: 'The interval must be between 10 seconds and 7 days, like 5m or 1h.' };
      intervalMs = gap;
    }
  }
  if (kind === 'schedule') {
    const when = take(/^(in|at|every)\s+(\S+)\s*/i);
    if (!when) return { action: 'error', message: 'Say when: in 30m, at 14:30 or every 1h.' };
    const mode = when[1]!.toLowerCase();
    if (mode === 'at') {
      firstRunAt = nextClockTime(when[2]!, now);
      if (firstRunAt === null) return { action: 'error', message: 'Say when: in 30m, at 14:30 or every 1h.' };
      maxTurns = 1;
    } else {
      const gap = parseDuration(when[2]!);
      if (gap === null || gap < MIN_SCHEDULE_INTERVAL_MS || gap > MAX_INTERVAL_MS) return { action: 'error', message: 'The interval must be between 1 minute and 7 days, like 30m or 1h.' };
      if (mode === 'every') { intervalMs = gap; firstRunAt = now + gap; } else { firstRunAt = now + gap; maxTurns = 1; }
    }
  }
  const limit = take(/^x(\d{1,3})\s+/i);
  if (limit) {
    maxTurns = Number(limit[1]);
    maxTurnsGiven = true;
  }
  if (kind === 'goal') {
    // The limit may also close the objective: `/goal fix the tests x20`.
    const tail = /\s+x(\d{1,3})$/i.exec(rest);
    if (tail && !maxTurnsGiven) { maxTurns = Number(tail[1]); rest = rest.slice(0, tail.index).trimEnd(); maxTurnsGiven = true; }
  }
  if (kind === 'schedule' && intervalMs === 0) maxTurns = 1;
  if (maxTurns < 1 || maxTurns > MAX_TURNS_LIMIT) return { action: 'error', message: 'The turn limit must be between 1 and 100.' };
  if (!rest) return { action: 'error', message: 'Add what to do, or use pause, resume, stop or status.' };
  if (rest.length > MAX_PROMPT_CHARS) return { action: 'error', message: 'The text is too long.' };
  return { action: 'start', kind, prompt: rest, maxTurns, intervalMs, firstRunAt };
}

// ------------------------------------------------------------------ the two decisions

/** What a goal turn is asked: the objective, the way to say it is done, and the way to say it is stuck. */
export function goalTurnText(prompt: string, first: boolean): string {
  const rules = `When the goal is fully achieved, end your answer with a line containing only ${GOAL_DONE_MARKER}. If you cannot continue without the user, end with a line containing only ${GOAL_BLOCKED_MARKER} and say what you need. Otherwise do the next concrete step.`;
  return first ? `Goal: ${prompt}\n\n${rules}` : `Continue working toward the goal: ${prompt}\n\n${rules}`;
}

/** The marker must be alone on the last non-empty line, so quoting these instructions never ends a goal. */
export function goalMarker(answer: string): 'done' | 'blocked' | null {
  const last = answer.trimEnd().split(/\r?\n/).filter(line => line.trim()).at(-1)?.trim() ?? '';
  if (last === GOAL_DONE_MARKER) return 'done';
  if (last === GOAL_BLOCKED_MARKER) return 'blocked';
  return null;
}

export interface FinishedTurn { outcome: string; answer: string }
export interface AutomationContext {
  now: number;
  contextTokens: number;
  advisoryTokens: number;
}

/** The update a finished turn causes: counts, the end or pause reason, and when the next turn is due. */
export function afterTurn(automation: CliAutomation, turn: FinishedTurn, context: AutomationContext): Partial<CliAutomation> {
  const queued = automation.inFlight?.source === 'queue';
  const turns = queued ? automation.turns : automation.turns + 1;
  const base = { inFlight: null, turns, updatedAt: context.now };
  if (turn.outcome !== 'completed') {
    return { ...base, status: 'paused', nextRunAt: null, failures: automation.failures + 1,
      reason: turn.outcome === 'stopped' ? 'Paused: the last turn was stopped.' : 'Paused: the last turn did not complete.' };
  }
  if (!queued && automation.kind === 'goal') {
    const marker = goalMarker(turn.answer);
    if (marker === 'done') return { ...base, status: 'done', nextRunAt: null, failures: 0, reason: 'The goal was reached.' };
    if (marker === 'blocked') return { ...base, status: 'paused', nextRunAt: null, failures: 0, reason: 'Paused: the engine needs you to continue.' };
  }
  if (turns >= automation.maxTurns) return { ...base, status: 'done', nextRunAt: null, failures: 0, reason: 'The turn limit was reached.' };
  if (context.now - automation.startedAt >= automation.maxMinutes * 60_000) return { ...base, status: 'done', nextRunAt: null, failures: 0, reason: 'The time limit was reached.' };
  if (context.advisoryTokens > 0 && context.contextTokens >= context.advisoryTokens)
    return { ...base, status: 'paused', nextRunAt: null, failures: 0, reason: 'Paused: the context is large. Run /compact, then resume.' };
  return { ...base, status: 'active', failures: 0, reason: null, nextRunAt: context.now + Math.max(automation.intervalMs, MIN_COOLDOWN_MS) };
}

export type SendPlan =
  | { kind: 'wait' }
  | { kind: 'end'; patch: Partial<CliAutomation> }
  | { kind: 'send'; text: string; source: 'automation' | 'queue'; queueIds: string[] };

/** Joins queued user messages, in order, into the one message that goes out first. */
export function coalesceQueue(queue: readonly QueuedMessage[], now: number): QueuedMessage[] {
  return queue.filter(item => item.dueAt <= now).sort((a, b) => a.queueOrder - b.queueOrder);
}

/** What to do now when no turn of this automation is in flight. */
export function planSend(automation: CliAutomation, busy: { running: boolean; pending: boolean; mixed: boolean }, now: number): SendPlan {
  if (automation.status !== 'active' || automation.inFlight) return { kind: 'wait' };
  if (now - automation.startedAt >= automation.maxMinutes * 60_000)
    return { kind: 'end', patch: { status: 'done', nextRunAt: null, reason: 'The time limit was reached.', updatedAt: now } };
  if (busy.running || busy.pending || busy.mixed) return { kind: 'wait' };
  const due = coalesceQueue(automation.queue, now);
  if (due.length) return { kind: 'send', text: due.map(item => item.text).join('\n\n'), source: 'queue', queueIds: due.map(item => item.id) };
  if (automation.nextRunAt !== null && automation.nextRunAt > now) return { kind: 'wait' };
  if (automation.turns >= automation.maxTurns)
    return { kind: 'end', patch: { status: 'done', nextRunAt: null, reason: 'The turn limit was reached.', updatedAt: now } };
  const text = automation.kind === 'goal' ? goalTurnText(automation.prompt, automation.turns === 0) : automation.prompt;
  return { kind: 'send', text, source: 'automation', queueIds: [] };
}

// ------------------------------------------------------------------ header text

/** The short header label, e.g. `Loop 3/10`; the renderer translates the kind and state words. */
export function automationProgress(automation: Pick<CliAutomation, 'turns' | 'maxTurns'>): string {
  return `${Math.min(automation.turns, automation.maxTurns)}/${automation.maxTurns}`;
}
