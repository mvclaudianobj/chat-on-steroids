/**
 * The `codex` engine: an API chat whose turns run in OpenAI Codex (`codex app-server`, codex-cli
 * 0.163, experimental protocol; see codex-protocol.ts for every argv and parameter).
 *
 * Process model: ONE app-server per app instance, started lazily and shared by every Codex chat:
 * `codex app-server -c <safe overrides> --listen unix://<userData>/codex/<hash>.sock` (0700 dir;
 * the hash is of userData, so a crashed instance's orphan is found again by its pidfile and
 * stopped). The app talks to it through `codex app-server proxy --sock <sock>`, a child that
 * relays its stdio to the socket byte for byte; codex-cli 0.163 serves the socket as WebSocket, so
 * the upgrade and one JSON-RPC message per text frame run over that stdio (jsonrpc.ts). The same
 * child works through `wsl.exe` on Windows, where the app cannot reach the WSL socket itself.
 * One shared server, not one per chat: threads are multiplexed by id, a chat costs no process,
 * and the chat's live terminal (`codex resume <thread> --remote unix://<sock>`) attaches to the very server and thread the chat runs on, so the TUI
 * and the chat see the same turn and the same approvals. Both children are killed when the app
 * quits, when the Codex module is stopped or disabled, or when either one exits.
 *
 * A chat is a `cosapi-` session plus its ledger record (`engine: 'codex'`, `backendSessionId` =
 * the Codex thread id, started at creation). Each send is one `turn/start` with the chat's
 * approval policy (Ask = `untrusted`, Auto = `on-request`), `workspace-write` sandbox rooted at the
 * chat's canonical project folder and `approvalsReviewer: "user"`. Notifications of that thread
 * and turn are translated into `EngineEvent`s and written by the shared TurnProjector. Approval
 * requests are bound in the ApprovalGate to their JSON-RPC id, thread, turn, item, Codex approval
 * id and the sha256 of the command/changes; only the gate's own approval id is answered. A request
 * answered in the TUI (`serverRequest/resolved`) removes the card. Turns started from the TUI are
 * not mirrored into the chat (their approvals are left for the TUI to answer).
 *
 * Windows: the binary is resolved inside WSL (cli-modules), every Codex process runs through
 * `wsl.exe --exec`, the socket lives under the WSL home and folders are `wslpath -a` mapped.
 * Untested here; see AGENTS.md.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { logInfo, logWarn } from '../logger.js';
import { CLI_SUSPICIOUS_NATIVE_PROOF, type CliSuspiciousNativeProof } from './approval.js';
import { getConfig } from '../config.js';
import { isCompanyOwnedCodexChat } from '../codex-company-fence.js';
import { currentMarksSystemPrompt } from '../marks-system-prompt.js';
import { redactCredentialText } from '../redaction.js';
import { codexBrainMcpLaunch, noteBrainEngineToolCall } from '../brain/engine-mcp.js';
import { notifyChanged } from '../session/recorder.js';
import { bindSessionProject, createSession, getSession, readEvents } from '../session/store.js';
import { AGENT_ENGINE_LABELS, AGENT_ENGINE_ROUTES, DEFAULT_AGENT_ENGINE_ROUTE, type AgentEngineRoute } from '../../shared/agent-engine.js';
import {
  API_CHAT_APPROVAL_MODES, API_CONVERSATION_PREFIX, CODEX_PERMISSION_MODES, isApiConversationId, type ApiChatApprovalDecision, type ApiChatModel, type ApiChatView, type CodexPermissionMode
} from '../../shared/api-chat.js';
import type { TurnOutcome } from '../../shared/session.js';
import { ApprovalGate, codexApprovalDecision, type ApprovalOutcome } from './approval.js';
import { cliApprovalGateChanged } from './approval-notifications.js';
import {
  CODEX_MCP_ELICITATION_METHOD, createCodexMcpAutoPolicy, parseMcpToolElicitation, type McpAutoEnv, type McpCallItem, durableNudgeStore
} from './codex-mcp-auto.js';
import { codexApprovalWhy, codexRoutineApproval, codexSessionCommandPrefix } from './codex-practical-approval.js';
import {
  checkCodexVersion, CODEX_APPROVAL_METHODS, CODEX_LEGACY_APPROVAL_METHODS, CODEX_LEGACY_DENIAL, codexApprovalBinding,
  codexEffort, codexFileChanges, codexInitializeParams, codexItemCompleted, codexItemStarted, codexModelRow, codexProxyArgv,
  codexRequestKey, codexServerArgv, codexTerminalArgv, codexThreadResumeParams, codexThreadStartParams, codexTurnOutcome,
  codexTurnStartParams, type CodexApprovalBinding, type CodexApprovalMethod
} from './codex-protocol.js';
import { connectWebSocket, JsonRpcPeer, type JsonRpcId } from './jsonrpc.js';
import type { WebSocket } from 'ws';
import { engineOf, chatRecords, routeOf, storedChatRecord, updateChatRecord, type ChatRecord } from './ledger.js';
import {
  chatRoutes, codexRouteOverrides, CODEX_OFFICIAL_CATALOG, detectCodexRouter, effectiveRoute, localProxyAnswers, refreshRouterAvailability, registerRoutedTurnProbe, ROUTER_LABEL,
  ROUTER_UNAVAILABLE_TEXT, routerUsable, type CodexRouterDetection
} from './router.js';
import { TurnProjector, storeProjectorSink, type ProjectorSink } from './projector.js';
import { claimTurnRecovery, closeInterruptedTurn } from './recovery.js';
import type { AgentEngine, EngineCreateOptions, EngineEvent, EngineFileChange, EngineModelQuery, EngineTerminal } from './types.js';

const LABEL = AGENT_ENGINE_LABELS.codex;
const MAX_INPUT_CHARS = 100_000;
const STATUS_TTL_MS = 30_000;
const MODELS_TTL_MS = 5 * 60_000;
const STOP_CONFIRM_MS = 15_000;
const COMPACT_CONFIRM_MS = 10 * 60_000;
const STDERR_TAIL_CHARS = 4_000;
const modelId = z.string().min(1).max(200);

export const CODEX_NOT_SIGNED_IN = 'Codex is not signed in. Run `codex login` in a terminal, then try again.';
export const CODEX_SERVER_STOPPED = 'The Codex app-server stopped unexpectedly';
const LOCAL_FOLDER_ONLY = 'Codex chats need a project folder on this computer';
export const CODEX_ROUTE_WHILE_RUNNING = 'Wait for the answer to finish before changing the route.';

// ---------------------------------------------------------------- host (processes and paths)

export type CodexRuntime = { binary: string; windows: boolean };

/** The started processes of one connection: our JSON-RPC client and, when we own it, the server. */
export interface CodexProcesses {
  client: ChildProcess;
  server: ChildProcess | null;
  socket: string;
}

/** Everything outside this module the engine needs; tests replace it with a fake app-server. */
export interface CodexHost {
  runtime(): Promise<{ ok: true; runtime: CodexRuntime } | { ok: false; detail: string }>;
  /** `codex <args>` output (the version check). */
  run(runtime: CodexRuntime, args: string[]): Promise<string>;
  /**
   * Starts the route's shared app-server when needed and a connected JSON-RPC client process. One
   * server per route (router.ts): `direct` with the overrides that neutralize a detected router,
   * `router` as the user configured Codex; each has its own socket.
   */
  open(runtime: CodexRuntime, route: AgentEngineRoute): Promise<CodexProcesses>;
  /** The user's Claude Code Router setup for Codex (router.ts); read when a server starts and per status. */
  routing?(): CodexRouterDetection;
  /** The chat's working folder as Codex sees it: the canonical local project root, else home. */
  workspace(projectId: string | null, runtime: CodexRuntime): Promise<string>;
  appVersion(): Promise<string>;
  /** Called when the Codex module is stopped or disabled, and when the app quits. */
  onShutdown?(listener: () => void): void;
  /** The chat's durable module terminal (cli-modules `cliEngineTerminal('codex', …)`). */
  openTerminal?(chat: { sessionId: string; projectId: string | null; args: string[]; title: string }): Promise<{ id: string }>;
  /** Runs before a Codex chat terminal attaches (from the chat or the sidebar): that chat's route server must run. */
  onTerminalOpen?(listener: (chatSessionId: string | null) => Promise<void>): void;
}

const run = promisify(execFile);

/** Renders Codex's built-in catalog (`codex debug models`, empty CODEX_HOME) into `file`, at most daily. */
async function ensureOfficialCodexCatalog(command: [string, string[]], file: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const fresh = await fs.stat(file).then(stat => Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1000, () => false);
  if (fresh) return true;
  const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-marks-codex-catalog-'));
  try {
    const [catalogFile, catalogArgs] = command;
    const { stdout } = await run(catalogFile, catalogArgs, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: { ...env, CODEX_HOME: empty } });
    const parsed = JSON.parse(stdout) as { models?: unknown };
    if (!Array.isArray(parsed.models) || parsed.models.length === 0) return false;
    await fs.writeFile(file, stdout, { mode: 0o600 });
    return true;
  } catch { return false; }
  finally { await fs.rm(empty, { recursive: true, force: true }).catch(() => undefined); }
}

async function childEnvironment(): Promise<NodeJS.ProcessEnv> {
  const { normalizeEnvironment, deleteEnvValue } = await import('../env.js');
  const environment = normalizeEnvironment();
  deleteEnvValue(environment, 'ELECTRON_RUN_AS_NODE');
  return environment as NodeJS.ProcessEnv;
}

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** The native Codex CLI runs below a Node wrapper. On POSIX, detached launch makes the
 * wrapper the leader of a private process group, so the native child exits with it. */
function terminateCodexChild(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== 'win32' && child.spawnargs.length > 0 && child.pid > 1) {
      // Only our own detached children are group-killable; test fakes and WSL aren't.
      if ((child as ChildProcess & { codexDetached?: boolean }).codexDetached) {
        process.kill(-child.pid, 'SIGTERM');
        const pid = child.pid;
        const timer = setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* exited */ } }, 2_000);
        timer.unref?.();
        return;
      }
    }
    child.kill('SIGTERM');
  } catch { /* already exited */ }
}

/** The real host: cli-modules resolution, a private socket directory, Electron's quit. */
export function defaultCodexHost(): CodexHost {
  const sockets = new Map<AgentEngineRoute, string>();
  const electron = async () => (await import('electron')).app;
  const modules = () => import('../cli-modules.js');
  const exec = (runtime: CodexRuntime, args: string[]): [string, string[]] =>
    runtime.windows ? ['wsl.exe', ['--exec', runtime.binary, ...args]] : [runtime.binary, args];

  /** `<hash>.sock` for the direct route (the one server there was before routes), `<hash>-router.sock` for the router's. */
  async function socketFor(runtime: CodexRuntime, route: AgentEngineRoute): Promise<string> {
    const known = sockets.get(route);
    if (known) return known;
    const app = await electron();
    const hash = createHash('sha256').update(app.getPath('userData')).digest('hex').slice(0, 16);
    const name = `${hash}${route === 'router' ? '-router' : ''}.sock`;
    if (runtime.windows) {
      const dir = `${await (await modules()).cliWslHome()}/.cache/chat-marks-codex`;
      await run('wsl.exe', ['--exec', '/bin/sh', '-c', 'mkdir -p -m 700 "$1" && chmod 700 "$1"', 'sh', dir], { timeout: 8_000 });
      sockets.set(route, `${dir}/${name}`);
      return sockets.get(route)!;
    }
    let dir = path.join(app.getPath('userData'), 'codex');
    // A unix socket path is limited to ~104 bytes; a long profile path falls back to a private tmp dir.
    if (Buffer.byteLength(path.join(dir, `${hash}-router.sock`)) > 100) dir = path.join(os.tmpdir(), `chat-marks-codex-${process.getuid?.() ?? 'user'}`);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw new Error('The Codex socket folder is not private');
    await fs.chmod(dir, 0o700);
    sockets.set(route, path.join(dir, name));
    return sockets.get(route)!;
  }

  /** A server left by a crashed instance of this profile: stopped only when it is ours. */
  async function stopOrphan(socket: string): Promise<void> {
    const pidFile = `${socket}.pid`;
    const pid = Number((await fs.readFile(pidFile, 'utf8').catch(() => '')).trim());
    // The wrapper can die without its native child, and the pidfile can point to an older
    // wrapper. Discover every process that names this profile's exact socket, including native
    // descendants with another pid. The user-owned Codex daemon has no such argument.
    const candidates = new Set<number>();
    const matches = async (candidate: number): Promise<boolean> => {
      if (!Number.isInteger(candidate) || candidate <= 1 || candidate === process.pid) return false;
      const proc = `/proc/${candidate}`;
      const stat = await fs.stat(proc).catch(() => null);
      if (!stat || (process.getuid && stat.uid !== process.getuid())) return false;
      const argv = await fs.readFile(`${proc}/cmdline`).catch(() => null);
      if (!argv) return false;
      const args = argv.toString('utf8').split('\0').filter(Boolean);
      return args.some(arg => arg.includes('app-server')) && args.some(arg => arg === `unix://${socket}` || arg === socket);
    };
    if (process.platform === 'linux') {
      const entries = await fs.readdir('/proc').catch(() => []);
      for (const entry of entries) {
        if (!/^\d+$/.test(entry)) continue;
        const candidate = Number(entry);
        if (await matches(candidate)) candidates.add(candidate);
      }
    } else if (await run('ps', ['-o', 'command=', '-p', String(pid)], { timeout: 3_000 })
      .then(result => result.stdout.includes('app-server') && result.stdout.includes(socket), () => false)) {
      candidates.add(pid);
    }
    for (const candidate of candidates) {
      if (await matches(candidate) || process.platform !== 'linux') {
        try { process.kill(candidate, 'SIGTERM'); } catch { /* already gone */ }
      }
    }
    if (candidates.size) await delay(300);
    for (const candidate of candidates) {
      if (await matches(candidate)) {
        try { process.kill(candidate, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    // Refuse to unlink a socket while an owner still has it open. New startup would otherwise
    // strand that process and allow two servers to execute the same thread.
    for (const candidate of candidates) if (await matches(candidate)) throw new Error('The previous Codex app-server is still running');
    await fs.rm(pidFile, { force: true });
    await fs.rm(socket, { force: true });
  }

  async function waitForSocket(runtime: CodexRuntime, socket: string, server: ChildProcess): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (server.exitCode !== null || server.signalCode !== null) throw new Error(CODEX_SERVER_STOPPED);
      const ready = runtime.windows
        ? await run('wsl.exe', ['--exec', 'test', '-S', socket], { timeout: 4_000 }).then(() => true, () => false)
        // codex-cli 0.163 makes the path a symlink to its own /tmp/codex-daemon-<uid>/ socket:
        // followed, it must still be a socket of this user.
        : await fs.stat(socket).then(stat => stat.isSocket() && (!process.getuid || stat.uid === process.getuid()), () => false);
      if (ready) return;
      await delay(100);
    }
    throw new Error('The Codex app-server did not start in time');
  }

  return {
    runtime: async () => {
      const resolved = await (await modules()).cliEngineRuntime('codex');
      return resolved.ok ? { ok: true, runtime: { binary: resolved.binary, windows: resolved.windows } } : resolved;
    },
    run: async (runtime, args) => {
      const [file, argv] = exec(runtime, args);
      const { stdout, stderr } = await run(file, argv, { timeout: 8_000, maxBuffer: 16_384, env: await childEnvironment() });
      return `${stdout || stderr}`.trim().slice(0, 200);
    },
    routing: () => detectCodexRouter(),
    open: async (runtime, route) => {
      const socket = await socketFor(runtime, route);
      const env = await childEnvironment();
      const home = (await electron()).getPath('home');
      if (!runtime.windows) await stopOrphan(socket);
      else await run('wsl.exe', ['--exec', 'rm', '-f', socket], { timeout: 8_000 }).catch(() => undefined);
      // Windows: Codex runs in WSL, whose config.toml is not read here, so no router is detected.
      const detection = runtime.windows ? null : detectCodexRouter();
      // The user's own loopback openai_base_url proxy is used while it answers (router.ts `localProxy`).
      const proxyDown = !!detection?.localProxy && !(await localProxyAnswers(detection.localProxy));
      let overrides = detection ? codexRouteOverrides(route, detection, proxyDown) : [];
      // A direct server given Codex's own catalog needs that file to exist; it is rendered by this very
      // CLI from an empty CODEX_HOME (no user config), so it lists the account's official models.
      const catalogFile = CODEX_OFFICIAL_CATALOG(process.env.CODEX_HOME?.trim() || path.join(home, '.codex'));
      if (overrides.includes(`model_catalog_json=${JSON.stringify(catalogFile)}`) && !(await ensureOfficialCodexCatalog(exec(runtime, ['debug', 'models']), catalogFile, env))) {
        overrides = overrides.filter(value => !value.startsWith('model_catalog_json='));
      }
      // Chat Marks: the Brain MCP server (H1c); its bearer token only in the server's environment.
      const brain = await codexBrainMcpLaunch(runtime.windows);
      const [serverFile, serverArgs] = exec(runtime, codexServerArgv(socket, overrides, brain?.args));
      const server = spawn(serverFile, serverArgs, { cwd: home, env: { ...env, ...brain?.env }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, detached: !runtime.windows });
      (server as ChildProcess & { codexDetached?: boolean }).codexDetached = !runtime.windows;
      if (!runtime.windows && server.pid) await fs.writeFile(`${socket}.pid`, String(server.pid), { mode: 0o600 }).catch(() => undefined);
      try {
        await waitForSocket(runtime, socket, server);
      } catch (error) {
        terminateCodexChild(server);
        throw error;
      }
      const [clientFile, clientArgs] = exec(runtime, codexProxyArgv(socket));
      const client = spawn(clientFile, clientArgs, { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !runtime.windows });
      (client as ChildProcess & { codexDetached?: boolean }).codexDetached = !runtime.windows;
      return { client, server, socket };
    },
    workspace: async (projectId, runtime) => {
      let folder: string;
      if (projectId) {
        const { projectWorkspace, localProjectPath } = await import('../projects.js');
        const local = localProjectPath(await projectWorkspace(projectId));
        if (!local) throw new Error(LOCAL_FOLDER_ONLY);
        folder = local;
      } else {
        folder = (await electron()).getPath('home');
      }
      if (!runtime.windows) return folder;
      const mapped = (await (await modules()).cliWslPath(folder)).trim();
      if (!mapped.startsWith('/')) throw new Error('Workspace could not be mapped to WSL');
      return mapped;
    },
    appVersion: async () => {
      try { return (await electron()).getVersion(); } catch { return '0'; }
    },
    openTerminal: async chat => (await modules()).cliEngineTerminal('codex', chat),
    onTerminalOpen: listener => {
      void modules().then(({ registerCliEngineOpenHook }) => registerCliEngineOpenHook('codex', session => listener(session.engineChat ?? null))).catch(() => undefined);
    },
    onShutdown: listener => {
      void electron().then(app => { app?.on?.('will-quit', listener); }).catch(() => undefined);
      void modules().then(({ registerCliModuleStopHook }) => registerCliModuleStopHook(id => { if (id === 'codex') listener(); })).catch(() => undefined);
    }
  };
}

// ---------------------------------------------------------------- connection

interface Connection {
  /** The route this server runs (router.ts); a thread belongs to the server it was started on. */
  route: AgentEngineRoute;
  peer: JsonRpcPeer;
  processes: CodexProcesses;
  version: string;
  warning: string | null;
  /** Threads this server has loaded (started or resumed) since it started. */
  loaded: Set<string>;
}

interface CodexTurn {
  sessionId: string;
  approvalMode: 'ask' | 'auto';
  permissions: CodexPermissionMode;
  workspace: string;
  extraWritableRoots: string[];
  allowNetwork: false;
  /** The turn runs through Claude Code Router (the CCR module restarts the router only when none does). */
  routed: boolean;
  /** The server the turn runs on: its approvals and interrupt go to that peer. */
  connection: Connection | null;
  threadId: string;
  appTurnId: string;
  codexTurnId: string | null;
  projector: TurnProjector;
  gate: ApprovalGate;
  bindings: Map<string, CodexApprovalBinding>;
  /** File changes each fileChange item announced, for its approval card. */
  files: Map<string, EngineFileChange[]>;
  /** In-progress MCP tool calls Codex announced (item/started), the structured proof behind an MCP confirmation. */
  mcpCalls: Map<string, McpCallItem>;
  stopping: boolean;
  stopTimer: NodeJS.Timeout | null;
  sawFatal: boolean;
  usageBase: number[] | null;
  done: Promise<TurnOutcome>;
  settle(outcome: TurnOutcome): void;
}

function codexPermissions(record: ChatRecord): CodexPermissionMode {
  return record.codexPermissions ?? (record.approval === 'auto' ? 'auto' : 'read-only');
}

function codexWritableRoots(turn: CodexTurn): string[] {
  return turn.permissions === 'full-access' ? [path.parse(turn.workspace).root] : [turn.workspace, ...turn.extraWritableRoots];
}

export interface CodexEngineOptions {
  host?: CodexHost;
  /** Where a turn is written; tests may record. Defaults to the session store. */
  sink?(sessionId: string): ProjectorSink;
  streamWriteMs?: number;
  /** Company/archive/clock facts for the automatic chatmarks_* MCP answer; defaults to the session store. */
  mcpAuto?: McpAutoEnv;
  /** Current durable Company ownership fence; Expanded permissions fail closed. */
  isCompanyOwned?(sessionId: string, conversationId: string): Promise<boolean>;
}

export interface CodexEngine extends AgentEngine {
  compact(sessionId: string): Promise<{ turnId: string }>;
  /** Kills the app-server and our client; running turns fail. */
  shutdown(): void;
  /** A running turn's settled outcome, for tests and callers that wait. */
  turnDone(sessionId: string): Promise<TurnOutcome> | null;
}

/** The session store's view of the Empresa project, archived chats and the durable nudge ledger. */
function defaultMcpAutoEnv(): McpAutoEnv {
  const live = async (sessionId: string) => {
    const session = await getSession(sessionId);
    return session && session.endedAt === null && session.archivedAt === undefined ? session : null;
  };
  return {
    async isCompanyChat(sessionId) {
      const session = await live(sessionId);
      return !!session?.projectId && (await import('../company-project.js')).isCompanyProjectId(session.projectId);
    },
    async isEligibleTarget(targetSessionId) {
      const session = await live(targetSessionId);
      return !!session?.projectId && !!session.conversationId && (await import('../company-project.js')).isCompanyProjectId(session.projectId);
    },
    async isCompanyProject(projectId) { return (await import('../company-project.js')).isCompanyProjectId(projectId); },
    now: () => Date.now(),
    ...durableNudgeStore
  };
}

export function createCodexEngine(options: CodexEngineOptions = {}): CodexEngine {
  const host = options.host ?? defaultCodexHost();
  const sinkFor = options.sink ?? storeProjectorSink;
  const isCompanyOwned = options.isCompanyOwned ?? isCompanyOwnedCodexChat;
  /** One shared server per route (router.ts), each with its own models. */
  interface RouteState {
    connecting: Promise<Connection> | null;
    current: Connection | null;
    modelsCache: { at: number; rows: Array<ApiChatModel & { isDefault: boolean }> } | null;
    lastSocket: string | null;
  }
  const routes = new Map<AgentEngineRoute, RouteState>(AGENT_ENGINE_ROUTES.map(route => [route, { connecting: null, current: null, modelsCache: null, lastSocket: null }]));
  const stateOf = (route: AgentEngineRoute): RouteState => routes.get(route)!;
  let statusCache: { at: number; value: { available: boolean; detail: string; router: boolean }; unavailable: string | null } | null = null;
  let recovery: Promise<void> | null = null;
  const running = new Map<string, CodexTurn>();
  // Process-lifetime, per-chat grants. Never restored from saved sessions.
  const prefixGrants = new Map<string, { sessionId: string; prefixes: Set<string> }>();
  codexRunningProbe = () => running.size > 0;
  const byThread = new Map<string, CodexTurn>();

  let shutdownHooked = false;
  let terminalHooked = false;

  const routing = (): CodexRouterDetection => {
    try { return host.routing?.() ?? { detected: false, provider: null, directOverrides: [] }; } catch { return { detected: false, provider: null, directOverrides: [] }; }
  };
  /** The server a route runs on now: without a usable router both routes are the same server. */
  const serverRoute = (route: AgentEngineRoute): AgentEngineRoute => effectiveRoute(route, routing());
  /**
   * The server a route's threads belong to: with a router configured (even one that is not
   * answering now) `router` threads carry CCR's provider and never move to the direct server.
   */
  const homeRoute = (route: AgentEngineRoute): AgentEngineRoute => routing().detected ? route : 'direct';
  /** A chat stored on `router` while the router is configured but unavailable: Codex cannot fall back (its thread keeps CCR's provider). */
  const routerRefusal = (route: AgentEngineRoute): string | null => {
    const detection = routing();
    return route === 'router' && detection.detected && detection.unavailable
      ? `${ROUTER_UNAVAILABLE_TEXT[detection.unavailable]} Or switch this chat to "CLI account (direct)"; Codex then starts a new thread.` : null;
  };
  registerRoutedTurnProbe(() => [...running.values()].some(turn => turn.routed));

  function shutdown(): void {
    prefixGrants.clear();
    statusCache = null;
    for (const state of routes.values()) {
      const connection = state.current;
      state.current = null;
      state.connecting = null;
      if (!connection) continue;
      connection.peer.close(new Error(CODEX_SERVER_STOPPED));
      killProcesses(connection.processes);
    }
  }

  function killProcesses(processes: CodexProcesses): void {
    for (const child of [processes.client, processes.server]) {
      if (!child || child.exitCode !== null || child.signalCode !== null) continue;
      terminateCodexChild(child);
      const timer = setTimeout(() => { try { if (child.exitCode === null && !(child as ChildProcess & { codexDetached?: boolean }).codexDetached) child.kill('SIGKILL'); } catch { /* gone */ } }, 2_000);
      timer.unref?.();
    }
  }

  function lost(connection: Connection, reason: Error): void {
    const state = stateOf(connection.route);
    if (state.current === connection) { state.current = null; state.connecting = null; statusCache = null; }
    killProcesses(connection.processes);
    if (reason.message !== CODEX_SERVER_STOPPED) logWarn(`Codex app-server connection closed: ${reason.message.slice(0, 200)}`);
    for (const turn of [...running.values()]) {
      // Only the turns of that server; the other route's server keeps running its own.
      if (turn.connection && turn.connection !== connection) continue;
      void turn.projector.apply({ type: 'error', message: CODEX_SERVER_STOPPED, fatal: true });
      void finish(turn, 'failed');
    }
  }

  async function runtimeOrThrow(): Promise<CodexRuntime> {
    const resolved = await host.runtime();
    if (!resolved.ok) throw new Error(resolved.detail);
    return resolved.runtime;
  }

  function connection(route: AgentEngineRoute = DEFAULT_AGENT_ENGINE_ROUTE): Promise<Connection> {
    const server = serverRoute(route);
    const state = stateOf(server);
    if (state.current && !state.current.peer.closed) return Promise.resolve(state.current);
    state.connecting ??= (async () => {
      if (!shutdownHooked) { shutdownHooked = true; host.onShutdown?.(() => shutdown()); }
      const runtime = await runtimeOrThrow();
      const version = checkCodexVersion(await host.run(runtime, ['--version']).catch(() => null));
      if (!version.ok) throw new Error(version.detail);
      const processes = await host.open(runtime, server);
      let stderr = '';
      const peerHolder: { peer?: JsonRpcPeer } = {};
      const holder: { connection?: Connection } = {};
      for (const child of [processes.client, processes.server]) {
        child?.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL_CHARS); });
        child?.on('exit', code => {
          logInfo(`Codex ${child === processes.server ? 'app-server' : 'client'} exited (${code ?? 'signal'})`);
          peerHolder.peer?.close(new Error(CODEX_SERVER_STOPPED));
        });
        child?.on('error', () => peerHolder.peer?.close(new Error(CODEX_SERVER_STOPPED)));
      }
      const failed = (error: unknown): Error => {
        const tail = redactCredentialText(stderr).trim().split('\n').pop()?.slice(0, 200);
        peerHolder.peer?.close(new Error(CODEX_SERVER_STOPPED));
        killProcesses(processes);
        return new Error(`Codex app-server did not start: ${(error as Error).message}${tail ? ` (${tail})` : ''}`);
      };
      let socket: WebSocket;
      try {
        // The socket speaks WebSocket (codex-cli 0.163); the proxy carries the upgrade and frames.
        socket = await connectWebSocket(processes.client.stdout!, processes.client.stdin!, { timeoutMs: 20_000 });
      } catch (error) {
        throw failed(error);
      }
      const peer = new JsonRpcPeer({
        socket,
        onNotification: (method, params) => onNotification(method, params),
        onRequest: (id, method, params) => onRequest(peer, id, method, params),
        onClose: reason => { if (holder.connection) lost(holder.connection, reason); else killProcesses(processes); }
      });
      peerHolder.peer = peer;
      const connection: Connection = { route: server, peer, processes, version: version.version, warning: version.warning, loaded: new Set() };
      holder.connection = connection;
      try {
        await peer.request('initialize', codexInitializeParams(await host.appVersion()), { timeoutMs: 20_000 });
        peer.notify('initialized');
      } catch (error) {
        throw failed(error);
      }
      state.current = connection;
      state.lastSocket = processes.socket;
      return connection;
    })().finally(() => { state.connecting = null; });
    return state.connecting;
  }

  // ---------------------------------------------------------------- server messages

  function turnFor(params: unknown): CodexTurn | null {
    const value = params as { threadId?: unknown; turnId?: unknown; turn?: { id?: unknown } };
    const turn = typeof value?.threadId === 'string' ? byThread.get(value.threadId) : undefined;
    if (!turn) return null;
    const turnId = typeof value.turnId === 'string' ? value.turnId : typeof value.turn?.id === 'string' ? value.turn.id : null;
    // A turn of the same thread started elsewhere (the TUI) is not this chat's.
    if (turnId && turn.codexTurnId && turnId !== turn.codexTurnId) return null;
    return turn;
  }

  function apply(turn: CodexTurn, events: EngineEvent[]): void {
    for (const event of events) void turn.projector.apply(event).catch(error => logWarn(`Codex chat ${turn.sessionId}: ${(error as Error).message}`));
  }

  function onNotification(method: string, params: unknown): void {
    const turn = turnFor(params);
    if (!turn) return;
    const value = params as Record<string, unknown>;
    switch (method) {
      case 'turn/started': {
        const id = (value.turn as { id?: unknown })?.id;
        if (!turn.codexTurnId && typeof id === 'string') { turn.codexTurnId = id; if (turn.stopping) interrupt(turn); }
        return;
      }
      case 'item/started': {
        const item = value.item as Record<string, unknown>;
        if (item?.type === 'fileChange' && typeof item.id === 'string') turn.files.set(item.id, codexFileChanges(item.changes));
        // Chat Marks: attributes a Brain save on the shared app-server to this chat.
        if (item?.type === 'mcpToolCall' && typeof item.id === 'string' && typeof item.server === 'string' && typeof item.tool === 'string' &&
            (item.status === undefined || item.status === 'inProgress') && turn.mcpCalls.size < 64) {
          turn.mcpCalls.set(item.id, { server: item.server, tool: item.tool, arguments: item.arguments });
        }
        if (item?.type === 'mcpToolCall') noteBrainEngineToolCall('codex', turn.sessionId, `${item.server}/${item.tool}`, item.arguments);
        apply(turn, item ? codexItemStarted(item) : []);
        return;
      }
      case 'item/fileChange/patchUpdated':
        if (typeof value.itemId === 'string') turn.files.set(value.itemId, codexFileChanges(value.changes));
        return;
      case 'item/completed': {
        const item = value.item as Record<string, unknown>;
        if (item?.type === 'mcpToolCall' && typeof item.id === 'string') turn.mcpCalls.delete(item.id);
        apply(turn, item ? codexItemCompleted(item) : []);
        return;
      }
      case 'item/agentMessage/delta':
        if (typeof value.delta === 'string') apply(turn, [{ type: 'text_delta', delta: value.delta }]);
        return;
      case 'item/commandExecution/outputDelta':
        if (typeof value.itemId === 'string' && typeof value.delta === 'string') apply(turn, [{ type: 'tool_output', toolId: value.itemId, chunk: value.delta }]);
        return;
      case 'thread/tokenUsage/updated': {
        const usage = value.tokenUsage as { total?: Record<string, unknown>; last?: Record<string, unknown> } | undefined;
        const pick = (row: Record<string, unknown> | undefined): number[] =>
          ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningOutputTokens'].map(key => Number(row?.[key]) || 0);
        const total = pick(usage?.total), last = pick(usage?.last);
        // The thread's totals before this turn: the first update's total minus its own request.
        turn.usageBase ??= total.map((value, index) => Math.max(0, value - last[index]!));
        const [input, output, cached, reasoning] = total.map((value, index) => Math.max(0, value - turn.usageBase![index]!));
        apply(turn, [{ type: 'usage', inputTokens: input, outputTokens: output, cachedInputTokens: cached, reasoningTokens: reasoning }]);
        return;
      }
      case 'error': {
        const error = value.error as { message?: unknown } | undefined;
        const message = typeof error?.message === 'string' ? error.message.slice(0, 2_000) : 'Codex reported an error';
        if (value.willRetry === true) apply(turn, [{ type: 'error', message: `Codex is retrying: ${message}` }]);
        else { turn.sawFatal = true; apply(turn, [{ type: 'error', message, fatal: true }]); }
        return;
      }
      case 'serverRequest/resolved': {
        const id = value.requestId;
        if (typeof id !== 'string' && typeof id !== 'number') return;
        const key = codexRequestKey(id);
        // Answered elsewhere (the TUI) or withdrawn: the card goes and nothing is sent.
        if (turn.bindings.delete(key)) apply(turn, [{ type: 'approval_resolved', requestId: key }]);
        return;
      }
      case 'turn/completed': {
        const done = value.turn as { status?: unknown; error?: { message?: unknown } | null } | undefined;
        const message = typeof done?.error?.message === 'string' ? done.error.message.slice(0, 2_000) : null;
        if (message && !turn.sawFatal) apply(turn, [{ type: 'error', message, fatal: true }]);
        void finish(turn, codexTurnOutcome(done?.status, turn.stopping), message ?? undefined);
        return;
      }
      default:
    }
  }

  const mcpAuto = createCodexMcpAutoPolicy(options.mcpAuto ?? defaultMcpAutoEnv());

  /** Codex's MCP tool confirmation: our own chatmarks_* tools in a Company chat are answered once, here. */
  function onMcpElicitation(peer: JsonRpcPeer, id: JsonRpcId, params: unknown): void {
    const refuse = () => safe(() => peer.respondError(id, -32601, `Chat Marks does not handle ${CODEX_MCP_ELICITATION_METHOD}`));
    const turn = turnFor(params);
    const request = turn ? parseMcpToolElicitation(params, turn.mcpCalls.values()) : null;
    // Full identity: this thread AND this exact running Codex turn (turnFor tolerates a missing turnId).
    if (!request || !turn || turn.threadId !== request.threadId || !turn.codexTurnId || turn.codexTurnId !== request.turnId || turn.stopping) { refuse(); return; }
    void mcpAuto.decide(turn.sessionId, request).then(decision => {
      if (decision.action === 'pass') { refuse(); return; }
      // The turn must be the same live one that asked.
      if (peer.closed || running.get(turn.sessionId) !== turn || turn.connection?.peer !== peer || turn.stopping) return;
      if (decision.action === 'accept') logInfo(`Codex chat ${turn.sessionId}: automatic MCP approval ${request.tool}`);
      else logInfo(`Codex chat ${turn.sessionId}: automatic MCP decline ${request.tool}: ${decision.reason}`);
      safe(() => peer.respond(id, { action: decision.action, content: null }));
    }).catch(error => { logWarn(`Codex chat ${turn.sessionId}: MCP approval failed: ${(error as Error).message}`); refuse(); });
  }

  function onRequest(peer: JsonRpcPeer, id: JsonRpcId, method: string, params: unknown): void {
    if (method === CODEX_MCP_ELICITATION_METHOD) { onMcpElicitation(peer, id, params); return; }
    if ((CODEX_LEGACY_APPROVAL_METHODS as readonly string[]).includes(method)) { safe(() => peer.respond(id, CODEX_LEGACY_DENIAL)); return; }
    if (!(CODEX_APPROVAL_METHODS as readonly string[]).includes(method)) {
      safe(() => peer.respondError(id, -32601, `Chat Marks does not handle ${method.slice(0, 100)}`));
      return;
    }
    const turn = turnFor(params);
    // An approval for a turn this app did not start (one typed in the TUI) is left to the TUI.
    if (!turn) return;
    const itemId = (params as { itemId?: unknown })?.itemId;
    const binding = codexApprovalBinding(id, method as CodexApprovalMethod, params, typeof itemId === 'string' ? turn.files.get(itemId) : undefined);
    if (!binding) { safe(() => peer.respond(id, { decision: 'decline' })); return; }
    if (turn.stopping) { safe(() => peer.respond(id, { decision: 'cancel' })); return; }
    const key = codexRequestKey(id);
    turn.bindings.set(key, binding);
    void turn.projector.apply({
      type: 'approval_requested', requestId: key, toolId: binding.itemId, kind: binding.kind, tool: binding.tool,
      summary: `${binding.summary}\n${codexApprovalWhy(binding, codexWritableRoots(turn), turn.permissions === 'full-access')}`,
      files: binding.files, action: binding.action
    }).then(() => {
    // The projector binds the native request to a single ApprovalGate. Defer
    // until its pending entry exists, then recheck all identities after the await.
    const prefix = codexSessionCommandPrefix(binding, codexWritableRoots(turn));
    const sessionGrant = prefixGrants.get(turn.sessionId);
    if (((turn.approvalMode === 'auto' && codexRoutineApproval(binding, codexWritableRoots(turn))) ||
        (prefix && sessionGrant?.sessionId === turn.sessionId && sessionGrant.prefixes.has(prefix))) &&
        turn.codexTurnId === binding.turnId &&
        turn.threadId === binding.threadId && turn.connection?.peer === peer &&
        !turn.stopping) {
        if (turn.stopping || running.get(turn.sessionId) !== turn ||
            byThread.get(turn.threadId) !== turn || turn.connection?.peer !== peer ||
            peer.closed || turn.codexTurnId !== binding.turnId ||
            turn.bindings.get(key) !== binding) return;
        const pending = turn.gate.view();
        if (!pending || pending.toolCallId !== binding.itemId ||
            turn.gate.engineRequestOf(pending.approvalId) !== key) return;
        if (pending.suspicious) {
          logInfo(`Codex chat ${turn.sessionId}: suspicious approval held for originating chat`);
          return;
        }
        // A revocation that arrived during projection cannot be bypassed.
        const currentGrant = prefixGrants.get(turn.sessionId);
        if (turn.approvalMode !== 'auto' &&
            (!prefix || currentGrant?.sessionId !== turn.sessionId || !currentGrant.prefixes.has(prefix))) return;
        if (turn.approvalMode !== 'auto') logInfo(`Codex chat ${turn.sessionId}: session-prefix automatic approval ${prefix}`);
        // The Gate, not the transport, settles the exact pending item once.
        turn.gate.answer(pending.approvalId, 'approve');
    }
    }).catch(error => logWarn(`Codex chat ${turn.sessionId}: approval dispatch failed: ${(error as Error).message}`));
  }

  /** The gate's answer for one bound request: exactly that JSON-RPC id, once. */
  function answer(turn: CodexTurn, key: string, outcome: ApprovalOutcome): void {
    const binding = turn.bindings.get(key);
    if (!binding) return;
    const decision = codexApprovalDecision(outcome);
    if (!decision) return;
    turn.bindings.delete(key);
    const peer = turn.connection?.peer;
    if (peer && !peer.closed) safe(() => peer.respond(binding.rpcId, { decision }));
  }

  function interrupt(turn: CodexTurn): void {
    const peer = turn.connection?.peer;
    if (!peer || !turn.codexTurnId) return;
    void peer.request('turn/interrupt', { threadId: turn.threadId, turnId: turn.codexTurnId }, { timeoutMs: 10_000 })
      .catch(error => logWarn(`Codex chat ${turn.sessionId}: interrupt failed: ${(error as Error).message}`));
  }

  async function finish(turn: CodexTurn, outcome: TurnOutcome, detail?: string): Promise<void> {
    if (running.get(turn.sessionId) === turn) running.delete(turn.sessionId);
    if (byThread.get(turn.threadId) === turn) byThread.delete(turn.threadId);
    if (turn.stopTimer) clearTimeout(turn.stopTimer);
    const ended = await turn.projector.finish(outcome, detail).catch(error => {
      logWarn(`Codex chat ${turn.sessionId}: turn not closed: ${(error as Error).message}`);
      return outcome;
    });
    turn.settle(ended);
  }

  // ---------------------------------------------------------------- chats

  async function codexSession(sessionId: string): Promise<{ id: string; conversationId: string; projectId: string | null; record: ChatRecord }> {
    const session = await getSession(sessionId);
    if (!session || !isApiConversationId(session.conversationId)) throw new Error('This is not an API chat');
    const record = await storedChatRecord(session.id);
    if (!record || engineOf(record) !== 'codex') throw new Error('This chat runs on another engine');
    return { id: session.id, conversationId: session.conversationId, projectId: session.projectId ?? null, record };
  }

  /** The grant pins the original canonical path, not merely a root label that
   * could be rebound later. Missing, remote, changed or invalid folders fail closed. */
  async function validatedExtraRoots(roots: NonNullable<ChatRecord['codexExtraWritableRoots']>): Promise<string[]> {
    const approved = getConfig().roots;
    const paths: string[] = [];
    for (const granted of roots) {
      const root = approved.find(row => row.name === granted.name && !row.remote);
      if (!root) throw new Error(`Codex writable root ${granted.name} is no longer approved`);
      const real = await fs.realpath(root.path).catch(() => null);
      if (!real || real !== granted.path || !(await fs.stat(real).catch(() => null))?.isDirectory())
        throw new Error(`Codex writable root ${granted.name} changed or is unavailable`);
      if (!paths.includes(real)) paths.push(real);
    }
    return paths;
  }
  async function configuredExtraRootGrants(): Promise<NonNullable<ChatRecord['codexExtraWritableRoots']>> {
    const grants: NonNullable<ChatRecord['codexExtraWritableRoots']> = [];
    for (const root of getConfig().roots) {
      if (root.remote) continue;
      const real = await fs.realpath(root.path).catch(() => null);
      if (!real || !(await fs.stat(real).catch(() => null))?.isDirectory())
        throw new Error(`Codex writable root ${root.name} changed or is unavailable`);
      grants.push({ name: root.name, path: real });
    }
    return grants;
  }

  async function view(sessionId: string): Promise<ApiChatView> {
    await refreshRouterAvailability();
    const session = await codexSession(sessionId);
    const turn = running.get(session.id);
    const pending = turn?.gate.view() ?? null;
    const pendingBinding = pending ? turn?.bindings.get(turn.gate.engineRequestOf(pending.approvalId) ?? '') : undefined;
    const pendingPrefix = pendingBinding && turn
      ? codexSessionCommandPrefix(pendingBinding, codexWritableRoots(turn)) : null;
    const detection = routing();
    const proxy = detection.localProxy;
    const proxyDown = !!proxy && !(await localProxyAnswers(proxy));
    return {
      sessionId: session.id, conversationId: session.conversationId, engine: 'codex', model: session.record.model,
      effort: session.record.effort, running: !!turn, approval: session.record.approval ?? 'ask', codexPermissions: codexPermissions(session.record),
      pending: pending && pendingPrefix ? { ...pending, codexPrefix: pendingPrefix } : pending,
      codexApprovedPrefixes: prefixGrants.get(session.id)?.sessionId === session.id
        ? [...prefixGrants.get(session.id)!.prefixes] : [],
      route: routeOf(session.record), ...chatRoutes(routeOf(session.record), detection),
      ...(proxy && proxyDown ? { localProxyDown: `${proxy.host.includes(':') ? `[${proxy.host}]` : proxy.host}:${proxy.port}` } : {})
    };
  }

  async function startThread(connection: Connection, input: { model: string | null; cwd: string; approval: ChatRecord['approval']; permissions: CodexPermissionMode }): Promise<string> {
    const started = await connection.peer.request<{ thread?: { id?: unknown } }>('thread/start',
      codexThreadStartParams({ model: input.model, cwd: input.cwd, approval: input.approval ?? 'ask', permissions: input.permissions }), { timeoutMs: 30_000 });
    const threadId = started?.thread?.id;
    if (typeof threadId !== 'string' || !threadId || threadId.length > 200) throw new Error('Codex did not start a thread');
    connection.loaded.add(threadId);
    return threadId;
  }

  /** `model/list` of the route's own server: the router's models, or the account's (direct). */
  async function models(query: EngineModelQuery): Promise<{ models: ApiChatModel[]; total: number }> {
    const state = stateOf(serverRoute(query.route ?? DEFAULT_AGENT_ENGINE_ROUTE));
    if (query.refresh || !state.modelsCache || Date.now() - state.modelsCache.at > MODELS_TTL_MS) {
      const connection = await connection_(query.route ?? DEFAULT_AGENT_ENGINE_ROUTE);
      const rows: Array<ApiChatModel & { isDefault: boolean }> = [];
      let cursor: string | null = null;
      for (let page = 0; page < 5; page++) {
        const listed: { data?: unknown; nextCursor?: unknown } = await connection.peer.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) }, { timeoutMs: 20_000 });
        for (const entry of Array.isArray(listed?.data) ? listed.data : []) {
          const row = codexModelRow(entry);
          if (row && !rows.some(existing => existing.id === row.id)) rows.push(row);
        }
        cursor = typeof listed?.nextCursor === 'string' && listed.nextCursor ? listed.nextCursor : null;
        if (!cursor) break;
      }
      state.modelsCache = { at: Date.now(), rows };
    }
    if (query.modality && query.modality !== 'chat') return { models: [], total: 0 };
    const needle = query.query?.trim().toLowerCase() ?? '';
    const matched = state.modelsCache.rows.filter(row => !needle || row.id.toLowerCase().includes(needle) || row.label?.toLowerCase().includes(needle));
    const offset = query.offset ?? 0;
    const limit = query.limit ?? 50;
    return { models: matched.slice(offset, offset + limit).map(({ isDefault: _default, ...row }) => { void _default; return { ...row, efforts: [...(row.efforts ?? [])] }; }), total: matched.length };
  }
  const connection_ = connection;

  /**
   * The direct server's account decides (the CLI's own login). With a Claude Code Router detected
   * the engine stays available without one (its chats can use the router route) and says so.
   */
  async function status(): Promise<{ available: boolean; detail: string; router: boolean }> {
    await refreshRouterAvailability();
    const detection = routing();
    // A cached answer is reused only while the router's availability is what it said.
    if (statusCache && Date.now() - statusCache.at < STATUS_TTL_MS && statusCache.unavailable === (detection.unavailable ?? null)) return statusCache.value;
    const router = routerUsable(detection);
    const routerNote = detection.detected && detection.unavailable ? ` · ${ROUTER_UNAVAILABLE_TEXT[detection.unavailable]}` : '';
    const value = await (async () => {
      const resolved = await host.runtime();
      if (!resolved.ok) return { available: false, detail: resolved.detail, router };
      const version = checkCodexVersion(await host.run(resolved.runtime, ['--version']).catch(() => null));
      if (!version.ok) return { available: false, detail: version.detail, router };
      const tail = `${router ? ` · ${ROUTER_LABEL} detected` : routerNote}${version.warning ? ` · ${version.warning}` : ''}`;
      try {
        const connection = await connection_('direct');
        const account = await connection.peer.request<{ account?: { type?: unknown } | null; requiresOpenaiAuth?: unknown }>('account/read', { refreshToken: false }, { timeoutMs: 15_000 });
        if (!account?.account && account?.requiresOpenaiAuth !== false) {
          return router ? { available: true, detail: `Codex ${version.version} · direct: not signed in${tail}`, router } : { available: false, detail: `${CODEX_NOT_SIGNED_IN}${routerNote}`, router };
        }
        const kind = typeof account.account?.type === 'string' ? account.account.type : 'provider';
        return { available: true, detail: `Codex ${version.version} · ${router ? 'direct: ' : ''}${kind}${tail}`, router };
      } catch (error) {
        return { available: false, detail: (error as Error).message.slice(0, 200), router };
      }
    })();
    statusCache = { at: Date.now(), value, unavailable: detection.unavailable ?? null };
    return value;
  }

  async function create(input: EngineCreateOptions): Promise<ApiChatView> {
    await recover();
    await refreshRouterAvailability();
    const route = z.enum(AGENT_ENGINE_ROUTES).parse(input.route ?? DEFAULT_AGENT_ENGINE_ROUTE);
    const refused = routerRefusal(route);
    if (refused) throw new Error(refused);
    const runtime = await runtimeOrThrow();
    const cwd = await host.workspace(input.projectId, runtime);
    const connection = await connection_(route);
    let model = input.model ? modelId.parse(input.model) : null;
    // The route's own default: the router's model through the router, the account's directly.
    if (!model) model = (await models({ limit: 200, route }).then(() => stateOf(serverRoute(route)).modelsCache?.rows.find(row => row.isDefault)?.id ?? null).catch(() => null));
    const threadId = await startThread(connection, { model, cwd, approval: 'ask', permissions: 'read-only' });
    const summary = await createSession({ ...(input.sessionId ? { reservedId: input.sessionId } : {}), title: `New ${LABEL} chat`, titleSource: 'fallback', conversationId: `${API_CONVERSATION_PREFIX}${randomUUID()}` });
    if (input.projectId) await bindSessionProject(summary.id, input.projectId);
    await updateChatRecord(summary.id, () => ({ engine: 'codex', backendSessionId: threadId, model, effort: null, approval: 'ask', codexPermissions: 'read-only', route }));
    notifyChanged(summary.id);
    return view(summary.id);
  }

  /** The chat's thread, loaded in this server: resumed after a restart, started when it never ran. */
  async function threadOf(connection: Connection, session: Awaited<ReturnType<typeof codexSession>>, cwd: string): Promise<string> {
    const approval = session.record.approval ?? 'ask';
    const permissions = codexPermissions(session.record);
    const known = session.record.backendSessionId;
    if (known && connection.loaded.has(known)) return known;
    if (known) {
      try {
        await connection.peer.request('thread/resume', codexThreadResumeParams({ threadId: known, cwd, approval, permissions }), { timeoutMs: 30_000 });
        connection.loaded.add(known);
        return known;
      } catch (error) {
        // Codex writes a thread to disk with its first turn: a chat that never ran starts a new one.
        const ran = (await readEvents(session.id, { kinds: ['turn_start'] })).length > 0;
        if (ran) throw new Error(`The Codex thread of this chat could not be resumed: ${(error as Error).message}`);
      }
    }
    const threadId = await startThread(connection, { model: session.record.model, cwd, approval, permissions });
    await updateChatRecord(session.id, current => current ? { ...current, backendSessionId: threadId } : current);
    return threadId;
  }

  async function send(sessionId: string, text: string, mode: 'turn' | 'compact' = 'turn'): Promise<{ turnId: string }> {
    await recover();
    if (!text.trim() || text.length > MAX_INPUT_CHARS) throw new Error('Write a message of up to 100,000 characters');
    const session = await codexSession(sessionId);
    if (running.has(session.id)) throw new Error('This chat is still answering');
    await refreshRouterAvailability();
    const refused = routerRefusal(routeOf(session.record));
    if (refused) {
      const failed = new TurnProjector({
        engine: 'codex', conversationId: session.conversationId, turnId: `api-${randomUUID()}`,
        sink: sinkFor(session.id),
        approvals: { gate: new ApprovalGate(() => notifyChanged(session.id)), answer: () => undefined }
      });
      await failed.start(text);
      await failed.apply({ type: 'error', message: refused, fatal: true });
      await failed.finish('failed');
      throw new Error(refused);
    }
    const appTurnId = `api-${randomUUID()}`;
    let settle!: (outcome: TurnOutcome) => void;
    const done = new Promise<TurnOutcome>(resolve => { settle = resolve; });
    const gate = new ApprovalGate(() => {
      notifyChanged(session.id);
      cliApprovalGateChanged(session.id, 'codex', gate);
    });
    const holder: { turn?: CodexTurn } = {};
    const projector = new TurnProjector({
      engine: 'codex', conversationId: session.conversationId, turnId: appTurnId, sink: sinkFor(session.id),
      approvals: { gate, answer: (key, outcome) => { if (holder.turn) answer(holder.turn, key, outcome); } },
      ...(options.streamWriteMs !== undefined ? { streamWriteMs: options.streamWriteMs } : {})
    });
    const placeholder: CodexTurn = {
      sessionId: session.id, approvalMode: 'ask', permissions: codexPermissions(session.record), workspace: '', extraWritableRoots: [], allowNetwork: false, routed: serverRoute(routeOf(session.record)) === 'router', connection: null, threadId: '', appTurnId, codexTurnId: null, projector, gate, bindings: new Map(), files: new Map(), mcpCalls: new Map(),
      stopping: false, stopTimer: null, sawFatal: false, usageBase: null, done, settle
    };
    holder.turn = placeholder;
    // Claimed with no await before it: one turn per chat.
    running.set(session.id, placeholder);
    let started = false;
    try {
      const runtime = await runtimeOrThrow();
      const cwd = await host.workspace(session.projectId, runtime);
      placeholder.workspace = cwd;
      const connection = await connection_(routeOf(session.record));
      placeholder.connection = connection;
      const threadId = await threadOf(connection, session, cwd);
      placeholder.threadId = threadId;
      if (byThread.has(threadId)) throw new Error('This chat is still answering');
      byThread.set(threadId, placeholder);
      let record = (await storedChatRecord(session.id)) ?? session.record;
      if (codexPermissions(record) === 'full-access' && await isCompanyOwned(session.id, session.conversationId)) {
        // Revoke persisted expansion before constructing turn/start. Every turn rechecks the
        // durable Company binding, so a chat that later becomes Company-owned returns to Read Only.
        await updateChatRecord(session.id, current => current ? { ...current, codexPermissions: 'read-only', approval: 'ask' } : current);
        record = { ...record, codexPermissions: 'read-only', approval: 'ask' };
      }
      placeholder.permissions = codexPermissions(record);
      placeholder.approvalMode = record.approval ?? 'ask';
      const initialRootGrants = await configuredExtraRootGrants();
      placeholder.extraWritableRoots = await validatedExtraRoots(initialRootGrants);
      const model = record.model;
      // Load the route's list first: right after a restart the cache is empty, and without the row no effort
      // is sent, so Codex falls back to config.toml's model_reasoning_effort (e.g. "none", which gpt-6.1-sol rejects).
      const rows = await models({ limit: 200, route: routeOf(session.record) })
        .then(() => stateOf(connection.route).modelsCache?.rows ?? [], () => stateOf(connection.route).modelsCache?.rows ?? []);
      const row = rows.find(candidate => candidate.id === model) ?? (model ? undefined : rows.find(candidate => candidate.isDefault));
      await projector.start(text);
      started = true;
      if (routeOf(session.record) === 'direct') {
        const account = await connection.peer.request<{ account?: unknown; requiresOpenaiAuth?: unknown }>(
          'account/read', { refreshToken: false }, { timeoutMs: 15_000 });
        if (!account.account && account.requiresOpenaiAuth !== false) {
          throw new Error(CODEX_NOT_SIGNED_IN);
        }
      }
      if (placeholder.stopping) { await finish(placeholder, 'stopped'); return { turnId: appTurnId }; }
      // Codex app-server has no tested per-thread Chat Marks instruction field in this adapter.
      // Include the identity once in the first turn; the displayed question stays user-authored.
      const marks = (await readEvents(session.id, { kinds: ['turn_start'] })).length <= 1 ? currentMarksSystemPrompt('codex') : '';
      // No config edit may silently retarget an approved named root while
      // account/model queries were pending.
      const finalRootGrants = await configuredExtraRootGrants();
      const finalRoots = await validatedExtraRoots(finalRootGrants);
      if (JSON.stringify(finalRootGrants) !== JSON.stringify(initialRootGrants) ||
          finalRoots.length !== placeholder.extraWritableRoots.length ||
          finalRoots.some((root, index) => root !== placeholder.extraWritableRoots[index]))
        throw new Error('Codex writable folders changed during turn setup');
      if (placeholder.stopping) { await finish(placeholder, 'stopped'); return { turnId: appTurnId }; }
      if (mode === 'compact') {
        // Slash command /compact: Codex's own `thread/compact/start` (no model prompt, no tools, no
        // approvals). The thread's notifications end the turn; the timer only closes a silent one.
        const timer = setTimeout(() => { void finish(placeholder, 'failed', 'Codex did not confirm the compaction in time'); }, COMPACT_CONFIRM_MS);
        timer.unref?.();
        void placeholder.done.finally(() => clearTimeout(timer));
        void connection.peer.request('thread/compact/start', { threadId }, { timeoutMs: 60_000 }).catch(async (error: Error) => {
          if (projector.ended) return;
          placeholder.sawFatal = true;
          await projector.apply({ type: 'error', message: `Codex did not start the compaction: ${error.message.slice(0, 500)}`, fatal: true });
          await finish(placeholder, 'failed');
        });
        return { turnId: appTurnId };
      }
      // Company ownership may change while model/account/root checks are awaiting I/O.
      if (codexPermissions(record) === 'full-access' && await isCompanyOwned(session.id, session.conversationId)) {
        await updateChatRecord(session.id, current => current ? { ...current, codexPermissions: 'read-only', approval: 'ask' } : current);
        record = { ...record, codexPermissions: 'read-only', approval: 'ask' };
        placeholder.permissions = 'read-only';
        placeholder.approvalMode = 'ask';
      }
      const params = codexTurnStartParams({ threadId, text: marks ? `${marks}\n\n${text}` : text, model, effort: codexEffort(record.effort, row), cwd, approval: record.approval ?? 'ask',
        extraWritableRoots: placeholder.extraWritableRoots, allowNetwork: false, permissions: placeholder.permissions });
      void connection.peer.request<{ turn?: { id?: unknown } }>('turn/start', params, { timeoutMs: 60_000 }).then(response => {
        const id = response?.turn?.id;
        if (!placeholder.codexTurnId && typeof id === 'string') {
          placeholder.codexTurnId = id;
          if (placeholder.stopping) interrupt(placeholder);
        }
      }, async (error: Error) => {
        if (projector.ended) return;
        placeholder.sawFatal = true;
        await projector.apply({ type: 'error', message: `Codex did not start the turn: ${error.message.slice(0, 500)}`, fatal: true });
        await finish(placeholder, 'failed');
      });
      return { turnId: appTurnId };
    } catch (error) {
      if (started) {
        await projector.apply({ type: 'error', message: (error as Error).message.slice(0, 500), fatal: true }).catch(() => undefined);
        await finish(placeholder, 'failed');
      } else {
        if (running.get(session.id) === placeholder) running.delete(session.id);
        if (byThread.get(placeholder.threadId) === placeholder) byThread.delete(placeholder.threadId);
        settle('failed');
      }
      throw error;
    }
  }

  async function stop(sessionId: string): Promise<boolean> {
    const turn = running.get(sessionId);
    if (!turn) { await codexSession(sessionId); return false; }
    if (turn.stopping) return true;
    turn.stopping = true;
    // Every pending approval answers `cancel`; a later request is cancelled as it arrives.
    turn.gate.stop();
    interrupt(turn);
    turn.stopTimer = setTimeout(() => { void finish(turn, 'stopped', 'Codex did not confirm the stop in time'); }, STOP_CONFIRM_MS);
    turn.stopTimer.unref?.();
    notifyChanged(sessionId);
    return true;
  }

  /**
   * A route change between turns moves the chat to the other route's server. A Codex thread keeps
   * the provider it was started with (`Thread.modelProvider`) and its history holds that
   * provider's items, so it does not move across providers: the chat forgets its thread and the
   * next send starts a new one there (the renderer says so; the chat's own history stays).
   */
  async function setChatSettings(sessionId: string, patch: { model?: string; effort?: ChatRecord['effort']; approval?: ChatRecord['approval']; codexPermissions?: CodexPermissionMode; route?: AgentEngineRoute;
    codexRevokePrefixes?: true }): Promise<ApiChatView> {
    const session = await codexSession(sessionId);
    const codexPermissions = patch.codexPermissions !== undefined
      ? z.enum(CODEX_PERMISSION_MODES).parse(patch.codexPermissions)
      : patch.approval !== undefined ? patch.approval === 'auto' ? 'auto' : 'read-only' : undefined;
    if (codexPermissions === 'full-access' && running.has(session.id)) throw new Error('Wait for the Codex turn to finish before enabling Full Access');
    if (codexPermissions === 'full-access' && await isCompanyOwned(session.id, session.conversationId))
      throw new Error('Full Access is unavailable for Company-owned chats');
    if (patch.codexRevokePrefixes || (patch.route !== undefined && patch.route !== routeOf(session.record))) {
      prefixGrants.delete(session.id);
      logInfo(`Codex chat ${session.id}: session-prefix approvals revoked (settings changed)`);
      if (patch.codexRevokePrefixes && Object.keys(patch).length === 1) return view(session.id);
    }
    const route = patch.route === undefined ? undefined : z.enum(AGENT_ENGINE_ROUTES).parse(patch.route);
    const moves = route !== undefined && homeRoute(route) !== homeRoute(routeOf(session.record));
    if (route !== undefined && route !== routeOf(session.record) && running.has(session.id)) throw new Error(CODEX_ROUTE_WHILE_RUNNING);
    if (route === 'router' && route !== routeOf(session.record)) {
      await refreshRouterAvailability();
      const refused = routerRefusal(route);
      if (refused) throw new Error(refused);
    }
    // The other route lists other models: a model it lacks gives way to that route's default.
    let model: string | null | undefined;
    if (moves && route && patch.model === undefined && serverRoute(route) === route) {
      const rows = await models({ limit: 200, route }).then(() => stateOf(serverRoute(route)).modelsCache?.rows ?? [], () => null);
      if (rows && !rows.some(row => row.id === session.record.model)) model = rows.find(row => row.isDefault)?.id ?? null;
    }
    await updateChatRecord(session.id, record => {
      const base = { ...(record ?? session.record) };
      if (moves) delete base.backendSessionId;
      // Older ledgers may contain per-chat roots/network choices. They no longer grant access.
      delete base.codexExtraWritableRoots;
      delete base.codexAllowNetwork;
      return {
        ...base,
        ...(patch.model !== undefined ? { model: modelId.parse(patch.model) } : model !== undefined ? { model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        ...(patch.approval !== undefined ? { approval: z.enum(API_CHAT_APPROVAL_MODES).parse(patch.approval) } : {}),
        ...(codexPermissions !== undefined ? { codexPermissions,
          approval: codexPermissions === 'read-only' ? 'ask' as const : 'auto' as const } : {}),
        ...(route !== undefined ? { route } : {})
      };
    });
    return view(session.id);
  }

  async function approve(sessionId: string, approvalId: string, decision: ApiChatApprovalDecision, proof?: CliSuspiciousNativeProof): Promise<ApiChatView> {
    const session = await codexSession(sessionId);
    const turn = running.get(session.id);
    const gate = (): ApprovalGate | null => {
      const approvals = running.get(session.id)?.gate;
      return approvals?.has(approvalId) ? approvals : null;
    };
    if (!gate()) throw new Error('This approval is no longer pending');
    if (proof === CLI_SUSPICIOUS_NATIVE_PROOF && decision !== 'approve') throw new Error('Only one exact action may be confirmed');
    // Codex's native acceptForSession may outlive this exact command family
    // inside its thread. Both persistent-looking UI choices use our bounded
    // local prefix grant and answer the native request only once.
    if (decision === 'prefix' || decision === 'always') {
      const pending = turn?.gate.view();
      if (!pending || pending.approvalId !== approvalId || !turn || turn.stopping) throw new Error('This approval is no longer pending');
      const binding = turn.bindings.get(turn.gate.engineRequestOf(approvalId) ?? '');
      const prefix = binding && codexSessionCommandPrefix(binding, codexWritableRoots(turn));
      if (!prefix) throw new Error('This command is not eligible for session-prefix approval');
      if (turn.codexTurnId !== binding.turnId || turn.threadId !== binding.threadId ||
          !turn.connection || turn.connection.peer.closed || running.get(session.id) !== turn)
        throw new Error('Codex request changed');
      const existing = prefixGrants.get(session.id);
      const grants = existing?.sessionId === session.id ? existing.prefixes : new Set<string>();
      if (!turn.gate.answer(approvalId, 'prefix')) throw new Error('This approval is no longer pending');
      grants.add(prefix);
      prefixGrants.set(session.id, { sessionId: session.id, prefixes: grants });
      logInfo(`Codex chat ${session.id}: session-prefix approved ${prefix}`);
      return view(session.id);
    }
    if (!gate()?.answer(approvalId, decision, proof)) throw new Error('This approval is no longer pending');
    return view(session.id);
  }

  /**
   * Startup: a turn the previous process left open is resumed in Codex first (`thread/resume`,
   * and `turn/interrupt` when Codex still reports it in progress), so the thread keeps its history
   * and accepts the next turn; then the chat's turn is closed `interrupted`.
   */
  function recover(): Promise<void> {
    hookTerminals();
    recovery ??= (async () => {
      for (const [sessionId, record] of Object.entries(await chatRecords())) {
        const open = record.openTurn;
        if (engineOf(record) !== 'codex' || !open || running.has(sessionId)) continue;
        let resumed = false;
        try {
          const threadId = record.backendSessionId;
          if (threadId) {
            const session = await getSession(sessionId);
            // A deleted chat can leave a stale recovery snapshot. Never wake Codex for it.
            if (!session || !isApiConversationId(session.conversationId)) continue;
            const runtime = await runtimeOrThrow();
            const cwd = await host.workspace(session?.projectId ?? null, runtime);
            const connection = await connection_(routeOf(record));
            const result = await connection.peer.request<{ thread?: { turns?: Array<{ id?: unknown; status?: unknown }> } }>('thread/resume',
              codexThreadResumeParams({ threadId, cwd, approval: record.approval ?? 'ask', permissions: codexPermissions(record) }), { timeoutMs: 30_000 });
            connection.loaded.add(threadId);
            resumed = true;
            const last = result?.thread?.turns?.at(-1);
            if (last?.status === 'inProgress' && typeof last.id === 'string') {
              await connection.peer.request('turn/interrupt', { threadId, turnId: last.id }, { timeoutMs: 10_000 }).catch(() => undefined);
            }
          }
        } catch (error) {
          logWarn(`Codex chat ${sessionId}: thread not resumed: ${(error as Error).message.slice(0, 200)}`);
        }
        try {
          await closeInterruptedTurn(sessionId, open.turnId, resumed
            ? 'Chat Marks closed before Codex finished this turn; the Codex thread was resumed and keeps its history'
            : 'Chat Marks closed before Codex finished this turn');
        } catch (error) {
          logWarn(`Codex chat ${sessionId}: open turn not recovered: ${(error as Error).message}`);
        }
      }
    })();
    return recovery;
  }

  /** The live terminal's argv once the server's socket is known (it is fixed per profile). */
  function terminal(chat: { backendSessionId: string | null; route?: AgentEngineRoute }): EngineTerminal | null {
    const state = stateOf(serverRoute(chat.route ?? 'router'));
    const socket = state.current?.processes.socket ?? state.lastSocket;
    return chat.backendSessionId && socket ? { argv: codexTerminalArgv(chat.backendSessionId, socket), mode: 'live' } : null;
  }

  function hookTerminals(): void {
    if (terminalHooked) return;
    terminalHooked = true;
    host.onTerminalOpen?.(async chatSessionId => {
      const record = chatSessionId ? await storedChatRecord(chatSessionId) : undefined;
      await connection_(record && engineOf(record) === 'codex' ? routeOf(record) : DEFAULT_AGENT_ENGINE_ROUTE);
    });
  }

  /**
   * Live: the chat's Codex TUI attaches to the server and thread the chat runs on, so it may open
   * while a turn runs; approvals answered there clear the chat's card (serverRequest/resolved).
   */
  async function openTerminal(sessionId: string): Promise<{ cliSessionId: string }> {
    hookTerminals();
    const session = await codexSession(sessionId);
    if (!host.openTerminal) throw new Error('Terminals are not available');
    const threadId = session.record.backendSessionId;
    if (!threadId) throw new Error('This chat has no engine session yet');
    const connection = await connection_(routeOf(session.record));
    const chat = await getSession(session.id);
    const opened = await host.openTerminal({
      sessionId: session.id, projectId: session.projectId, args: codexTerminalArgv(threadId, connection.processes.socket),
      title: `${LABEL} · ${(chat?.title ?? '').slice(0, 80)}`.trim()
    });
    return { cliSessionId: opened.id };
  }

  return {
    id: 'codex', label: LABEL, terminalMode: 'live',
    status, models, create, view, send: (sessionId: string, text: string) => send(sessionId, text), compact: (sessionId: string) => send(sessionId, '/compact', 'compact'), stop, approve, setChatSettings, recover, terminal, openTerminal, shutdown,
    turnDone: sessionId => running.get(sessionId)?.done ?? null
  };
}

let singleton: CodexEngine | null = null;
/** The app's Codex engine (one shared app-server per app instance). */
export function codexEngine(): CodexEngine {
  singleton ??= createCodexEngine();
  return singleton;
}
/** Module upgrades use this gate before recycling an idle app-server. */
export function codexHasActiveTurns(): boolean {
  return codexRunningProbe?.() ?? false;
}
let codexRunningProbe: (() => boolean) | null = null;

function safe(write: () => void): void {
  try { write(); } catch (error) { logWarn(`Codex reply not sent: ${(error as Error).message}`); }
}

// Codex resumes its own threads on startup; the CLIProxy recovery leaves Codex records alone.
claimTurnRecovery('codex');
