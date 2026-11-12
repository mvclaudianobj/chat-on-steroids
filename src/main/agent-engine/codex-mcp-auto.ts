/**
 * Automatic answer for Codex's MCP tool confirmations (`mcpServer/elicitation/request`) of Chat
 * Marks' OWN Core tools (`chatmarks_*`) in the Company's Codex chats. Before this, the engine
 * answered that method with JSON-RPC -32601, which Codex reports to the model as a rejection: the
 * COO went blind on its first `chatmarks_sessions`.
 *
 * Fences (anything else is `pass`, which keeps the old refusal, -32601):
 * - Identity is structured, never prose. The request must carry `_meta.codex_approval_kind =
 *   "mcp_tool_call"` and the exact server `chat-marks`; the tool and its real arguments come from the
 *   turn's own in-progress `mcpToolCall` item (Codex announces it just before asking), which must be
 *   unique and whose `arguments` equal `_meta.tool_params`. The message text is never read.
 * - Only a chat of the Empresa project asks; the answer is always a one-time `accept`.
 * - Every write must name its target chat (`sessionId`), which must exist, be in the Empresa project,
 *   not be archived or ended and not be the caller. No tool here archives or deletes a chat.
 * - `send`/`ask` nudge a target chat once per 15 minutes GLOBALLY (any caller), durably.
 * Real payload captured from codex 0.166 (test/fixtures/agent-engine/codex-mcp-elicitation.json).
 */
import { readDurable, writeDurableNow } from '../durable.js';
import { suspiciousApprovalAction } from '../approval-suspicious.js';

export const CODEX_MCP_ELICITATION_METHOD = 'mcpServer/elicitation/request';
/** The one MCP server name that is Chat Marks' own Core/control surface. No aliases. */
export const CHATMARKS_MCP_SERVER = 'chat-marks';
export const CHATMARKS_READ_TOOLS = [
  'chatmarks_sessions', 'chatmarks_status', 'chatmarks_read', 'chatmarks_inputs', 'chatmarks_health',
  'chatmarks_models', 'chatmarks_log', 'chatmarks_wait'
] as const;
export const CHATMARKS_WRITE_TOOLS = [
  'chatmarks_send', 'chatmarks_new_chat', 'chatmarks_stop', 'chatmarks_ask', 'chatmarks_cancel'
] as const;
/** Tools that wake a chat with text: one per target chat in this window. */
const NUDGE_TOOLS: readonly string[] = ['chatmarks_send', 'chatmarks_ask'];
export const CHATMARKS_NUDGE_INTERVAL_MS = 15 * 60_000;
const KNOWN: readonly string[] = [...CHATMARKS_READ_TOOLS, ...CHATMARKS_WRITE_TOOLS];

/** A `mcpToolCall` item Codex announced (item/started) and has not completed. */
export interface McpCallItem { server: string; tool: string; arguments: unknown }

export interface McpToolElicitation {
  serverName: string;
  tool: string;
  threadId: string;
  turnId: string;
  args: Record<string, unknown>;
}

const text = (value: unknown, max = 200): string | null => typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
const canon = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canon((value as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};

/**
 * The server, tool and arguments Codex asks about, or null (refuse) unless every structured piece
 * agrees: `_meta.codex_approval_kind`, the exact server name, thread AND turn ids, and exactly one
 * in-progress `mcpToolCall` item of that server whose arguments equal `_meta.tool_params`.
 */
export function parseMcpToolElicitation(params: unknown, inProgress: Iterable<McpCallItem>): McpToolElicitation | null {
  const value = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
  const meta = value._meta && typeof value._meta === 'object' && !Array.isArray(value._meta) ? value._meta as Record<string, unknown> : null;
  if (!meta || meta.codex_approval_kind !== 'mcp_tool_call') return null;
  if (value.mode !== 'form') return null;
  const serverName = text(value.serverName, 100), threadId = text(value.threadId), turnId = text(value.turnId);
  if (serverName !== CHATMARKS_MCP_SERVER || !threadId || !turnId) return null;
  const given = meta.tool_params === undefined ? {} : meta.tool_params;
  if (!given || typeof given !== 'object' || Array.isArray(given)) return null;
  // Exactly ONE announced call may match: two in-flight calls of the same server and arguments
  // (even of the same tool) cannot be told apart by this request, so none is auto-approved.
  const matches: McpCallItem[] = [];
  for (const call of inProgress) if (call.server === serverName && canon(call.arguments ?? {}) === canon(given)) matches.push(call);
  const tool = matches.length === 1 ? matches[0]!.tool : null;
  if (!tool || !KNOWN.includes(tool)) return null;
  return { serverName, tool, threadId, turnId, args: given as Record<string, unknown> };
}

export interface McpAutoEnv {
  /** Whether this exact Codex chat is a live (not archived/ended) chat of the Empresa project. */
  isCompanyChat(sessionId: string): Promise<boolean>;
  /** Whether the target exists, is live, unarchived, in the Empresa project and bound to a conversation. */
  isEligibleTarget(targetSessionId: string): Promise<boolean>;
  /** Whether a project id is the Empresa project. */
  isCompanyProject(projectId: string): Promise<boolean>;
  now(): number;
  /** Durable target → last accepted nudge time; shared by every caller. */
  loadNudges(): Promise<Record<string, number>>;
  saveNudges(rows: Record<string, number>): Promise<void>;
}

export type McpAutoDecision = { action: 'accept' } | { action: 'decline'; reason: string } | { action: 'pass' };

export function createCodexMcpAutoPolicy(env: McpAutoEnv): {
  decide(sessionId: string, request: McpToolElicitation): Promise<McpAutoDecision>;
} {
  let nudges: Record<string, number> | null = null;
  let loading: Promise<Record<string, number>> | null = null;
  const ledger = async (): Promise<Record<string, number>> => {
    if (nudges) return nudges;
    loading ??= env.loadNudges().then(rows => { nudges = nudges ?? { ...rows }; return nudges; });
    return loading;
  };
  return {
    async decide(sessionId, request) {
      if (request.serverName !== CHATMARKS_MCP_SERVER || !KNOWN.includes(request.tool)) return { action: 'pass' };
      if (!(await env.isCompanyChat(sessionId))) return { action: 'pass' };
      // MCP elicitation is also an approval path. A verified Company identity
      // never authorizes suspicious send/new-chat arguments automatically.
      // Return a reason without exposing text or target credentials in logs.
      if (suspiciousApprovalAction(`${request.tool}\n${canon(request.args)}`))
        return { action: 'decline', reason: 'suspicious request requires CEO approval in its originating chat' };
      if ((CHATMARKS_READ_TOOLS as readonly string[]).includes(request.tool)) return { action: 'accept' };
      if (request.tool === 'chatmarks_new_chat') {
        const project = request.args.projectId;
        if (project !== undefined && !(typeof project === 'string' && await env.isCompanyProject(project))) return { action: 'pass' };
        return { action: 'accept' };
      }
      // Every other write must prove its target chat; without it the old refusal stands.
      const target = text(request.args.sessionId, 64);
      if (target === null) return { action: 'pass' };
      if (target === sessionId) return { action: 'decline', reason: 'a chat never targets itself' };
      if (!(await env.isEligibleTarget(target))) return { action: 'decline', reason: 'target is not a live Empresa chat' };
      if (NUDGE_TOOLS.includes(request.tool)) {
        const rows = await ledger();
        const now = env.now(), last = rows[target];
        if (last !== undefined && now - last < CHATMARKS_NUDGE_INTERVAL_MS) return { action: 'decline', reason: 'one nudge per chat every 15 minutes' };
        // Claimed synchronously, before any later await: a second caller sees it at once.
        rows[target] = now;
        for (const [key, at] of Object.entries(rows)) if (now - at >= CHATMARKS_NUDGE_INTERVAL_MS) delete rows[key];
        try { await env.saveNudges({ ...rows }); }
        catch { delete rows[target]; return { action: 'decline', reason: 'nudge ledger not writable' }; }
      }
      return { action: 'accept' };
    }
  };
}

const NUDGE_KEY = 'codex-mcp-nudges';
/** The app-wide nudge ledger on disk (durable store), shared by every Codex chat and kept across restarts. */
export const durableNudgeStore = {
  async loadNudges(): Promise<Record<string, number>> {
    const raw = await readDurable<Record<string, unknown>>(NUDGE_KEY);
    const rows: Record<string, number> = {};
    for (const [key, at] of Object.entries(raw && typeof raw === 'object' ? raw : {})) if (typeof at === 'number' && Number.isFinite(at)) rows[key] = at;
    return rows;
  },
  saveNudges: (rows: Record<string, number>): Promise<void> => writeDurableNow(NUDGE_KEY, rows)
};
