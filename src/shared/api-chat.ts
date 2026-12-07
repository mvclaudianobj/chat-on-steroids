/**
 * Chat Marks API chats: local sessions whose model runs through an OpenAI-compatible endpoint
 * (CLIProxyAPI by default) instead of a ChatGPT tab. A native conversation provider, not a
 * terminal module.
 *
 * Their conversation ids are minted by the app in a namespace no ChatGPT conversation uses, so
 * every ChatGPT-only owner (bridge, extension, Compact & Resume, Goal/Loop) can refuse them by id.
 */
import type { AgentEngineId, AgentEngineRoute } from './agent-engine.js';

export const API_CONVERSATION_PREFIX = 'cosapi-';
export const DEFAULT_API_CHAT_ENDPOINT = 'http://127.0.0.1:18081/v1';
export const API_CHAT_EFFORTS = ['low', 'medium', 'high'] as const;
export type ApiChatEffort = typeof API_CHAT_EFFORTS[number];
export const MAX_FAVORITE_MODELS = 50;
export const MAX_RECENT_MODELS = 10;

/** MarksAI's safe first-chat choice; an explicit user model always takes precedence. */
export function defaultMarksAiModel(plan: 'default' | 'full' | null | undefined): string | null {
  return plan === 'default' || plan === 'full' ? 'codex/gpt-6-luna' : null;
}

export function isApiConversationId(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith(API_CONVERSATION_PREFIX);
}

/**
 * What a listed model is for. The listing mixes them (CLIProxyAPI lists gpt-image-* beside
 * gpt-*) and only `chat` models can hold a conversation; the others stay classified, not
 * dropped, for the multimodal steps that come later.
 */
export type ApiModelModality = 'chat' | 'image' | 'audio' | 'embedding' | 'moderation';

export function modelModality(id: string): ApiModelModality {
  const has = (words: string): boolean => new RegExp(`(^|[-_/])(${words})([-_.]|$)`, 'i').test(id);
  if (has('image|dall-e')) return 'image';
  if (has('tts|whisper|transcribe|audio|speech')) return 'audio';
  if (has('embedding|embed')) return 'embedding';
  if (has('moderation')) return 'moderation';
  return 'chat';
}

export function isChatModelId(id: string): boolean {
  return modelModality(id) === 'chat';
}

/** The last real request this app made with a model: a listed model is not proof it answers. */
export interface ApiModelAvailability {
  ok: boolean;
  at: number;
  /** Short, one-line reason when it failed. */
  error?: string;
}

export interface ApiChatModel {
  /** Exactly as the endpoint lists it; never renamed. */
  id: string;
  /** `owned_by` as listed, e.g. "openai" or "anthropic". */
  ownedBy: string | null;
  modality: ApiModelModality;
  favorite: boolean;
  recent: boolean;
  availability: ApiModelAvailability | null;
  /** A CLI engine's display name for the model, when it has one (Codex `displayName`). */
  label?: string;
  /** A CLI engine's own reasoning efforts for this model, as it lists them (Codex `supportedReasoningEfforts`). */
  efforts?: string[];
  defaultEffort?: string;
}

export interface ApiChatSettings {
  endpoint: string;
  /** Provider selected for the next API chat; existing chats keep their ledger engine. */
  defaultProvider: 'cliproxy' | 'marksai';
  /** The model a new API chat starts with; each chat keeps its own afterwards. */
  model: string | null;
  /** Sent as `reasoning_effort`; null leaves the model's default. */
  effort: ApiChatEffort | null;
  favorites: string[];
  /** Most recent first. */
  recents: string[];
}

/** What the renderer may know: never the key, only whether one is stored or needed. */
export interface ApiChatStatus extends ApiChatSettings {
  hasKey: boolean;
  keyPresence: 'saved' | 'absent' | 'unavailable';
  /** Whether the endpoint answered its model list on the last check; null before any check. */
  detected: boolean | null;
  /** True once the endpoint refused a request for lacking a key. */
  keyRequired: boolean;
  marksAi: {
    connected: boolean;
    hostId: string | null;
    plan: 'default' | 'full' | null;
    quotaScope: 'per_installation' | null;
    /** Null means unlimited only for a known full plan; otherwise metadata is unavailable. */
    dailyLimitUsd: number | null;
  };
}

/** One API chat as the renderer sees it: its own model and effort, and whether a turn runs now. */
export interface ApiChatView {
  sessionId: string;
  conversationId: string;
  /** What runs this chat's model; fixed at creation (`cliproxy` for every older chat). */
  engine: AgentEngineId;
  model: string | null;
  effort: ApiChatEffort | null;
  running: boolean;
  /** Chat Marks D4: ask before edits and commands, or run them automatically. */
  approval: ApiChatApprovalMode;
  /** Claude Code only: native /loop scheduler, independent of Chat Marks' /loop. */
  claudeNativeLoop?: boolean;
  /** Codex-only native permission selector. Absent for all other engines. */
  codexPermissions?: CodexPermissionMode;
  /** Codex only: current app-process grants, never written to the chat ledger. */
  codexApprovedPrefixes?: string[];
  /** The tool call this chat's running turn waits on, if any. */
  pending: ApiChatPendingApproval | null;
  /** Codex and Claude Code: the chat's route (agent-engine.ts `AgentEngineRoute`). */
  route?: AgentEngineRoute;
  /** The routes this chat can switch between now: both when a router is detected, else none. */
  routes?: AgentEngineRoute[];
  /**
   * The chat's route is `router` but Claude Code Router is configured and cannot answer now
   * (`not_installed` | `stopped`): Claude Code chats run on the CLI account meanwhile, Codex
   * chats are refused until it answers or the chat switches to direct.
   */
  routeNotice?: 'not_installed' | 'stopped';
  /**
   * Codex without a router: the loopback `openai_base_url` proxy of the user's config.toml
   * (`host:port`) does not answer, so a direct server starting now uses the official endpoint.
   */
  localProxyDown?: string;
}

/** Whether an API chat asks before running a tool that edits files or runs commands. */
export const API_CHAT_APPROVAL_MODES = ['ask', 'auto'] as const;
export type ApiChatApprovalMode = typeof API_CHAT_APPROVAL_MODES[number];
/** Codex-only sandbox permissions selected explicitly for one chat. */
export const CODEX_PERMISSION_MODES = ['read-only', 'auto', 'full-access'] as const;
export type CodexPermissionMode = typeof CODEX_PERMISSION_MODES[number];
export type ApiChatApprovalDecision = 'approve' | 'deny' | 'always' | 'prefix';

/** One paused tool call waiting for the user, as the renderer may see it (no secrets). */
export interface ApiChatPendingApproval {
  /** Main-process risk veto: approval only in the originating native CLI chat. */
  suspicious?: boolean;
  /** Main's risk classifier, so the CEO sees why this specific action was held. */
  suspiciousReason?: string;
  /** Complete canonical action; shown before any exceptional native confirmation. */
  suspiciousAction?: string;
  approvalId: string;
  turnId: string;
  toolCallId: string;
  tool: string;
  /** Short readable text: the command, or what a patch touches; bounded. */
  summary: string;
  /** Files a patch adds, updates, moves or deletes; bounded. */
  files: string[];
  requestedAt: number;
  /** Codex only, server-validated narrowly safe command family. */
  codexPrefix?: string;
}
