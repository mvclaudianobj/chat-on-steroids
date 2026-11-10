/**
 * Chat Marks slash commands of the native chat (`/compact`, `/resume`, ...). Pure data and
 * functions shared by main (which runs them) and the composer (which shows the menu), so both
 * agree on what each engine really offers. Every wording here is an English catalog key.
 *
 * A command is listed for every chat engine; one the engine does not expose is shown disabled with
 * the reason instead of being hidden or faked (docs: .private/reports/cli-slash-commands-audit.md).
 */
import { AGENT_ENGINE_LABELS, type AgentEngineId } from './agent-engine.js';
import { AUTOMATION_USAGE } from './cli-automation.js';

export const SLASH_COMMAND_NAMES = ['compact', 'resume', 'clear', 'model', 'permissions', 'status', 'help', 'goal', 'loop', 'schedule'] as const;
export type SlashCommandName = typeof SLASH_COMMAND_NAMES[number];

export interface SlashCommandDef {
  name: SlashCommandName;
  usage: string;
  /** One line, an English catalog key. */
  help: string;
  /** Whether a running turn blocks it. Every command of this slice writes a timeline entry, so all do. */
  blockedWhileRunning: boolean;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  { name: 'compact', usage: '/compact', help: 'Compact the context of this chat', blockedWhileRunning: true },
  { name: 'resume', usage: '/resume [n]', help: 'Open an earlier chat of this engine', blockedWhileRunning: true },
  { name: 'clear', usage: '/clear', help: 'Start a new chat with the same engine and model', blockedWhileRunning: true },
  { name: 'model', usage: '/model [id]', help: 'Show or change the model of this chat', blockedWhileRunning: true },
  { name: 'permissions', usage: '/permissions [read-only|auto|full-access]', help: 'Show or change this Codex chat’s permissions', blockedWhileRunning: true },
  { name: 'status', usage: '/status', help: 'Show engine, model, approval and context of this chat', blockedWhileRunning: true },
  { name: 'help', usage: '/help', help: 'List the commands of this chat', blockedWhileRunning: true },
  // Goal, Loop and Schedule (shared/cli-automation.ts): starting needs an idle chat; pause, resume, stop and status do not.
  { name: 'goal', usage: AUTOMATION_USAGE.goal, help: 'Keep working on a goal until it is reached', blockedWhileRunning: false },
  { name: 'loop', usage: AUTOMATION_USAGE.loop, help: 'Repeat a prompt in this chat', blockedWhileRunning: false },
  { name: 'schedule', usage: AUTOMATION_USAGE.schedule, help: 'Send a prompt later or on a schedule', blockedWhileRunning: false }
];

export const SLASH_RUNNING_REASON = 'Wait for the answer to finish before running a command.';
export const SLASH_MIXED_BUSY_REASON = 'A Mixed mode switch is in progress for this chat.';
export const SLASH_MIXED_LOGICAL_REASON = 'This Mixed mode chat is one logical session; use the Mixed mode switch instead.';
export const SLASH_NO_COMPACT_REASON = 'CLIProxy chats send the stored history on every request; there is nothing to compact.';
const UNEXPOSED_REASON = '{0} does not expose {1} to Chat Marks.';

/** Why a command is unavailable: an English catalog key and its `{0}` arguments. */
export interface SlashReason { key: string; args: string[] }
export type SlashAvailability = { ok: true } | { ok: false; reason: SlashReason };

/** Engines whose chats can run commands at all (`markscode` is a reserved, hidden engine). */
const SLASH_ENGINES: ReadonlySet<AgentEngineId> = new Set<AgentEngineId>(['codex', 'claude', 'opencode', 'cliproxy']);

export function slashCommand(name: string): SlashCommandDef | null {
  return SLASH_COMMANDS.find(command => command.name === name) ?? null;
}

/** What each engine really offers (audit): compact is an RPC (Codex), a native message (Claude, OpenCode) or absent (CLIProxy). */
export function slashAvailability(name: SlashCommandName, engine: AgentEngineId): SlashAvailability {
  if (!SLASH_ENGINES.has(engine)) return { ok: false, reason: { key: UNEXPOSED_REASON, args: [AGENT_ENGINE_LABELS[engine], `/${name}`] } };
  if (name === 'compact' && engine === 'cliproxy') return { ok: false, reason: { key: SLASH_NO_COMPACT_REASON, args: [] } };
  if (name === 'permissions' && engine !== 'codex') return { ok: false, reason: { key: UNEXPOSED_REASON, args: [AGENT_ENGINE_LABELS[engine], `/${name}`] } };
  return { ok: true };
}

export interface SlashMenuEntry extends SlashCommandDef {
  enabled: boolean;
  reason: SlashReason | null;
}

/**
 * The menu for what the composer holds: only while it starts with `/` and has no space yet (a
 * command name is being typed). Prefix matches first; an unavailable or running-blocked command
 * stays listed, disabled with its reason.
 */
export function slashMenu(input: string, engine: AgentEngineId, running: boolean): SlashMenuEntry[] {
  const match = /^\/([a-z]*)$/i.exec(input);
  if (!match) return [];
  const query = match[1]!.toLowerCase();
  return SLASH_COMMANDS
    .filter(command => command.name.startsWith(query))
    .map((command): SlashMenuEntry => {
      const availability = slashAvailability(command.name, engine);
      if (!availability.ok) return { ...command, enabled: false, reason: availability.reason };
      if (running && command.blockedWhileRunning) return { ...command, enabled: false, reason: { key: SLASH_RUNNING_REASON, args: [] } };
      return { ...command, enabled: true, reason: null };
    });
}

/** `/name args` as typed; null when the text is not a slash command at all (a path such as `/usr/bin` is a message). */
export function parseSlash(text: string): { name: string; args: string } | null {
  const match = /^\/([a-z][a-z-]*)(?:[ \t]+([\s\S]*))?$/.exec(text.trim());
  return match ? { name: match[1]!.toLowerCase(), args: (match[2] ?? '').trim() } : null;
}

/** True when the text is `/<one of our commands>` so the composer sends it as a command, never as a message. */
export function isSlashCommandText(text: string): boolean {
  const parsed = parseSlash(text);
  return !!parsed && slashCommand(parsed.name) !== null;
}
