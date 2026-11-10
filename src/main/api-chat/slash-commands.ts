/**
 * Runs a slash command of the native chat (shared/slash-commands.ts) against the chat's engine.
 *
 * Mechanisms (audit: .private/reports/cli-slash-commands-audit.md):
 * - /compact: Codex `thread/compact/start` (engine.compact), Claude Code and OpenCode their own native
 *   `/compact` through the engine's normal send (OpenCode turns it into `POST /api/session/:id/compact`).
 *   The engine records the turn; no tool runs, so no approval is asked and none can be bypassed.
 * - /clear, /resume, /model, /status, /help: Chat Marks' own, over the existing registry and ledger
 *   (createAgentChat, setChatSettings, getSession). No engine process is touched except the model
 *   switch, which is the chat's ordinary settings path.
 *
 * Every command that does not run a turn of its own leaves exactly ONE timeline entry: a short local
 * turn (`slash-<id>`) with the typed command and its result. Those turns are not model context
 * (apiChatContext skips them). One audit line is logged per command; arguments are never logged.
 */
import { randomUUID } from 'node:crypto';
import { logInfo } from '../logger.js';
import { getConfig } from '../config.js';
import { notifyChanged } from '../session/recorder.js';
import { getSession } from '../session/store.js';
import { AGENT_ENGINE_LABELS, type AgentEngineId } from '../../shared/agent-engine.js';
import {
  parseSlash, slashAvailability, slashCommand, SLASH_COMMANDS, SLASH_MIXED_BUSY_REASON, SLASH_MIXED_LOGICAL_REASON, SLASH_RUNNING_REASON,
  type SlashCommandName
} from '../../shared/slash-commands.js';
import type { ApiChatView } from '../../shared/api-chat.js';
import type { SessionSummary } from '../../shared/session.js';
import { ApprovalGate } from '../agent-engine/approval.js';
import { chatRecords, engineOf } from '../agent-engine/ledger.js';
import { TurnProjector, storeProjectorSink, type ProjectorSink } from '../agent-engine/projector.js';
import { createAgentChat, engineForChat } from '../agent-engine/registry.js';
import type { AgentEngine } from '../agent-engine/types.js';
import { mixedRuntimeView, mixedTransitionOpen } from '../mixed-mode/runtime.js';
import { automationDriver, type AutomationDriver } from './automation.js';
import { automationProgress, parseAutomationArgs, type AutomationKind } from '../../shared/cli-automation.js';

const RESUME_LIST = 8;
const MODEL_LIST = 15;
const MAX_ARGS = 500;

export interface SlashResult {
  command: SlashCommandName;
  /** The turn the engine or the local entry recorded. */
  turnId: string;
  /** /clear and /resume: the chat the window should now show. */
  openSessionId?: string;
}

/** Seams for tests; the defaults are the real owners. */
export interface SlashDeps {
  engineForChat(sessionId: string): Promise<AgentEngine>;
  createChat(engine: AgentEngineId, options: { projectId: string | null; model?: string; route?: ApiChatView['route'] }): Promise<ApiChatView>;
  getSession(sessionId: string): Promise<SessionSummary | null>;
  chatRecords: typeof chatRecords;
  advisoryTokens(): number;
  mixedBusy(sessionId: string): boolean;
  mixedLogical(sessionId: string): Promise<boolean>;
  sink(sessionId: string): ProjectorSink;
  now(): number;
  automation(): AutomationDriver;
}

const defaults: SlashDeps = {
  engineForChat,
  createChat: (engine, options) => createAgentChat(engine, options),
  getSession,
  chatRecords,
  advisoryTokens: () => getConfig().sessions.advisoryTokens,
  mixedBusy: mixedTransitionOpen,
  mixedLogical: async id => (await mixedRuntimeView(id).catch(() => null)) !== null,
  sink: storeProjectorSink,
  now: () => Date.now(),
  automation: automationDriver
};

/** One local turn: the typed command and its result as the answer. Never reaches a model or an engine. */
async function recordEntry(deps: SlashDeps, summary: SessionSummary, engine: AgentEngineId, typed: string, body: string): Promise<string> {
  const turnId = `slash-${randomUUID()}`;
  const projector = new TurnProjector({
    engine, conversationId: summary.conversationId ?? '', turnId, sink: deps.sink(summary.id),
    approvals: { gate: new ApprovalGate(() => notifyChanged(summary.id)), answer: () => undefined }
  });
  await projector.start(typed);
  await projector.apply({ type: 'text_final', text: body });
  await projector.finish('completed');
  return turnId;
}

const countText = (value: number): string => Math.round(value).toLocaleString('en-US');

function sessionLabel(summary: SessionSummary, index: number): string {
  return `${index + 1}. ${summary.title.replace(/\s+/g, ' ').slice(0, 80)} (${summary.id.slice(0, 8)})`;
}

/** Earlier chats of this engine in the same project, newest first, never the current one or an archived one. */
async function resumeCandidates(deps: SlashDeps, current: SessionSummary, engine: AgentEngineId): Promise<SessionSummary[]> {
  const records = await deps.chatRecords();
  const found: SessionSummary[] = [];
  for (const [id, record] of Object.entries(records)) {
    if (id === current.id || engineOf(record) !== engine) continue;
    const summary = await deps.getSession(id).catch(() => null);
    if (!summary || summary.archivedAt || (summary.projectId ?? null) !== (current.projectId ?? null)) continue;
    found.push(summary);
  }
  return found.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RESUME_LIST);
}

export async function runSlashCommand(sessionId: string, text: string, overrides: Partial<SlashDeps> = {}): Promise<SlashResult> {
  const deps = { ...defaults, ...overrides };
  const parsed = parseSlash(text);
  const def = parsed && slashCommand(parsed.name);
  if (!parsed || !def) throw new Error('Unknown command. Type /help to list the commands of this chat.');
  const name = def.name;
  const args = parsed.args;
  if (args.length > MAX_ARGS) throw new Error('The command argument is too long.');
  const owner = await deps.engineForChat(sessionId);
  const view = await owner.view(sessionId);
  const availability = slashAvailability(name, owner.id);
  if (!availability.ok) throw new Error(availability.reason.args.reduce((line, value, index) => line.replace(`{${index}}`, value), availability.reason.key));
  const automationKind = (['goal', 'loop', 'schedule'] as const).find(kind => kind === name) ?? null;
  // Blocked while a turn runs, wherever the turn comes from (this window, the control API, the engine's terminal).
  // Goal, Loop and Schedule check their own rules: only starting or resuming needs an idle chat.
  if (!automationKind) {
    if (view.running && def.blockedWhileRunning) throw new Error(SLASH_RUNNING_REASON);
    if (view.pending) throw new Error(SLASH_RUNNING_REASON);
    if (name !== 'help' && name !== 'status' && deps.mixedBusy(sessionId)) throw new Error(SLASH_MIXED_BUSY_REASON);
    if ((name === 'clear' || name === 'resume') && await deps.mixedLogical(sessionId)) throw new Error(SLASH_MIXED_LOGICAL_REASON);
  }
  const summary = await deps.getSession(sessionId);
  if (!summary) throw new Error('This chat no longer exists');
  logInfo(`Slash command /${name} on ${owner.id} chat ${sessionId.slice(0, 8)}`);
  const typed = args ? `/${name} ${args}` : `/${name}`;

  // Explicit native Claude /loop uses Claude's own Cron tools, not Chat Marks' automation ledger.
  // The chat switch is durable and off by default. Leave Goal/Schedule under the app driver.
  if (name === 'loop' && owner.id === 'claude' && view.claudeNativeLoop === true) {
    if (view.running || view.pending) throw new Error(SLASH_RUNNING_REASON);
    if (deps.mixedBusy(sessionId)) throw new Error(SLASH_MIXED_BUSY_REASON);
    if (await deps.mixedLogical(sessionId)) throw new Error(SLASH_MIXED_LOGICAL_REASON);
    const sent = await owner.send(sessionId, typed);
    return { command: name, turnId: sent.turnId };
  }
  if (automationKind) return runAutomationCommand(deps, summary, owner.id, view, automationKind, args, typed);

  switch (name) {
    case 'compact': {
      if (owner.id === 'claude') {
        // Claude Code's own /compact (accepts focus instructions) through the chat's normal send.
        const sent = await owner.send(sessionId, typed);
        return { command: name, turnId: sent.turnId };
      }
      if (args) throw new Error('This engine compacts without instructions: use /compact alone.');
      if (owner.id === 'codex') {
        if (!owner.compact) throw new Error('Codex compaction is not available in this build.');
        return { command: name, turnId: (await owner.compact(sessionId)).turnId };
      }
      // OpenCode: the engine turns the exact message `/compact` into its native compaction request.
      return { command: name, turnId: (await owner.send(sessionId, '/compact')).turnId };
    }
    case 'clear': {
      const fresh = await deps.createChat(owner.id, {
        projectId: summary.projectId ?? null, ...(view.model ? { model: view.model } : {}), ...(view.route ? { route: view.route } : {})
      });
      const turnId = await recordEntry(deps, summary, owner.id, typed,
        `Started a new ${AGENT_ENGINE_LABELS[owner.id]} chat in this project. This chat keeps its history.`);
      return { command: name, turnId, openSessionId: fresh.sessionId };
    }
    case 'resume': {
      const list = await resumeCandidates(deps, summary, owner.id);
      if (!args) {
        const body = list.length
          ? `Earlier ${AGENT_ENGINE_LABELS[owner.id]} chats in this project. Type /resume <number> to open one:\n\n${list.map(sessionLabel).join('\n')}`
          : `There is no earlier ${AGENT_ENGINE_LABELS[owner.id]} chat in this project.`;
        return { command: name, turnId: await recordEntry(deps, summary, owner.id, typed, body) };
      }
      const wanted = args.toLowerCase();
      const byPrefix = wanted.length >= 4 ? list.filter(item => item.id.toLowerCase().startsWith(wanted)) : [];
      const target = /^\d{1,2}$/.test(args) ? list[Number(args) - 1] : byPrefix.length === 1 ? byPrefix[0] : undefined;
      if (!target) throw new Error('No such earlier chat. Type /resume to list them.');
      // The engine's own session (Codex thread, Claude session, OpenCode session) is resumed by that chat's next send.
      const turnId = await recordEntry(deps, summary, owner.id, typed, `Opened "${target.title.slice(0, 80)}". Its ${AGENT_ENGINE_LABELS[owner.id]} session continues on the next message.`);
      return { command: name, turnId, openSessionId: target.id };
    }
    case 'model': {
      if (!args) {
        const listed = await owner.models({ limit: MODEL_LIST, modality: 'chat', ...(view.route ? { route: view.route } : {}) }).catch(() => null);
        const lines = listed?.models.map(item => `- ${item.id}${item.label ? ` (${item.label})` : ''}`) ?? [];
        const body = `Current model: ${view.model ?? 'default'}${view.effort ? ` (effort: ${view.effort})` : ''}.\n\n${lines.length
          ? `Available (first ${lines.length} of ${listed!.total}). Type /model <id> to switch:\n${lines.join('\n')}` : 'The model list is not available now.'}`;
        return { command: name, turnId: await recordEntry(deps, summary, owner.id, typed, body) };
      }
      const listed = await owner.models({ query: args, limit: 50, modality: 'chat', ...(view.route ? { route: view.route } : {}) });
      const exact = listed.models.find(item => item.id === args) ?? listed.models.find(item => item.id.toLowerCase() === args.toLowerCase());
      if (!exact) throw new Error('Unknown model. Type /model to list them.');
      await owner.setChatSettings(sessionId, { model: exact.id });
      return { command: name, turnId: await recordEntry(deps, summary, owner.id, typed, `Model of this chat: ${exact.id}.`) };
    }
    case 'status': {
      const advisory = deps.advisoryTokens();
      const used = summary.contextTokens || summary.estimatedTokens || 0;
      const mixed = await deps.mixedLogical(sessionId) ? 'Mixed mode: this chat is one logical session across engines.' : null;
      const body = [
        `Engine: ${AGENT_ENGINE_LABELS[owner.id]}`,
        `Model: ${view.model ?? 'default'}${view.effort ? ` (effort: ${view.effort})` : ''}`,
        owner.id === 'codex'
          ? `Permissions: ${{ 'read-only': 'Read Only', auto: 'Auto', 'full-access': 'Full Access' }[view.codexPermissions ?? (view.approval === 'auto' ? 'auto' : 'read-only')]}`
          : `Approval: ${view.approval === 'auto' ? 'automatic edits and commands' : 'ask before edits and commands'}`,
        ...(view.route ? [`Route: ${view.route}`] : []),
        `Context: about ${countText(used)} tokens (estimate); compaction is advised at ${countText(advisory)}.`,
        ...(mixed ? [mixed] : [])
      ].join('\n');
      return { command: name, turnId: await recordEntry(deps, summary, owner.id, typed, body) };
    }
    case 'permissions': {
      if (owner.id !== 'codex') throw new Error('Codex permissions are available only in Codex chats.');
      if (args === 'full-access') throw new Error('Full Access requires the chat permission selector and a native CEO confirmation.');
      if (args && args !== 'read-only' && args !== 'auto') throw new Error('Use /permissions read-only, /permissions auto, or the chat permission selector for Full Access.');
      const mode = args || view.codexPermissions || 'read-only';
      if (args) await owner.setChatSettings(sessionId, { codexPermissions: mode as 'read-only' | 'auto' });
      const body = mode === 'read-only'
        ? 'Codex permissions: Read Only. File edits and commands are blocked by the sandbox.'
        : mode === 'auto'
          ? 'Codex permissions: Auto. Routine project edits and commands may run automatically; sensitive, destructive and network actions remain protected.'
          : 'Codex permissions: Full Access. Enabling it requires the chat permission selector and native CEO confirmation.';
      return { command: name, turnId: await recordEntry(deps, summary, owner.id, typed, body) };
    }
    case 'help': {
      const body = SLASH_COMMANDS.map(command => {
        const state = slashAvailability(command.name, owner.id);
        return `${command.usage} - ${command.help}${state.ok ? '' : ' (not available on this engine)'}`;
      }).join('\n');
      return { command: name, turnId: await recordEntry(deps, summary, owner.id, typed, body) };
    }
    default: throw new Error('Unknown command. Type /help to list the commands of this chat.');
  }
}

const clock = (at: number): string => new Date(at).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });

/** `/goal`, `/loop`, `/schedule`: start, or pause, resume, stop and status of the chat's automation. */
async function runAutomationCommand(
  deps: SlashDeps, summary: SessionSummary, engine: AgentEngineId, view: ApiChatView, kind: AutomationKind, args: string, typed: string
): Promise<SlashResult> {
  const command = parseAutomationArgs(kind, args, deps.now());
  if (command.action === 'error') throw new Error(command.message);
  const driver = deps.automation();
  const idle = !view.running && !view.pending;
  const entry = async (body: string): Promise<SlashResult> =>
    // A turn is running: its timeline must not be interrupted by a local entry, the header shows the new state.
    ({ command: kind, turnId: idle ? await recordEntry(deps, summary, engine, typed, body) : '' });
  const label = kind === 'goal' ? 'Goal' : kind === 'loop' ? 'Loop' : 'Schedule';
  if (command.action !== 'start' && command.action === 'status') {
    const current = await driver.view(summary.id);
    if (!current) return entry(`${label}: this chat has no Goal, Loop or Schedule.`);
    const next = current.nextRunAt ? `, next run ${clock(current.nextRunAt)}` : '';
    return entry(`${current.kind === 'goal' ? 'Goal' : current.kind === 'loop' ? 'Loop' : 'Schedule'}: ${current.status}, turn ${automationProgress(current)}${next}${current.queued ? `, ${current.queued} queued message(s)` : ''}.\n${current.preview}${current.reason ? `\n${current.reason}` : ''}`);
  }
  if (command.action !== 'start') {
    if (command.action === 'resume' && !idle) throw new Error(SLASH_RUNNING_REASON);
    const row = await driver.control(summary.id, command.action as 'pause' | 'resume' | 'stop');
    return entry(`${label} ${command.action === 'pause' ? 'paused' : command.action === 'resume' ? 'resumed' : 'stopped'} after ${row.turns} of ${row.maxTurns} turns.`);
  }
  if (!idle) throw new Error(SLASH_RUNNING_REASON);
  if (deps.mixedBusy(summary.id)) throw new Error(SLASH_MIXED_BUSY_REASON);
  if (await deps.mixedLogical(summary.id)) throw new Error(SLASH_MIXED_LOGICAL_REASON);
  const row = await driver.start(summary.id, command);
  const when = row.nextRunAt && row.nextRunAt > deps.now() + 1000 ? ` First turn at ${clock(row.nextRunAt)}.` : '';
  const every = row.intervalMs ? ` Every ${Math.round(row.intervalMs / 1000)} s.` : '';
  return entry(`${label} started on ${AGENT_ENGINE_LABELS[engine]}: ${row.prompt.slice(0, 200)}\nUp to ${row.maxTurns} turns and ${row.maxMinutes} minutes.${every}${when} Every turn asks for approval exactly like a message you type. Stop it any time with /${kind} stop or the header button.`);
}
