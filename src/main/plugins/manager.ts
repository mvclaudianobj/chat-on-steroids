import { promises as fs } from 'node:fs';
import path from 'node:path';
import { completedLegacyProfileFor, rebaseMigratedPluginRecord } from '../legacy-data-migration.js';
import { createHash, randomUUID } from 'node:crypto';
import { ToolSchema } from '@modelcontextprotocol/core';
import { Client, ProtocolError, SdkError, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError, type Tool, type CallToolResult } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { getMcpConfigForManifest, McpbStoredManifestSchema } from './mcpb-manifest.js';
import { getSecret, setSecret, clearSecret } from '../secrets.js';
import { readDurable, writeDurableNow } from '../durable.js';
import { setEnvValue } from '../env.js';
import { redactCredentialText } from '../redaction.js';
import type { PluginConfigPatch, PluginInstallRequest, PluginSnapshot, PluginView } from '../../shared/plugins.js';
import { DEFAULT_PLUGIN_LONGEST_CALL_SECONDS, MAX_PLUGIN_LONGEST_CALL_SECONDS } from '../../shared/plugins.js';
import { installSource, pluginEnvironment, resolveGithub, stopInstallers, type InstalledLaunch } from './installer.js';
import { terminateProcessTree } from '../exec.js';
import { pluginCatalog, reviewedPluginLicense } from './catalog.js';
import sharp from 'sharp';
import { hasRasterSignature } from '../fsops.js';
import { pluginExposure } from './exposure.js';
import { logInfo, logWarn } from '../logger.js';
import { SURFACES, surfaceDefinition } from '../mcp/surfaces.js';
import { getConfig } from '../config.js';
import { currentCall } from '../mcp/call-context.js';
import { callPlaywrightAccessory, previousPlaywrightTarget, rememberPlaywrightTarget } from './playwright-accessory.js';
import { slotPluginAdmission, currentPluginSlotVerification, nativePluginSlotVerificationAdmitted,
  type PluginSlotProof, type NativePluginSlotVerification } from './slot-policy.js';
import { issueNativePluginSlotReceipt } from '../mcp/plugin-native-authority.js';
import { slotPluginSecretRef } from '../slot-vault-identity.js';
import { onSlotVaultRevoked, slotVaultGeneration } from '../marks-vault-approval.js';
import { detectOpenDesignExecutable, OPEN_DESIGN_ID, openDesignEnvironment,
  OPEN_DESIGN_ARGS, parseOpenDesignSkillBody, parseOpenDesignSkills, type OpenDesignSkillRow,
  verifyOpenDesignLaunch } from './open-design.js';

/**
 * How long a local (stdio) plugin may take to start and answer MCP initialize. A Python server's
 * first start after install compiles its bytecode, and on Windows antivirus scans every new file:
 * 20 s was not always enough (Unity on a hosted Windows runner, 2026-10-10), and a timed-out start
 * leaves the plugin in an error state until the user restarts it. Starts run in the background.
 */
export const STDIO_START_TIMEOUT_MS = 60_000;

const REMOTE_RETRY_FIRST_MS = 10_000;
const REMOTE_RETRY_MAX_MS = 300_000;
const REMOTE_NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH',
  'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);

/** Classify transport evidence, never provider text or a tool's response content. */
function remoteConnectionFailure(error: unknown): string | undefined {
  if (error instanceof UnauthorizedError || error instanceof PluginNeedsAuth || error instanceof PluginOAuthSetupError) return;
  if (error instanceof SdkHttpError)
    return [408, 429, 500, 502, 503, 504].includes(error.status) ? `HTTP ${error.status}` : undefined;
  if (error instanceof SdkError && [
    SdkErrorCode.RequestTimeout, SdkErrorCode.ConnectionClosed, SdkErrorCode.NotConnected, SdkErrorCode.SendFailed,
  ].includes(error.code)) return error.code;
  // Node's fetch wraps socket errors in TypeError.cause (sometimes in an AggregateError).
  // Other TypeErrors (invalid config, malformed data) are not transient connections.
  const pending: unknown[] = [error];
  for (let i = 0; pending.length && i < 8; i++) {
    const cause = pending.shift();
    if (!cause || typeof cause !== 'object') continue;
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string' && REMOTE_NETWORK_CODES.has(code)) return code;
    if ('cause' in cause) pending.push(cause.cause);
    if (cause instanceof AggregateError) pending.push(...cause.errors);
  }
}

/**
 * Removes a plugin's folder. On Windows a server's process tree can keep its folder locked for a
 * few seconds after it was killed, and a single attempt then fails with EBUSY. Node retries
 * EBUSY/EPERM/ENOTEMPTY with a linear back-off: 10 retries of 200 ms add up to about 11 s.
 */
function removePluginFolder(directory: string): Promise<void> {
  return fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
import { PluginOAuth, PluginNeedsAuth, PluginOAuthSetupError, clearPluginOAuth } from './oauth.js';
export { PLUGIN_MAX_TOOLS, PLUGIN_MAX_SCHEMA_BYTES } from './exposure.js';
import { PLUGIN_DISCOVERY_MAX_BYTES, PLUGIN_DISCOVERY_MAX_TOOLS } from './exposure.js';

interface RecordEntry extends Omit<PluginView, 'tools'> {
  /** Validated discovery belongs to the installation, not a replaceable connection. */
  catalog: Tool[];
  directory: string;
  launch: InstalledLaunch;
  disabledTools: string[];
}
interface Live {
  client: Client;
  tools: Tool[];
  transport?: StdioClientTransport;
  users: number;
  oauth?: PluginOAuth;
  retryBlocked?: boolean;
}

function validLongestCallSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PLUGIN_LONGEST_CALL_SECONDS;
}
function longestCallSeconds(value: unknown): number {
  if (!validLongestCallSeconds(value)) throw new Error(`Longest call must be an integer from 1 to ${MAX_PLUGIN_LONGEST_CALL_SECONDS} seconds.`);
  return value;
}

/** Protocol errors created locally after a successful tool response still mean the server broke its declared contract. */
function isLocalToolOutputValidationError(error: unknown): boolean {
  if (!(error instanceof ProtocolError)) return false;
  return (
    (error.message.startsWith('Tool ') && error.message.includes(' has an output schema but did not return structured content')) ||
    error.message.startsWith("Structured content does not match the tool's output schema:") ||
    error.message.startsWith('Failed to validate structured content:')
  );
}

const boundedFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, { ...init, redirect: 'error' });
  if (!response.body) return response;
  let size = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > 16 * 1024 * 1024) throw new Error('Plugin HTTP response exceeds 16 MiB');
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};

/** Installation policy owns connections; lifecycle mutations serialize per installation. */
export class PluginManager {
  constructor(private openAuthorization: (url: URL) => Promise<void> = async url => {
    const { shell } = await import('electron'); await shell.openExternal(url.href);
  }) {}
  private root = '';
  private records: RecordEntry[] = [];
  private live = new Map<string, Live>();
  private listeners = new Set<() => void>();
  private queues = new Map<string, Promise<unknown>>();
  private starting = new Map<string, { promise: Promise<void>; controller: AbortController }>();
  private reconnects = new Map<string, { failures: number; timer?: ReturnType<typeof setTimeout> }>();
  /** Old connections with outstanding calls must survive replacement until their last release. */
  private retired = new Map<string, Set<Live>>();
  private secretValues = new Set<string>();
  private revision = 0;
  // Synchronous permission revocations must outlive an Off -> On cycle while
  // an older call is waiting in the per-plugin queue.
  private permissionEpoch = 0;
  private exposureCache: ReturnType<typeof pluginExposure> | null = null;
  private openDesignSkillCache: { live: Live; expiresAt: number; rows: OpenDesignSkillRow[] } | null = null;
  private openDesignSkillPending: { live: Live; promise: Promise<OpenDesignSkillRow[]> } | null = null;
  private closing = false;
  private connecting = new Map<Client, StdioClientTransport | undefined>();
  private slotCalls = new Set<{
    slot: 2 | 3; abort: AbortController; settled: Promise<void>;
  }>();
  /** A native test receipt is never inferred from tunnel health or installed tools. */
  private verifiedSlots = new Map<2 | 3, NativePluginSlotVerification>();
  private verificationTimers = new Map<2 | 3, ReturnType<typeof setTimeout>>();
  /** Revocation permanently fences an observed route generation, including
   * revoke -> regrant and A -> B -> A with otherwise identical settings. */
  private observedSlotGenerations = new Map<2 | 3, string>();
  private revokedSlotGenerations = new Map<2 | 3, Set<string>>();
  private unsubscribeSlotRevocation: (() => void) | null = null;
  private authenticating = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  onChanged(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private changed(): void {
    this.exposureCache = null;
    this.openDesignSkillCache = null;
    this.revision++;
    for (const listener of this.listeners) listener();
  }
  /** Global plugin/tool revocations fence in-flight secondary work right away;
   * a fresh policy may still admit a NEW call to a different allowed tool. */
  private revokePluginPermissionGeneration(): void {
    this.permissionEpoch++;
    this.verifiedSlots.clear();
    for (const timer of this.verificationTimers.values()) clearTimeout(timer);
    this.verificationTimers.clear();
    for (const call of this.slotCalls) call.abort.abort();
  }
  private serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(id) ?? Promise.resolve()).then(fn);
    const settled = next.catch(() => undefined);
    this.queues.set(id, settled);
    void settled.finally(() => { if (this.queues.get(id) === settled) this.queues.delete(id); });
    return next;
  }
  private async save(): Promise<void> {
    // Catalog/configuration mutations are observable while their durable write awaits.
    this.exposureCache = null;
    await writeDurableNow('plugins', this.records);
  }
  private cancelReconnect(id: string, reason?: string): void {
    const pending = this.reconnects.get(id);
    if (pending?.timer) clearTimeout(pending.timer);
    this.reconnects.delete(id);
    if (pending && reason) logInfo(`Remote MCP plugin ${id}: reconnect canceled (${reason}).`);
  }
  private scheduleReconnect(row: RecordEntry, reason: string): void {
    if (this.closing || !row.enabled || row.source.kind !== 'remote' ||
      row.status !== 'error' || !this.records.includes(row)) return;
    const previous = this.reconnects.get(row.id);
    if (previous?.timer) return;
    const failures = (previous?.failures ?? 0) + 1;
    const delay = Math.min(REMOTE_RETRY_MAX_MS, REMOTE_RETRY_FIRST_MS * 2 ** Math.min(failures - 1, 5));
    const pending: { failures: number; timer?: ReturnType<typeof setTimeout> } = { failures };
    pending.timer = setTimeout(() => {
      if (this.reconnects.get(row.id) !== pending) return;
      pending.timer = undefined;
      void this.serial(row.id, async () => {
        if (this.reconnects.get(row.id) !== pending || this.closing || !row.enabled ||
          row.status !== 'error' || !this.records.includes(row)) return;
        await this.connect(row, true);
      }).catch(() => undefined);
    }, delay);
    pending.timer.unref?.();
    this.reconnects.set(row.id, pending);
    logWarn(`Remote MCP plugin ${row.id}: connection failed (${reason}); retry in ${delay / 1000}s.`);
  }
  async initialize(userDataDir: string): Promise<void> {
    this.root = path.join(userDataDir, 'plugins');
    this.closing = false;
    this.unsubscribeSlotRevocation?.();
    this.unsubscribeSlotRevocation = onSlotVaultRevoked(slot => {
      if (slot !== 2 && slot !== 3) return;
      this.clearSlotPluginVerification(slot);
    });
    await fs.mkdir(this.root, { recursive: true });
    const stored = await readDurable<RecordEntry[]>('plugins');
    const legacyProfile = await completedLegacyProfileFor(userDataDir);
    const records = Array.isArray(stored) && stored.length <= 24
      ? stored.map(row => legacyProfile
        ? rebaseMigratedPluginRecord(row, path.join(legacyProfile, 'plugins'), this.root)
        : row) : [];
    const relocated = Array.isArray(stored) && records.some((row, i) => row !== stored[i]);
    if (relocated && records.some(row => !this.validRecord(row)))
      throw Error('Migrated plugin installation paths require manual review; nothing was discarded');
    this.records = records.length <= 24
      ? records.filter(p => this.validRecord(p)).map(p => {
        const { tools: _legacyTools, ...record } = p as RecordEntry & { tools?: unknown };
        const catalog = this.validCatalog(record.catalog);
        return { ...record, catalog, longestCallSeconds: validLongestCallSeconds(record.longestCallSeconds) ? record.longestCallSeconds : DEFAULT_PLUGIN_LONGEST_CALL_SECONDS, status: record.enabled ? 'connecting' : 'disabled' };
      })
      : [];
    if (relocated) await this.save();
    this.changed();
    // Installation + enabled policy owns the runtime. Restore connections in the
    // background so slow external servers never delay the app's first window.
    void Promise.all(this.records.filter(row => row.enabled).map(row => this.connect(row))).catch(() => undefined);
  }
  private exposure() {
    return this.exposureCache ??= pluginExposure(this.records.map(row => ({
      id: row.id, name: row.name, enabled: row.enabled && !['error', 'needs-auth', 'authenticating'].includes(row.status) && (row.source.auth !== 'oauth' || this.live.has(row.id)),
      tools: row.catalog, disabledTools: row.disabledTools,
    })));
  }
  private openDesignOwner(): { row: RecordEntry; live: Live } | null {
    const row = this.records.find(item => item.catalogId === OPEN_DESIGN_ID && item.enabled && item.status === 'ready');
    const live = row ? this.live.get(row.id) : undefined;
    return row && live ? { row, live } : null;
  }
  /** Read-only Skills discovery is allowed only through the user's enabled, ready OpenDesign plugin. */
  async openDesignSkills(force = false): Promise<OpenDesignSkillRow[]> {
    const owner = this.openDesignOwner();
    if (!owner || owner.row.disabledTools.includes('list_skills')) return [];
    if (!force && this.openDesignSkillCache?.live === owner.live && this.openDesignSkillCache.expiresAt > Date.now())
      return this.openDesignSkillCache.rows;
    if (!force && this.openDesignSkillPending?.live === owner.live) return this.openDesignSkillPending.promise;
    const tool = owner.live.tools.find(item => item.name === 'list_skills');
    if (!tool) return [];
    const promise = (async (): Promise<OpenDesignSkillRow[]> => {
    try {
      const result = await owner.live.client.callTool({ name: tool.name, arguments: {} }, {
        timeout: 15_000, maxTotalTimeout: 15_000, signal: AbortSignal.timeout(15_000),
        onprogress: () => {}, toolDefinition: tool,
      });
      if (result.isError || this.live.get(owner.row.id) !== owner.live || owner.row.status !== 'ready') return [];
      const text = result.content.find(block => block.type === 'text')?.text;
      if (!text || Buffer.byteLength(text) > 256_000) return [];
      const rows = parseOpenDesignSkills(JSON.parse(text));
      this.openDesignSkillCache = { live: owner.live, expiresAt: Date.now() + 30_000, rows };
      return rows;
    } catch { return []; }
    })();
    if (!force) {
      this.openDesignSkillPending = { live: owner.live, promise };
      void promise.finally(() => { if (this.openDesignSkillPending?.promise === promise) this.openDesignSkillPending = null; });
    }
    return promise;
  }
  /** Resolve a resource against a fresh catalog so stale prompt metadata cannot read another Skill. */
  async readOpenDesignSkill(id: string, revision: string): Promise<string> {
    const owner = this.openDesignOwner();
    if (!owner) throw new Error('OpenDesign is not connected; reconnect the OpenDesign plugin and select the Skill again.');
    const current = await this.openDesignSkills(true);
    const selected = current.find(item => item.id === id && item.revision === revision);
    if (!selected || this.live.get(owner.row.id) !== owner.live)
      throw new Error('The OpenDesign Skill changed. Refresh the Skills list and select it again.');
    const result = await owner.live.client.readResource({ uri: `od://skills/${encodeURIComponent(selected.id)}/SKILL.md` }, {
      timeout: 15_000, maxTotalTimeout: 15_000, signal: AbortSignal.timeout(15_000), onprogress: () => {},
    });
    if (this.live.get(owner.row.id) !== owner.live || owner.row.status !== 'ready')
      throw new Error('OpenDesign changed while the Skill was being read. Select it again.');
    const content = result.contents.find(item => 'text' in item);
    if (!content || !('text' in content)) throw new Error('OpenDesign did not return a text Skill resource');
    return parseOpenDesignSkillBody(content.text);
  }
  /** Remote plugin addresses, so the app's proxy can leave the ones the system reaches directly alone. */
  remoteEndpoints(): string[] {
    return this.records.flatMap(row => row.source.kind === 'remote' && row.source.url ? [row.source.url] : []);
  }
  snapshot(): PluginSnapshot {
    const exposure = this.exposure();
    return structuredClone({
      catalog: pluginCatalog,
      schemaRevision: this.revision,
      plugins: this.records.map(({ directory: _, launch: __, disabledTools, catalog, ...row }) => ({
        ...row,
        license: reviewedPluginLicense({ ...row.source, version: row.version }, row.license),
        tools: catalog.map(tool => ({
          name: tool.name, exposedName: tool.name, description: tool.description,
          enabled: !disabledTools.includes(tool.name),
          published: exposure.owners.get(tool.name) === row.id,
          ...(exposure.issues.get(row.id)?.get(tool.name) ? { exposureError: exposure.issues.get(row.id)!.get(tool.name) } : {}),
        })),
      })),
    });
  }
  private validCatalog(value: unknown): Tool[] {
    try {
      if (!Array.isArray(value) || value.length > 256 || Buffer.byteLength(JSON.stringify(value)) > 1000000) return [];
      const tools = value.map(tool => ToolSchema.parse(tool));
      return new Set(tools.map(tool => tool.name)).size === tools.length ? tools : [];
    } catch { return []; }
  }
  redact(value: unknown): unknown {
    if (typeof value === 'string') {
      let out = redactCredentialText(value);
      for (const secret of this.secretValues) if (secret) out = out.split(secret).join('[redacted]');
      return out;
    }
    if (Array.isArray(value)) return value.map((v) => this.redact(v));
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.redact(v)]));
    return value;
  }
  /** Redact authored values without rewriting protocol tags or opaque binary encodings. */
  redactResult(result: CallToolResult): CallToolResult {
    return {
      ...result,
      ...(result.structuredContent === undefined ? {} : { structuredContent: this.redact(result.structuredContent) as Record<string, unknown> }),
      ...(result._meta === undefined ? {} : { _meta: this.redact(result._meta) as Record<string, unknown> }),
      content: result.content.map((block) => {
        const metadata = '_meta' in block ? { _meta: this.redact(block._meta) as Record<string, unknown> } : {};
        if (block.type === 'text') return { ...block, ...metadata, text: String(this.redact(block.text)) };
        if (block.type === 'resource') return {
          ...block, ...metadata,
          resource: {
            ...block.resource,
            ...('_meta' in block.resource ? { _meta: this.redact(block.resource._meta) as Record<string, unknown> } : {}),
            uri: String(this.redact(block.resource.uri)),
            ...('text' in block.resource ? { text: String(this.redact(block.resource.text)) } : {}),
          },
        };
        if (block.type === 'resource_link') return {
          ...block, ...metadata, name: String(this.redact(block.name)), uri: String(this.redact(block.uri)),
          ...(block.title === undefined ? {} : { title: String(this.redact(block.title)) }),
          ...(block.description === undefined ? {} : { description: String(this.redact(block.description)) }),
        };
        return { ...block, ...metadata };
      }),
    };
  }
  private row(id: string): RecordEntry {
    const p = this.records.find((p) => p.id === id);
    if (!p) throw new Error('Plugin not found');
    return p;
  }
  private validRecord(p: RecordEntry): boolean {
    try {
      if (
        !p ||
        typeof p.id !== 'string' ||
        !/^[a-f0-9-]{36}$/.test(p.id) ||
        typeof p.name !== 'string' ||
        typeof p.directory !== 'string' ||
        typeof p.enabled !== 'boolean' ||
        !p.source ||
        (p.source.auth !== undefined && (p.source.auth !== 'oauth' || p.source.kind !== 'remote')) ||
        !['command', 'npm', 'python', 'mcpb', 'remote'].includes(p.source.kind) ||
        !p.launch ||
        typeof p.launch.command !== 'string' ||
        !Array.isArray(p.launch.args) ||
        p.launch.args.some((a) => typeof a !== 'string') ||
        !Array.isArray(p.disabledTools) ||
        p.disabledTools.some((t) => typeof t !== 'string') ||
        !Array.isArray(p.credentialKeys) ||
        p.credentialKeys.some((k) => typeof k !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_-]{0,100}$/.test(k))
      )
        return false;
      if (!path.resolve(p.directory).startsWith(path.resolve(this.root, p.id) + path.sep)) return false;
      this.validateConfig(p.config);
      if (p.launch.manifest) {
        const manifest = McpbStoredManifestSchema.safeParse(p.launch.manifest);
        if (!manifest.success) {
          const issue = manifest.error.issues[0];
          logWarn(`Plugin ${p.id}: saved record skipped, its MCPB manifest is invalid (${manifest.error.issues.length} issue(s); first at "${issue?.path.join('.') ?? ''}": ${issue?.code}).`);
          return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  }
  private async credentials(row: RecordEntry): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const key of row.credentialKeys) {
      const value = await getSecret(`plugin:${row.id}:${key}`);
      if (value) {
        result[key] = value;
        this.secretValues.add(value);
      }
    }
    return result;
  }
  /** Never read plugin:<id>:<key> for a secondary browser account. */
  private async scopedCredentials(row: RecordEntry, proof: PluginSlotProof): Promise<Record<string, string>> {
    if (proof.slot === 1) throw new Error('Secondary plugin credential owner required');
    const keys = new Set([
      ...row.credentialKeys,
      ...(row.fields ?? []).filter(field => field.secret).map(field => field.key)
    ]);
    const result: Record<string, string> = {};
    for (const name of keys) {
      const value = await getSecret(slotPluginSecretRef(proof.slot, proof.setupProfileId, row.id, name));
      if (value) { result[name] = value; this.secretValues.add(value); }
    }
    for (const field of row.fields ?? [])
      if (field.secret && field.required && !result[field.key])
        throw new Error('Required plugin secret is not configured for this slot');
    return result;
  }

  /** Secondary plugin calls get their OWN transport, credentials and data dir.
   * Never dispatch against this.live: that cache owns the legacy Slot 1 client. */
  private async callScoped(row: RecordEntry, proof: PluginSlotProof, name: string,
    args: Record<string, unknown>, admitted: (pluginId: string) => string | null,
    onDenied?: (reason: string) => void): Promise<CallToolResult> {
    const deny = (reason: string): CallToolResult => {
      onDenied?.(reason);
      return { isError: true, content: [{ type: 'text', text: `${reason} This call was not dispatched.` }] };
    };
    // A remote URL is installation-global, and its PATH can encode a Slot 1
    // account token even when userinfo/query/headers are all clean. No slot
    // endpoint binding exists yet, so never create a secondary HTTP transport.
    if (row.source.kind === 'remote')
      return deny('PLUGIN_SLOT_REMOTE_UNAVAILABLE: Remote plugins require an independently verified endpoint per slot.');
    if (row.source.auth === 'oauth') return deny('PLUGIN_SLOT_AUTH_UNAVAILABLE: Secondary OAuth has no independent account.');
    // Installation-global configuration/manifest defaults and launch arguments
    // can contain authentication under innocuous names. Until they have an
    // independently reviewed per-slot schema, refuse to inherit them.
    if (Object.keys(row.config).length || row.launch.manifest)
      return deny('PLUGIN_SLOT_CONFIGURATION_UNAVAILABLE');
    if (admitted(row.id)) return deny('PLUGIN_SLOT_PERMISSION_REVOKED');
    const abort = new AbortController();
    const signal = AbortSignal.any([AbortSignal.timeout(row.longestCallSeconds * 1000), abort.signal]);
    const accessoryResult = await callPlaywrightAccessory(name, args,
      row.source.kind === 'npm' && row.source.package === '@playwright/mcp');
    if (accessoryResult) {
      if (signal.aborted || admitted(row.id)) return deny('PLUGIN_SLOT_PERMISSION_REVOKED');
      return this.redactResult(accessoryResult);
    }
    let settle!: () => void;
    const active = { slot: proof.slot as 2 | 3, abort,
      settled: new Promise<void>(resolve => { settle = resolve; }) };
    this.slotCalls.add(active);
    const client = new Client({ name: 'Chat Marks Plugins (isolated slot)', version: '1.0.0' });
    let transport: StdioClientTransport | undefined;
    const stop = () => {
      if (transport?.pid) void terminateProcessTree(transport.pid, true).catch(() => undefined);
      void client.close().catch(() => undefined);
    };
    abort.signal.addEventListener('abort', stop, { once: true });
    try {
      const secrets = await this.scopedCredentials(row, proof);
      if (signal.aborted || admitted(row.id)) return deny('PLUGIN_SLOT_PERMISSION_REVOKED');
      {
        const launch = { command: row.launch.command, args: [...row.launch.args] };
        // CLI source arguments are installation-global and can carry a bearer
        // token without a recognizable key name; only approved env-based
        // credential delivery can be isolated for secondary accounts.
        if (launch.args.some(arg => /(?:token|secret|password|authorization|api.?key)/i.test(arg) ||
          arg.includes('=') || arg.startsWith('--header') || arg.startsWith('-H')))
          return deny('PLUGIN_SLOT_CONFIGURATION_UNAVAILABLE');
        const env = pluginEnvironment();
        // Each slot has private writable state. A shared cwd would leak tokens
        // from a plugin's own session/cache even if the environment were clean.
        const slotEpoch = getConfig().ui.slots?.[proof.slot]?.pluginPolicyEpoch ?? 0;
        const data = path.join(this.root, row.id, 'slot-data', String(proof.slot),
          proof.setupProfileId, String(slotEpoch));
        await fs.mkdir(data, { recursive: true, mode: 0o700 });
        const callContext = currentCall();
        const chatId = callContext?.caller.sessionId;
        if (row.source.kind === 'npm' && row.source.package === '@playwright/mcp') {
          setEnvValue(env, 'PLAYWRIGHT_MCP_CODEGEN', 'none');
          if (chatId) {
            const profile = path.join(data, 'browser-profiles', createHash('sha256').update(chatId).digest('hex').slice(0, 32));
            await fs.mkdir(profile, { recursive: true, mode: 0o700 });
            setEnvValue(env, 'PLAYWRIGHT_MCP_USER_DATA_DIR', profile);
            launch.args.push(`--user-data-dir=${profile}`);
          }
        }
        for (const [key, value] of Object.entries(secrets))
          setEnvValue(env, key, value);
        if (row.catalogId === OPEN_DESIGN_ID) Object.assign(env, openDesignEnvironment(env));
        // Many plugin SDKs resolve cookies/credential caches relative to HOME,
        // not cwd. Never let the secondary process inherit Slot 1's home.
        const home = path.join(data, 'home');
        await fs.mkdir(home, { recursive: true, mode: 0o700 });
        setEnvValue(env, 'HOME', home);
        setEnvValue(env, 'USERPROFILE', home);
        setEnvValue(env, 'XDG_CONFIG_HOME', path.join(home, '.config'));
        setEnvValue(env, 'XDG_DATA_HOME', path.join(home, '.local', 'share'));
        setEnvValue(env, 'XDG_CACHE_HOME', path.join(home, '.cache'));
        if (row.catalogId === 'memory') setEnvValue(env, 'MEMORY_FILE_PATH', path.join(data, 'memory.json'));
        if (signal.aborted || admitted(row.id)) return deny('PLUGIN_SLOT_PERMISSION_REVOKED');
        if (row.catalogId === OPEN_DESIGN_ID)
          await verifyOpenDesignLaunch({ command: launch.command, args: launch.args, version: row.launch.version, env });
        if (signal.aborted || admitted(row.id)) return deny('PLUGIN_SLOT_PERMISSION_REVOKED');
        transport = new StdioClientTransport({ command: launch.command, args: launch.args,
          cwd: data, env, stderr: 'ignore', maxBufferSize: 16 * 1024 * 1024 });
        await client.connect(transport, { timeout: STDIO_START_TIMEOUT_MS });
      }
      if (signal.aborted || admitted(row.id)) return deny('PLUGIN_SLOT_PERMISSION_REVOKED');
      const tools = await this.discover(client);
      const tool = tools.find(item => item.name === name);
      if (!tool) return deny('PLUGIN_SLOT_TOOL_CHANGED');
      if (signal.aborted || admitted(row.id) || !row.enabled || !this.records.includes(row))
        return deny('PLUGIN_SLOT_PERMISSION_REVOKED');
      const callTimeout = row.longestCallSeconds * 1000;
      const callContext = currentCall();
      const chatId = callContext?.caller.sessionId;
      const lastTarget = row.source.kind === 'npm' && row.source.package === '@playwright/mcp' && chatId
        ? previousPlaywrightTarget(chatId) : null;
      if (lastTarget && name !== 'browser_navigate' &&
          !(name === 'browser_tabs' && ['new', 'close'].includes(String(args.action)))) {
        const restored = await client.callTool({ name: 'browser_navigate', arguments: { url: lastTarget } }, {
          timeout: callTimeout, maxTotalTimeout: callTimeout, signal,
          onprogress: () => {}, toolDefinition: tools.find(candidate => candidate.name === 'browser_navigate')
        });
        if (restored.isError) return deny('PLAYWRIGHT_PAGE_RESTORE_FAILED: the prior page could not be reopened in this chat profile.');
      }
      const result = await client.callTool({ name, arguments: args }, {
        timeout: callTimeout, maxTotalTimeout: callTimeout,
        signal, onprogress: () => {}, toolDefinition: tool
      });
      if (!result.isError && name === 'browser_navigate' && typeof args.url === 'string' && chatId)
        rememberPlaywrightTarget(chatId, args.url);
      if (signal.aborted || admitted(row.id)) return deny('PLUGIN_SLOT_PERMISSION_REVOKED');
      if (Buffer.byteLength(JSON.stringify(result)) > 16 * 1024 * 1024)
        return deny('PLUGIN_RESULT_TOO_LARGE');
      for (const block of result.content) {
        if (block.type !== 'image') continue;
        const data = Buffer.from(block.data, 'base64');
        const info = await sharp(data, { limitInputPixels: 36000000 }).metadata();
        if (!info.width || !info.height || info.width * info.height > 36000000)
          return deny('PLUGIN_IMAGE_TOO_LARGE');
        if (block.mimeType !== `image/${info.format === 'svg' ? 'svg+xml' : info.format}`)
          return deny('PLUGIN_IMAGE_INVALID');
      }
      if (signal.aborted || admitted(row.id)) return deny('PLUGIN_SLOT_PERMISSION_REVOKED');
      return this.redactResult(result);
    } catch {
      if (signal.aborted || admitted(row.id)) return deny('PLUGIN_SLOT_PERMISSION_REVOKED');
      return deny('PLUGIN_SLOT_CALL_FAILED: Check the isolated slot and its credentials before retrying.');
    } finally {
      abort.signal.removeEventListener('abort', stop);
      if (transport?.pid) await terminateProcessTree(transport.pid, true).catch(() => undefined);
      await client.close().catch(() => undefined);
      this.slotCalls.delete(active);
      settle();
    }
  }
  /** Called only while the persisted slot is disabled and vaultResetPending.
   * Stop all scoped work before deleting plugin-owned cookie/session files.
   * Old state must never be reused by a newly enabled slot. */
  async retireSlotData(slot: 2 | 3): Promise<void> {
    this.clearSlotPluginVerification(slot);
    const calls = [...this.slotCalls].filter(call => call.slot === slot);
    for (const call of calls) call.abort.abort();
    await Promise.all(calls.map(call => call.settled));
    for (const row of this.records) {
      await fs.rm(path.join(this.root, row.id, 'slot-data', String(slot)), {
        recursive: true, force: true, maxRetries: 10, retryDelay: 200
      });
    }
  }
  private async storeCredentials(row: RecordEntry, values: Record<string, string> = {}): Promise<void> {
    for (const [key, value] of Object.entries(values)) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,100}$/.test(key) || typeof value !== 'string' || value.length > 16384)
        throw new Error('Invalid credential field');
      await setSecret(`plugin:${row.id}:${key}`, value);
      if (value) {
        this.secretValues.add(value);
        if (!row.credentialKeys.includes(key)) row.credentialKeys.push(key);
      } else row.credentialKeys = row.credentialKeys.filter((k) => k !== key);
    }
  }
  private validateConfig(config: Record<string, string>): void {
    if (
      Object.keys(config).length > 100 ||
      Object.entries(config).some(
        ([k, v]) => !/^[a-zA-Z_][a-zA-Z0-9_-]{0,100}$/.test(k) || typeof v !== 'string' || v.length > 8192,
      )
    )
      throw new Error('Invalid plugin configuration');
    if (Object.keys(config).some((k) => /token|password|secret|api.?key|authorization/i.test(k)))
      throw new Error('Put credentials in secure credential fields, not configuration');
  }
  private installationMetadata(launch: InstalledLaunch, catalogId?: string): Pick<PluginView, 'fields' | 'homepage'> {
    if (!launch.manifest) {
      const catalog = pluginCatalog.find((p) => p.id === catalogId);
      return { fields: catalog?.fields, homepage: catalog?.homepage };
    }
    const manifest = McpbStoredManifestSchema.parse(launch.manifest);
    return {
      homepage: manifest.homepage,
      fields: Object.entries(manifest.user_config ?? {}).map(([key, field]) => ({
        key, label: field.title, secret: field.sensitive, required: field.required, placeholder: field.description,
      })),
    };
  }
  private async createGeneration(id: string): Promise<string> {
    const parent = path.join(this.root, id);
    await fs.mkdir(parent, { recursive: true });
    // The plugin UUID owns identity; a generation only needs an exclusively created
    // directory. Another UUID consumes 28 avoidable characters of Windows MAX_PATH.
    return fs.mkdtemp(path.join(parent, 'g-'));
  }
  install(request: PluginInstallRequest): Promise<PluginSnapshot> {
    return this.serial('install', async () => {
      if (this.closing) throw new Error('Plugins are shutting down');
      if (this.records.length >= 24) throw new Error('At most 24 plugins may be installed');
      const catalog = pluginCatalog.find((p) => p.id === request.catalogId);
      let source = structuredClone(request.source ?? catalog?.source);
      if (!source) throw new Error('Choose an integration or installation source');
      let openDesignVersion: string | undefined;
      if (request.catalogId === OPEN_DESIGN_ID) {
        if (request.source) throw new Error('OpenDesign must use its verified local installation');
        const executable = await detectOpenDesignExecutable(pluginEnvironment());
        if (!executable) throw new Error('OpenDesign was not found. Install its local CLI and daemon, then check the OpenDesign setup guide.');
        openDesignVersion = executable.version;
        source = { kind: 'command', command: executable.command,
          args: [...OPEN_DESIGN_ARGS], version: executable.version };
      }
      if (source.auth && source.kind !== 'remote') throw new Error('OAuth requires a remote source.');
      if (source.kind === 'github') source = resolveGithub(source);
      if (source.kind === 'remote') this.remoteUrl(source.url);
      this.validateConfig(request.config ?? {});
      const callLimit = request.longestCallSeconds === undefined ? DEFAULT_PLUGIN_LONGEST_CALL_SECONDS : longestCallSeconds(request.longestCallSeconds);
      const id = randomUUID(),
        directory = await this.createGeneration(id);
      let row: RecordEntry | undefined;
      try {
        const installedLaunch = await installSource(source, directory);
        const launch = openDesignVersion ? { ...installedLaunch, version: openDesignVersion, license: 'Apache-2.0' } : installedLaunch;
        if (this.closing) throw new Error('Plugin installation cancelled by shutdown');
        row = {
          id,
          name: (request.name ?? catalog?.name ?? source.package ?? 'Custom MCP').slice(0, 100),
          catalogId: catalog?.id,
          source,
          config: request.config ?? {},
          longestCallSeconds: callLimit,
          credentialKeys: [],
          version: launch.version,
          license: launch.license,
          homepage: catalog?.homepage,
          enabled: true,
          status: 'installed',
          catalog: [],
          installedAt: Date.now(),
          directory,
          launch,
          disabledTools: [],
          ...this.installationMetadata(launch, catalog?.id),
        };
        if (launch.manifest) {
          const manifest = McpbStoredManifestSchema.parse(launch.manifest);
          row.name = manifest.display_name ?? manifest.name;
        }
        if (row.fields?.some((f) => f.secret && f.key in row!.config))
          throw new Error('Store sensitive bundle fields in secure credentials');
        await this.storeCredentials(row, request.credentials);
        this.records.push(row);
        try {
          await this.save();
        } catch (e) {
          this.records = this.records.filter((p) => p !== row);
          this.exposureCache = null;
          throw e;
        }
        await this.connect(row);
        this.changed();
        return this.snapshot();
      } catch (e) {
        if (!row || !this.records.includes(row)) {
          await removePluginFolder(directory);
          for (const key of row?.credentialKeys ?? []) await clearSecret(`plugin:${id}:${key}`);
        }
        throw new Error(String(this.redact((e as Error).message)));
      }
    });
  }
  configure(id: string, patch: PluginConfigPatch): Promise<PluginSnapshot> {
    const limitOnly = patch.longestCallSeconds !== undefined && patch.source === undefined && patch.config === undefined && patch.credentials === undefined && patch.name === undefined;
    if (!limitOnly) this.authenticating.get(id)?.controller.abort();
    return this.serial(id, async () => {
      const row = this.row(id);
      if (row.catalogId === OPEN_DESIGN_ID && (patch.source || patch.config || patch.credentials))
        throw new Error('OpenDesign uses its verified local executable and fixed configuration; change it through OpenDesign setup.');
      const callLimit = patch.longestCallSeconds === undefined ? undefined : longestCallSeconds(patch.longestCallSeconds);
      if (limitOnly) {
        const previous = row.longestCallSeconds;
        row.longestCallSeconds = callLimit!;
        try { await this.save(); } catch (error) { row.longestCallSeconds = previous; throw error; }
        this.changed();
        return this.snapshot();
      }
      this.validateConfig(patch.config ?? row.config);
      if (row.fields?.some((f) => f.secret && f.key in (patch.config ?? row.config)))
        throw new Error('Store sensitive bundle fields in secure credentials');
      this.cancelReconnect(row.id, 'configuration changed');
      const oldKeys = [...row.credentialKeys],
        oldConfig = row.config,
        oldName = row.name,
        oldCallLimit = row.longestCallSeconds;
      const oldSecrets = await this.credentials(row);
      try {
        await this.storeCredentials(row, patch.credentials);
        if (patch.source) {
          await this.replace(row, patch.source, patch.config ?? row.config, callLimit ?? row.longestCallSeconds);
        } else {
          await this.disconnect(row);
          row.config = patch.config ?? row.config;
          if (callLimit !== undefined) row.longestCallSeconds = callLimit;
          if (patch.name) row.name = patch.name.slice(0, 100);
          await this.save();
          if (row.enabled) await this.connect(row);
        }
      } catch (e) {
        for (const key of new Set([...Object.keys(patch.credentials ?? {}), ...oldKeys]))
          await setSecret(`plugin:${id}:${key}`, oldSecrets[key] ?? '');
        row.credentialKeys = oldKeys;
        row.config = oldConfig;
        row.name = oldName;
        row.longestCallSeconds = oldCallLimit;
        await this.disconnect(row);
        if (row.enabled) await this.connect(row);
        throw e;
      }
      this.changed();
      return this.snapshot();
    });
  }
  restart(id: string): Promise<PluginSnapshot> {
    this.authenticating.get(id)?.controller.abort();
    this.cancelReconnect(id, 'manual restart');
    this.starting.get(id)?.controller.abort();
    return this.serial(id, async () => {
      const row = this.row(id);
      await this.disconnect(row);
      if (row.enabled) await this.connect(row);
      this.changed();
      return this.snapshot();
    });
  }
  update(id: string): Promise<PluginSnapshot> {
    this.authenticating.get(id)?.controller.abort();
    return this.serial(id, async () => {
      const row = this.row(id);
      const catalog = pluginCatalog.find((p) => p.id === row.catalogId);
      this.cancelReconnect(row.id, 'plugin update');
      let source = catalog?.source ?? row.source;
      if (row.catalogId === OPEN_DESIGN_ID) {
        const executable = await detectOpenDesignExecutable(pluginEnvironment());
        if (!executable) throw new Error('OpenDesign installation could not be verified. Check the local OpenDesign setup.');
        source = { kind: 'command', command: executable.command,
          args: [...OPEN_DESIGN_ARGS], version: executable.version };
      }
      await this.replace(row, source, row.config);
      this.changed();
      return this.snapshot();
    });
  }
  private async replace(
    row: RecordEntry,
    source: RecordEntry['source'],
    config: Record<string, string>,
    longestCallSeconds = row.longestCallSeconds,
  ): Promise<void> {
    if (this.closing) throw new Error('Plugins are shutting down');
    if (source.auth && source.kind !== 'remote') throw new Error('OAuth requires a remote source.');
    if (source.kind === 'github') source = resolveGithub(source);
    if (source.kind === 'remote') this.remoteUrl(source.url);
    const directory = await this.createGeneration(row.id);
    const old = { ...row };
    try {
      const installedLaunch = await installSource(source, directory);
      const launch = row.catalogId === OPEN_DESIGN_ID
        ? { ...installedLaunch, version: source.version ?? installedLaunch.version, license: 'Apache-2.0' }
        : installedLaunch;
      if (this.closing) throw new Error('Plugin update cancelled by shutdown');
      const catalogId = row.catalogId === OPEN_DESIGN_ID ? OPEN_DESIGN_ID
        : pluginCatalog.find((p) => p.id === row.catalogId && JSON.stringify(p.source) === JSON.stringify(source))?.id;
      const metadata = this.installationMetadata(launch, catalogId);
      if (metadata.fields?.some((f) => f.secret && f.key in config))
        throw new Error('Store sensitive bundle fields in secure credentials');
      await this.disconnect(row);
      Object.assign(row, { source, directory, launch, version: launch.version, license: launch.license, config, longestCallSeconds, catalogId, ...metadata });
      if (row.enabled) {
        await this.connect(row);
        if (row.status !== 'ready' && row.status !== 'needs-auth') throw new Error(row.error ?? 'New server did not become ready');
      }
      await this.save();
    } catch (e) {
      await this.disconnect(row);
      // Installation rollback must not undo a newer user policy request.
      Object.assign(row, old, { enabled: row.enabled, disabledTools: row.disabledTools });
      this.exposureCache = null;
      await removePluginFolder(directory);
      if (row.enabled) await this.connect(row);
      throw new Error(`Update rolled back: ${String(this.redact((e as Error).message))}`);
    }
    // Cleanup after the commit is best-effort: an old-directory deletion failure must never undo durable publication.
    await removePluginFolder(old.directory).catch(() => undefined);
  }
  setEnabled(id: string, enabled: boolean): Promise<PluginSnapshot> {
    const row = this.row(id);
    // The record is the live policy authority, including while lifecycle work is queued.
    if (row.enabled !== enabled) this.revokePluginPermissionGeneration();
    row.enabled = enabled;
    // Revocation retires the current identity now, even while an update downloads
    // a replacement. The queued transaction awaits this same retirement promise.
    const retirement = enabled ? Promise.resolve() : this.disconnect(row);
    void retirement.catch(() => undefined);
    this.changed();
    return this.serial(id, async () => {
      await retirement;
      await this.disconnect(row);
      await this.save();
      if (row.enabled && this.records.includes(row)) await this.connect(row);
      this.changed();
      return this.snapshot();
    });
  }
  setToolEnabled(id: string, name: string, enabled: boolean): Promise<PluginSnapshot> {
    const row = this.row(id);
    if (!row.catalog.some((t) => t.name === name)) throw new Error('Tool not found');
    if (row.disabledTools.includes(name) === enabled) this.revokePluginPermissionGeneration();
    row.disabledTools = row.disabledTools.filter((n) => n !== name);
    if (!enabled) row.disabledTools.push(name);
    this.changed();
    return this.serial(id, async () => {
      await this.save();
      this.changed();
      return this.snapshot();
    });
  }
  uninstall(id: string): Promise<PluginSnapshot> {
    const row = this.row(id);
    this.revokePluginPermissionGeneration();
    this.cancelReconnect(id, 'uninstalled');
    row.enabled = false;
    const retirement = this.disconnect(row);
    void retirement.catch(() => undefined);
    this.records = this.records.filter((p) => p !== row);
    this.changed();
    return this.serial(id, async () => {
      await retirement;
      await this.disconnect(row);
      try {
        await this.save();
      } catch (e) {
        this.records.push(row);
        this.exposureCache = null;
        throw e;
      }
      for (const key of row.credentialKeys) await clearSecret(`plugin:${id}:${key}`);
      await clearPluginOAuth(id);
      // The plugin is already gone from the list and its credentials are cleared. A folder that a
      // just-killed server still holds must not turn that finished removal into an error.
      await removePluginFolder(path.join(this.root, id)).catch((error: unknown) => {
        logWarn(`Plugin ${id} was removed, but its folder is still in use and stays on disk: ${error instanceof Error ? error.message : String(error)}`);
      });
      this.changed();
      return this.snapshot();
    });
  }
  private async disconnect(row: RecordEntry, preserveReconnect = false): Promise<void> {
    if (!preserveReconnect) this.cancelReconnect(row.id, row.enabled ? 'connection replaced' : 'disabled');
    this.authenticating.get(row.id)?.controller.abort();
    this.starting.get(row.id)?.controller.abort();
    const live = this.live.get(row.id);
    this.live.delete(row.id);
    const retired = [...(this.retired.get(row.id) ?? [])];
    this.retired.delete(row.id);
    row.status = !row.enabled ? 'disabled' : ['error', 'needs-auth'].includes(row.status) ? row.status : 'installed';
    // Revocation happens before process/transport retirement can yield.
    this.exposureCache = null;
    await Promise.all([...retired, ...(live ? [live] : [])].map(connection => this.closeLive(connection)));
  }
  /** Explicit UI action, returning immediately; no other lifecycle path opens a browser. */
  async authenticate(id: string): Promise<PluginSnapshot> {
    const row = this.row(id);
    if (this.closing || !row.enabled || row.source.kind !== 'remote' || row.source.auth !== 'oauth') throw new Error('Enable an OAuth remote plugin before signing in.');
    if (this.authenticating.has(id)) return this.snapshot();
    const endpoint = this.remoteUrl(row.source.url);
    const retirement = this.disconnect(row);
    const operation = { controller: new AbortController(), promise: Promise.resolve() };
    this.authenticating.set(id, operation);
    row.status = 'authenticating'; row.error = undefined; this.changed();
    operation.promise = this.serial(id, async () => {
      let provider: PluginOAuth | undefined;
      try {
        await retirement; operation.controller.signal.throwIfAborted();
        if (this.closing || !row.enabled || !this.records.includes(row)) return;
        row.status = 'authenticating'; this.changed();
        provider = await PluginOAuth.load(id, endpoint, operation.controller.signal, boundedFetch, value => this.secretValues.add(value));
        await provider.signIn(this.openAuthorization);
        operation.controller.signal.throwIfAborted();
        if (this.authenticating.get(id) !== operation || !row.enabled || this.closing) return;
        this.authenticating.delete(id);
        provider.dispose();
        await this.connect(row);
      } catch (error) {
        if (this.authenticating.get(id) === operation && row.enabled && this.records.includes(row)) {
          row.status = error instanceof PluginOAuthSetupError ? 'error' : 'needs-auth';
          row.error = operation.controller.signal.aborted ? undefined : error instanceof PluginOAuthSetupError ? error.message : 'Sign-in was not completed. Check the service setup and try Sign in again.';
        }
      } finally {
        provider?.dispose();
        if (this.authenticating.get(id) === operation) this.authenticating.delete(id);
        this.changed();
      }
    });
    void operation.promise.catch(() => undefined);
    return this.snapshot();
  }
  async cancelAuthentication(id: string): Promise<PluginSnapshot> {
    const row = this.row(id);
    this.authenticating.get(id)?.controller.abort();
    this.authenticating.delete(id);
    if (row.status === 'authenticating') { row.status = row.enabled ? 'needs-auth' : 'disabled'; row.error = undefined; this.changed(); }
    return this.snapshot();
  }
  private remoteUrl(value: string | undefined): URL {
    const url = new URL(value ?? '');
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
      )
    )
      throw new Error(
        'Use HTTPS (or loopback HTTP), without URL credentials or query tokens; put tokens in credentials',
      );
    return url;
  }
  private async discover(client: Client): Promise<Tool[]> {
    const tools: Tool[] = [];
    let cursor: string | undefined;
    const cursors = new Set<string>();
    const deadline = Date.now() + 20000;
    let pages = 0;
    do {
      if (++pages > 16 || Date.now() >= deadline) throw new Error('Server discovery exceeded its page/time limit');
      // Read one protocol page so limits apply before another page is requested.
      // SDK listTools() without a cursor aggregates every page before returning.
      const page = await client.request({ method: 'tools/list', ...(cursor === undefined ? {} : { params: { cursor } }) }, { timeout: Math.max(1, Math.min(15000, deadline - Date.now())) });
      tools.push(...page.tools);
      if (tools.length > PLUGIN_DISCOVERY_MAX_TOOLS || Buffer.byteLength(JSON.stringify(tools)) > PLUGIN_DISCOVERY_MAX_BYTES)
        throw new Error(`Server discovery exceeds ${PLUGIN_DISCOVERY_MAX_TOOLS} tools or ${PLUGIN_DISCOVERY_MAX_BYTES / 1024 / 1024} MB; configure a smaller server toolset`);
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error('Server returned a repeated tool cursor');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    if (new Set(tools.map((t) => t.name)).size !== tools.length)
      throw new Error('Server declares duplicate tool names');
    if (!tools.length) throw new Error('Server connected but discovered no tools');
    return tools;
  }
  private publishTools(row: RecordEntry, tools: Tool[]): void {
    row.catalog = tools;
    row.status = 'ready';
    this.exposureCache = null;
  }
  private async closeLive(live: Live): Promise<void> {
    live.oauth?.dispose();
    if (live.transport?.pid) await terminateProcessTree(live.transport.pid, true);
    await live.client.close().catch(() => undefined);
  }
  private retireLive(id: string, live: Live): void {
    const retained = this.retired.get(id) ?? new Set<Live>();
    retained.add(live);
    this.retired.set(id, retained);
    if (live.users === 0) void this.closeRetired(id, live);
  }
  private async closeRetired(id: string, live: Live): Promise<void> {
    const retained = this.retired.get(id);
    if (!retained?.delete(live)) return;
    if (!retained.size) this.retired.delete(id);
    await this.closeLive(live);
  }
  private release(row: RecordEntry, live: Live): void {
    live.users--;
    if (live.users !== 0) return;
    if (this.live.get(row.id) !== live) {
      void this.closeRetired(row.id, live);
      return;
    }
    if (row.status === 'error' || row.status === 'needs-auth') {
      void this.serial(row.id, async () => {
        if (this.live.get(row.id) === live && live.users === 0) await this.disconnect(row, this.reconnects.has(row.id));
      });
      return;
    }
  }
  private connect(row: RecordEntry, reconnect = false): Promise<void> {
    const pending = this.starting.get(row.id);
    if (pending && !pending.controller.signal.aborted) return pending.promise;
    const controller = new AbortController();
    const cancelled = new Promise<void>(resolve => controller.signal.addEventListener('abort', () => resolve(), { once: true }));
    const operation = { controller, promise: Promise.resolve() };
    operation.promise = Promise.race([this.startConnection(row, controller.signal, reconnect), cancelled]).finally(() => {
      if (this.starting.get(row.id) === operation) this.starting.delete(row.id);
    });
    this.starting.set(row.id, operation);
    return operation.promise;
  }
  private async startConnection(row: RecordEntry, signal: AbortSignal, reconnect: boolean): Promise<void> {
    if (this.closing || !row.enabled) return;
    // A background retry keeps the retained error/tool projection stable until recovery.
    if (!reconnect) {
      row.status = 'connecting';
      row.error = undefined;
      this.changed();
    }
    const client = new Client({ name: 'Chat Marks Plugins', version: '1.0.0' });
    let transport: StdioClientTransport | undefined;
    let oauth: PluginOAuth | undefined;
    const retire = () => {
      void (async () => {
        if (transport?.pid) await terminateProcessTree(transport.pid, true);
        await client.close().catch(() => undefined);
      })().catch(() => undefined);
    };
    signal.addEventListener('abort', retire, { once: true });
    this.connecting.set(client, undefined);
    try {
      const secrets = await this.credentials(row);
      signal.throwIfAborted();
      if (this.closing || !row.enabled || !this.records.includes(row)) return;
      if (row.source.kind === 'remote') {
        const url = this.remoteUrl(row.source.url);
        if (row.source.auth === 'oauth') {
          if (row.credentialKeys.length) throw new Error('OAuth plugins use Sign in instead of static credential headers.');
          oauth = await PluginOAuth.load(row.id, url, signal, boundedFetch, value => this.secretValues.add(value));
          if (!oauth.tokens()) throw new PluginNeedsAuth();
        }
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(secrets))
          headers[k === 'token' ? 'Authorization' : k] = k === 'token' ? `Bearer ${v}` : v;
        await client.connect(
          new StreamableHTTPClientTransport(url, {
            fetch: oauth?.fetch ?? boundedFetch,
            ...(oauth ? { authProvider: oauth } : {}),
            requestInit: { headers },
            reconnectionOptions: {
              maxRetries: 0,
              initialReconnectionDelay: 1000,
              maxReconnectionDelay: 1000,
              reconnectionDelayGrowFactor: 1,
            },
          }),
          { timeout: 20000 },
        );
      } else {
        let launch = { command: row.launch.command, args: row.launch.args, env: {} as Record<string, string> };
        if (row.launch.manifest) {
          const manifest = McpbStoredManifestSchema.parse(row.launch.manifest);
          const missing = Object.entries(manifest.user_config ?? {})
            .filter(
              ([key, field]) => field.required && !(row.config[key] ?? secrets[key]) && field.default === undefined,
            )
            .map(([key]) => key);
          if (missing.length) throw new Error(`Configure required bundle fields: ${missing.join(', ')}`);
          const cfg = await getMcpConfigForManifest({
            manifest,
            extensionPath: row.directory,
            systemDirs: {},
            userConfig: { ...row.config, ...secrets },
            pathSeparator: path.sep,
          });
          if (!cfg?.command) throw new Error('MCPB requires unsupported configuration/runtime setup');
          launch = { command: cfg.command, args: cfg.args ?? [], env: cfg.env ?? {} };
          if (JSON.stringify(launch).includes('${'))
            throw new Error('MCPB configuration is incomplete; provide its required fields');
          // MCPB recipes also permit ordinary relative entry points. Resolve packaged assets
          // against the bundle before switching cwd to the stable per-plugin data directory.
          const packagedPath = async (value: string): Promise<string> => {
            if (path.isAbsolute(value) || value.startsWith('-')) return value;
            const candidate = path.resolve(row.directory, value);
            if (!candidate.startsWith(path.resolve(row.directory) + path.sep)) return value;
            try {
              await fs.access(candidate);
              return candidate;
            } catch {
              return value;
            }
          };
          launch.args = await Promise.all(launch.args.map(packagedPath));
          if (manifest.server.type === 'binary') launch.command = await packagedPath(launch.command);
        }
        const env = pluginEnvironment();
        // Use the upstream response policy, not markdown surgery after execution. Apply at
        // launch so existing official installations also stop echoing submitted/generated code.
        // Explicit user configuration/CLI options retain their normal precedence.
        if (row.source.kind === 'npm' && row.source.package === '@playwright/mcp')
          setEnvValue(env, 'PLAYWRIGHT_MCP_CODEGEN', 'none');
        for (const [k, v] of Object.entries({ ...row.config, ...secrets, ...launch.env })) setEnvValue(env, k, v);
        if (row.catalogId === OPEN_DESIGN_ID) Object.assign(env, openDesignEnvironment(env));
        const data = path.join(this.root, row.id, 'data');
        await fs.mkdir(data, { recursive: true });
        if (row.catalogId === 'memory') setEnvValue(env, 'MEMORY_FILE_PATH', path.join(data, 'memory.json'));
        // A generation directory contains immutable installed code. Servers write relative user data
        // into a stable cwd so replacing the installation cannot erase that data.
        signal.throwIfAborted();
        if (this.closing || !row.enabled || !this.records.includes(row)) return;
        if (row.catalogId === OPEN_DESIGN_ID) {
          await verifyOpenDesignLaunch({ command: launch.command, args: launch.args, version: row.launch.version, env });
          Object.assign(env, openDesignEnvironment(env));
        }
        transport = new StdioClientTransport({
          command: launch.command,
          args: launch.args,
          cwd: data,
          env,
          stderr: 'ignore',
          maxBufferSize: 16 * 1024 * 1024,
        });
        this.connecting.set(client, transport);
        await client.connect(transport, { timeout: STDIO_START_TIMEOUT_MS });
      }
      const tools = await this.discover(client);
      signal.throwIfAborted();
      // Discovery is metadata-only. Do not call Blender get_scene_info here:
      // startup/restore has no authenticated caller or native slot witness.
      // Scene inspection is only permitted through PluginManager.call().
      // A non-retryable failure on the previous client can revoke this retry
      // while discovery is in flight. Do not publish the cancelled connection.
      if (signal.aborted || this.closing || !row.enabled || (reconnect && !this.reconnects.has(row.id))) {
        if (transport?.pid) await terminateProcessTree(transport.pid, true);
        await client.close();
        return;
      }
      const live: Live = { client, tools, transport, users: 0, oauth };
      const previous = this.live.get(row.id);
      this.live.set(row.id, live);
      if (previous && previous !== live) this.retireLive(row.id, previous);
      client.setNotificationHandler('notifications/tools/list_changed', () => {
        // A current connection can invalidate its own listing, never resurrect a retired one.
        if (this.live.get(row.id) !== live || row.status !== 'ready') return;
        row.status = 'connecting';
        this.changed();
        void this.serial(row.id, async () => {
          if (this.live.get(row.id) !== live || !row.enabled) return;
          try {
            const refreshed = await this.discover(client);
            if (this.live.get(row.id) !== live || row.status !== 'connecting') return;
            live.tools = refreshed;
            this.publishTools(row, refreshed);
            await this.save();
          } catch (error) {
            if (this.live.get(row.id) !== live) return;
            if (live.users === 0) await this.disconnect(row);
            row.status = 'error';
            row.error = 'Tool discovery changed and could not be refreshed. Restart this plugin.';
            const reason = row.source.kind === 'remote' ? remoteConnectionFailure(error) : undefined;
            if (reason) this.scheduleReconnect(row, reason);
            else if (row.source.kind === 'remote')
              logWarn(`Remote MCP plugin ${row.id}: not retrying (tool discovery failure without transport error).`);
          }
          this.changed();
        });
      });
      client.onclose = () => {
        if (this.live.get(row.id) === live) {
          const wasActive = row.status === 'ready' || row.status === 'connecting';
          this.live.delete(row.id);
          // Only remote clients use delayed retirement; leave stdio teardown unchanged.
          if (row.source.kind === 'remote') this.retireLive(row.id, live);
          else oauth?.dispose();
          // A call already classified as authorization/configuration failure
          // must not become retryable merely because its transport then closes.
          if (!wasActive) return;
          row.status = 'error';
          row.error = 'Server disconnected. Restart it after checking its application and credentials.';
          if (row.source.kind === 'remote') this.scheduleReconnect(row, 'transport closed');
          this.changed();
        }
      };
      client.onerror = error => {
        // With maxRetries=0 the MCP SDK reports a dead notification SSE stream
        // through this exact terminal signal, without calling onclose. Other
        // onerror messages include parse errors and requests that must not reconnect.
        if (row.source.kind !== 'remote' || error.message !== 'Maximum reconnection attempts (0) exceeded.' ||
          this.live.get(row.id) !== live || this.closing || !row.enabled || row.status === 'error') return;
        this.live.delete(row.id);
        this.retireLive(row.id, live);
        row.status = 'error';
        row.error = 'Notification stream disconnected. Reconnecting this plugin.';
        this.scheduleReconnect(row, 'notification stream exhausted');
        this.changed();
      };
      if (reconnect) row.error = undefined;
      this.publishTools(row, tools);
      await this.save();
      if (reconnect) {
        if (signal.aborted || this.closing || !row.enabled || this.live.get(row.id) !== live) return;
        const attempts = this.reconnects.get(row.id)?.failures ?? 0;
        this.cancelReconnect(row.id);
        logInfo(`Remote MCP plugin ${row.id}: reconnected after ${attempts} failed attempt(s).`);
      }
    } catch (e) {
      oauth?.dispose();
      if (this.live.get(row.id)?.client === client) this.live.delete(row.id);
      this.exposureCache = null;
      if (transport?.pid) await terminateProcessTree(transport.pid, true);
      await client.close().catch(() => undefined);
      // The owner may cancel this retry while discovery is still in progress.
      // Its failure must not schedule a fresh retry or change the current state.
      if (reconnect && !this.reconnects.has(row.id)) return;
      if (!signal.aborted) {
        const needsAuth = e instanceof PluginNeedsAuth || e instanceof UnauthorizedError;
        row.status = needsAuth ? 'needs-auth' : 'error';
        row.error = row.source.auth === 'oauth' ? needsAuth ? 'Sign in to connect this plugin.' : 'The OAuth server could not connect. Check its setup and try again.' : String(this.redact((e as Error).message)).slice(0, 600);
        const reason = row.status === 'error' && row.source.kind === 'remote' ? remoteConnectionFailure(e) : undefined;
        if (reason) this.scheduleReconnect(row, reason);
        else {
          this.cancelReconnect(row.id);
          if (row.source.kind === 'remote')
            logWarn(`Remote MCP plugin ${row.id}: not retrying (${needsAuth ? 'authentication required' : e instanceof SdkHttpError ? `HTTP ${e.status}` : 'not a connection failure'}).`);
        }
      }
    } finally {
      signal.removeEventListener('abort', retire);
      this.connecting.delete(client);
    }
    if (!reconnect || row.status !== 'error' || !this.reconnects.has(row.id)) this.changed();
  }
  tools(): Tool[] { return [...this.exposure().tools]; }
  /** The secondary catalogue is derived from installed declarations, never the
   * Slot 1 live client or its authentication status. Only the verified native
   * endpoint owner may request it; an unverified caller sees an empty catalogue. */
  private slotExposure(proof: PluginSlotProof) {
    const authorized = (proof.slot === 2 || proof.slot === 3) &&
      this.generationCurrent(proof);
    return pluginExposure(this.records.filter(row =>
      authorized &&
      row.enabled && row.source.kind !== 'remote' && row.source.auth !== 'oauth' &&
      Object.keys(row.config).length === 0 && !row.launch.manifest &&
      slotPluginAdmission(getConfig(), proof, row.id) === null
    ).map(row => ({ id: row.id, name: row.name, enabled: true,
      tools: row.catalog, disabledTools: row.disabledTools })));
  }
  toolsForSlot(proof: PluginSlotProof): Tool[] {
    return this.slotExposure(proof).tools;
  }
  /** MCP tools/list may arrive before the page sends an attributable tools/call.
   * The matched bearer route can reveal only this slot's allowlisted schemas;
   * it grants no permission to execute without a fresh native request proof. */
  catalogForSlotRoute(slot: 2 | 3, setupProfileId: string): Tool[] {
    const config = getConfig();
    const selected = config.ui.slots?.[slot];
    if (!selected?.enabled || selected.vaultResetPending ||
        selected.setupProfileId !== setupProfileId) return [];
    return pluginExposure(this.records.filter(row =>
      row.enabled && row.source.kind !== 'remote' && row.source.auth !== 'oauth' &&
      Object.keys(row.config).length === 0 && !row.launch.manifest &&
      selected.allowedPlugins?.includes(row.id)
    ).map(row => ({ id: row.id, name: row.name, enabled: true,
      tools: row.catalog, disabledTools: row.disabledTools }))).tools;
  }

  private generationKey(proof: PluginSlotProof): string {
    return JSON.stringify([proof.slot, proof.setupProfileId, proof.bindingId,
      proof.bindingEpoch, proof.connectionGeneration, proof.endpoint]);
  }
  private generationCurrent(proof: PluginSlotProof): boolean {
    if (proof.slot !== 2 && proof.slot !== 3) return false;
    const key = this.generationKey(proof);
    if (this.revokedSlotGenerations.get(proof.slot)?.has(key)) return false;
    // Native verification is mandatory before treating a route as observed.
    if (this.records.some(row => row.enabled &&
      slotPluginAdmission(getConfig(), proof, row.id) === null)) {
      const previous = this.observedSlotGenerations.get(proof.slot);
      if (previous && previous !== key) {
        let revoked = this.revokedSlotGenerations.get(proof.slot);
        if (!revoked) this.revokedSlotGenerations.set(proof.slot, revoked = new Set());
        revoked.add(previous);
      }
      this.observedSlotGenerations.set(proof.slot, key);
    }
    return true;
  }

  /** Only a main-owned native request/session test may supply this receipt.
   * A tunnel's connected state, an MCP argument, or a UI event is not evidence.
   * The frozen receipt holds identity + connection generation + expiry. */
  recordNativeSlotPluginVerification(receipt: NativePluginSlotVerification): boolean {
    const { proof } = receipt;
    if ((proof.slot !== 2 && proof.slot !== 3) ||
        !this.generationCurrent(proof) ||
        !nativePluginSlotVerificationAdmitted(getConfig(), proof, receipt) ||
        !this.toolsForSlot(proof).length) return false;
    const slot = proof.slot as 2 | 3; // Validated above, before any timer exists.
    this.verifiedSlots.set(slot, Object.freeze({ ...receipt, proof: Object.freeze({ ...proof }) }));
    const previousTimer = this.verificationTimers.get(slot);
    if (previousTimer) clearTimeout(previousTimer);
    const timer = setTimeout(() => {
      if (this.verificationTimers.get(slot) !== timer) return;
      this.verificationTimers.delete(slot);
      this.verifiedSlots.delete(slot);
      this.changed(); // Publish expiry even while the wizard stays open.
    }, Math.max(1, receipt.expiresAt - Date.now() + 1));
    timer.unref?.();
    this.verificationTimers.set(slot, timer);
    this.changed();
    return true;
  }

  /** Revocation/profile switch owner MUST call this before stopping/rebinding a
   * slot route, even if it has no positive verification receipt to clear.
   * The synchronous abort fence prevents a pending tool from committing a new
   * local dispatch; remote effects already executed cannot be undone. */
  clearSlotPluginVerification(slot: 2 | 3): void {
    const timer = this.verificationTimers.get(slot);
    if (timer) clearTimeout(timer);
    this.verificationTimers.delete(slot);
    const observed = this.observedSlotGenerations.get(slot);
    if (observed) {
      let revoked = this.revokedSlotGenerations.get(slot);
      if (!revoked) this.revokedSlotGenerations.set(slot, revoked = new Set());
      revoked.add(observed);
      this.observedSlotGenerations.delete(slot);
    }
    for (const call of this.slotCalls) if (call.slot === slot) call.abort.abort();
    if (this.verifiedSlots.delete(slot)) this.changed();
  }

  /** Read-only status for the slot runtime/wizard. 'serving' is only true if
   * the owning endpoint reports itself up; installation alone is not service.
   * Neither 'installed' nor 'serving' means plugin.state='verified': only a
   * separately validated native request/session test may establish that. */
  statusForSlot(proof: PluginSlotProof | null, endpointServing = false): {
    installed: boolean; serving: boolean; error: string | null; toolCount: number;
    verification: { state: 'unverified' | 'verified' | 'unavailable';
      identity: string | null; bindingEpoch: number | null;
      verifiedAt: number | null; expiresAt: number | null };
  } {
    if (!proof || (proof.slot !== 2 && proof.slot !== 3))
      return { installed: false, serving: false, error: 'PLUGIN_SLOT_PROOF_REQUIRED', toolCount: 0,
        verification: { state: 'unavailable', identity: null, bindingEpoch: null,
          verifiedAt: null, expiresAt: null } };
    const allowed = this.records.filter(row =>
      getConfig().ui.slots?.[proof.slot]?.allowedPlugins?.includes(row.id));
    const installed = allowed.some(row => row.enabled);
    const current = this.verifiedSlots.get(proof.slot) ?? null;
    // A verified receipt may be read outside the original request's async
    // context. Otherwise a stale proof must not claim that tools are serving.
    const currentLease = !!current && currentPluginSlotVerification(getConfig(), proof, current);
    const tools = currentLease
      ? this.catalogForSlotRoute(proof.slot, proof.setupProfileId) : this.toolsForSlot(proof);
    const failure = currentLease ? null : allowed.map(row => slotPluginAdmission(getConfig(), proof, row.id))
      .find((reason): reason is string => !!reason) ?? null;
    const verified = endpointServing && tools.length > 0 && currentLease;
    if (!verified && current) this.verifiedSlots.delete(proof.slot);
    return { installed, serving: endpointServing && tools.length > 0,
      error: failure ?? (installed && !tools.length ? 'PLUGIN_SLOT_NO_AVAILABLE_TOOLS' : null),
      toolCount: tools.length,
      verification: verified && current
        ? { state: 'verified', identity: current.identity, bindingEpoch: current.proof.bindingEpoch,
          verifiedAt: current.verifiedAt, expiresAt: current.expiresAt }
        : { state: endpointServing ? 'unverified' : 'unavailable', identity: null,
          bindingEpoch: null, verifiedAt: null, expiresAt: null } };
  }
  /** This read-only projection is suitable for the Slot runtime/wizard. It
   * never promotes transport health or an installation into native evidence. */
  verificationForSlot(slot: 2 | 3, endpointServing: boolean): {
    state: 'unverified' | 'verified' | 'unavailable'; identity: string | null;
    bindingEpoch: number | null; verifiedAt: number | null; expiresAt: number | null;
  } {
    const current = this.verifiedSlots.get(slot);
    return current
      ? this.statusForSlot(current.proof, endpointServing).verification
      : { state: endpointServing ? 'unverified' : 'unavailable', identity: null,
        bindingEpoch: null, verifiedAt: null, expiresAt: null };
  }
  async call(name: string, args: Record<string, unknown> = {},
    onOutcome?: (outcome: 'tool_rejected' | 'tool_execution_error') => void): Promise<CallToolResult> {
    // The invocation owner knows whether a tool failed or was never admitted.
    // Keep this internal evidence out of the upstream MCP result/content contract.
    const errorResult = (text: string, outcome: 'tool_rejected' | 'tool_execution_error' = 'tool_execution_error'): CallToolResult => {
      onOutcome?.(outcome);
      return this.redactResult({ isError: true, content: [{ type: 'text', text }] });
    };
    const refused = (reason: string) => errorResult(`${reason} This call was not dispatched.`, 'tool_rejected');
    const identity = currentCall() as (ReturnType<typeof currentCall> & {
      slotIdentity?: { slot: 1 | 2 | 3 | null; bindingId: string | null;
        bindingEpoch: number | null; connectionGeneration?: number | string | null; endpoint: string | null }
    });
    const ownerProfile = identity?.caller.setupProfileId;
    const slot = identity?.slotIdentity;
    const denySlot = (reason: string): CallToolResult => {
      // Only category codes, never credentials, endpoint URLs, tool args or IDs.
      const code = reason.split(':', 1)[0]!.replace(/[^A-Z0-9_]/g, '') || 'UNKNOWN';
      if (slot?.slot === 2 || slot?.slot === 3)
        logWarn(`slot.tool slot=${slot.slot} decision=denied reason=${code}`);
      return refused(reason);
    };
    const proof: PluginSlotProof | null = slot && slot.slot && slot.bindingId &&
      slot.bindingEpoch !== null && slot.endpoint && ownerProfile
      ? { slot: slot.slot, bindingId: slot.bindingId, bindingEpoch: slot.bindingEpoch,
        // Steve's native MCP route already carries an unpredictable endpoint
        // generation. It is the lifecycle fence until his runtime also exposes
        // the numeric connectionGeneration on the verified call context.
        connectionGeneration: slot.connectionGeneration ?? slot.endpoint,
        endpoint: slot.endpoint, setupProfileId: ownerProfile } : null;
    // Freeze the permission generation on entry, not just its current content.
    // A revoke then re-grant while a plugin starts must not authorize old work.
    const policySlot = proof?.slot ?? 1;
    const policyEpoch = getConfig().ui.slots?.[policySlot]?.pluginPolicyEpoch ?? 0;
    const vaultEpoch = slotVaultGeneration(policySlot);
    const permissionEpoch = this.permissionEpoch;
    const admitted = (pluginId: string): string | null => {
      if (secondary && (!proof || !this.generationCurrent(proof)))
        return 'PLUGIN_SLOT_PERMISSION_REVOKED';
      // Credential replacement and native grant revocation must also fence a
      // plugin process already starting with the previous token.
      if (vaultEpoch !== slotVaultGeneration(policySlot))
        return 'PLUGIN_SLOT_PERMISSION_REVOKED';
      if (permissionEpoch !== this.permissionEpoch) return 'PLUGIN_PERMISSION_REVOKED';
      const config = getConfig();
      if ((config.ui.slots?.[policySlot]?.pluginPolicyEpoch ?? 0) !== policyEpoch)
        return 'PLUGIN_SLOT_PERMISSION_REVOKED';
      return slotPluginAdmission(config, proof, pluginId);
    };
    const secondary = slot?.slot === 2 || slot?.slot === 3;
    const declared = secondary
      ? proof ? this.slotExposure(proof).owners.get(name) : undefined
      : this.exposure().owners.get(name);
    if (declared) {
      const blocked = admitted(declared);
      if (blocked) return denySlot(blocked);
    }
    if (secondary) {
      // The global live client was started with Slot 1 secrets and data. Even
      // an otherwise valid slot proof must never select that shared runtime.
      if (!proof) return denySlot('PLUGIN_SLOT_PROOF_REQUIRED');
      // A remote installation never joins the secondary catalogue, but a
      // cached request for its Slot 1 tool should explain the explicit ban.
      const legacyOwner = this.exposure().owners.get(name);
      if (legacyOwner && this.records.some(row => row.id === legacyOwner && row.source.kind === 'remote'))
        return denySlot('PLUGIN_SLOT_REMOTE_UNAVAILABLE: Remote plugins require an independently verified endpoint per slot.');
      if (!declared) return denySlot('PLUGIN_SLOT_PROOF_REQUIRED');
      const row = this.records.find(candidate => candidate.id === declared && candidate.enabled);
      if (!row) return denySlot('PLUGIN_SLOT_UNAVAILABLE');
      // Deny before credential lookup, client creation or any network I/O.
      // The installation-global endpoint is Slot 1's, including path tokens.
      if (row.source.kind === 'remote')
        return denySlot('PLUGIN_SLOT_REMOTE_UNAVAILABLE: Remote plugins require an independently verified endpoint per slot.');
      let scopedDenial: string | null = null;
      const result = await this.callScoped(row, proof, name, args, admitted,
        reason => { scopedDenial = reason.split(':', 1)[0] ?? 'PLUGIN_SLOT_CALL_FAILED'; });
      if (!result.isError && admitted(row.id) === null) {
        const receipt = issueNativePluginSlotReceipt(proof);
        if (receipt) this.recordNativeSlotPluginVerification(receipt);
      }
      if (result.isError) {
        // The local denial callback is stronger evidence than inspecting text:
        // a plugin's own isError response may contain arbitrary provider text.
        if (scopedDenial) {
          logWarn(`slot.tool slot=${slot.slot} decision=denied reason=${scopedDenial}`);
          onOutcome?.('tool_rejected');
        } else onOutcome?.('tool_execution_error');
      }
      return this.redactResult(result);
    }
    let startupFailed = false;
    let policyRefusal: string | null = null;
    let acquired: { row: RecordEntry; live: Live; tool: Tool } | undefined;
    try {
      acquired = await this.serial(this.exposure().owners.get(name) ?? name, async () => {
        if (this.closing) return;
        const owner = this.exposure().owners.get(name);
        if (owner) {
          const blocked = admitted(owner);
          if (blocked) { policyRefusal = blocked; return; }
        }
        const row = this.records.find(row => row.id === owner && row.enabled);
        if (!row) return;
        let live = this.live.get(row.id);
        if (!live) { await this.connect(row); live = this.live.get(row.id); startupFailed = !live && row.enabled && row.status === 'error'; }
        // Discovery/configuration may have changed the exact declaration during startup.
        if (!live || !row.enabled || this.closing || this.exposure().owners.get(name) !== row.id) {
          if (live && live.users === 0) await this.disconnect(row);
          return;
        }
        const tool = live.tools.find(tool => tool.name === name);
        if (!tool) { if (live.users === 0) await this.disconnect(row); return; }
        live.users++;
        return { row, live, tool };
      });
    } catch {
      const reason = this.closing
        ? 'PLUGIN_UNAVAILABLE: Plugins are shutting down.'
        : 'PLUGIN_START_FAILED: The plugin server could not start. Check its settings and application.';
      return refused(reason);
    }
    if (!acquired) {
      if (policyRefusal) return refused(policyRefusal);
      if (this.closing)
        return refused('PLUGIN_UNAVAILABLE: Plugins are shutting down.');
      if (startupFailed)
        return refused('PLUGIN_START_FAILED: The plugin server could not start. Check its settings and application.');
      // Explain refusal from the same retained catalog/exposure projection that owns
      // publication. Diagnostics never reconnect, authenticate, refresh, or choose a
      // claimant; they only describe why this exact call was not admitted. A name no
      // retained catalog claims, and that only Core declares, names this install's Core
      // connector. Static membership is not permission, connectivity, or a replay.
      const candidates = this.records.filter(row => row.catalog.some(tool => tool.name === name));
      const exposure = this.exposure();
      const issue = candidates.map(row => exposure.issues.get(row.id)?.get(name)).find((value): value is string => !!value);
      const row = candidates.length === 1 ? candidates[0] : undefined;
      let reason: string;
      if (issue) reason = `PLUGIN_NOT_EXPOSED: ${issue}`;
      else if (!candidates.length) {
        reason = 'UNKNOWN_TOOL: This tool name is not in the current Plugins catalog. It may be stale or belong to another connector. Check the current Plugins tool list.';
        // Plugins also owns shared names, notably exec. Case must match the Core declaration.
        if (!SURFACES.plugins.tools.includes(name) && SURFACES.core.tools.includes(name))
          reason += ` This name belongs to ${surfaceDefinition('core').connectorName}. Discover or select that connector.`;
      } else if (row) {
        if (!row.enabled || row.disabledTools.includes(name)) reason = 'PLUGIN_DISABLED: Enable this plugin and tool in Plugins before calling it.';
        else if (row.status === 'needs-auth') reason = 'PLUGIN_NEEDS_AUTH: Sign in to this plugin in Plugins before calling it.';
        else if (row.status === 'authenticating') reason = 'PLUGIN_AUTHENTICATING: Finish the current sign-in for this plugin before calling it.';
        else if (row.status === 'error') reason = 'PLUGIN_UNAVAILABLE: The plugin server is in an error state. Check its application and settings, then Restart this plugin in Plugins. Inspect any earlier failed operation before retrying; it may already have completed.';
        else reason = 'PLUGIN_UNAVAILABLE: This tool is not currently available from its plugin. Check its status in Plugins.';
      } else reason = 'PLUGIN_UNAVAILABLE: This tool is not currently available from its plugin. Check its status in Plugins.';
      return refused(reason);
    }
    const { row, live, tool } = acquired;
    try {
      // Connection, plugin config and native owner may have changed while
      // acquisition awaited. This is the last gate before callTool side effects.
      const blocked = admitted(row.id);
      if (blocked) return refused(blocked);
      const accessoryResult = await callPlaywrightAccessory(name, args,
        row.source.kind === 'npm' && row.source.package === '@playwright/mcp');
      if (accessoryResult) {
        if (admitted(row.id) !== null) return refused('PLUGIN_PERMISSION_REVOKED: permission changed during the browser operation.');
        return this.redactResult(accessoryResult);
      }
      // Supply our bounded discovery result: SDK validates output against it without
      // rediscovery or the modern header-mismatch retry path for ambiguous mutations.
      const callTimeout = row.longestCallSeconds * 1000;
      const result = await live.client.callTool({ name: tool.name, arguments: args }, {
        timeout: callTimeout, maxTotalTimeout: callTimeout, resetTimeoutOnProgress: true,
        // SDK 2.1.0 resets its sole timer on progress; maxTotalTimeout is checked
        // only on progress. An independent signal enforces the absolute deadline.
        signal: AbortSignal.timeout(callTimeout), onprogress: () => {}, toolDefinition: tool,
      });
      if (Buffer.byteLength(JSON.stringify(result)) > 16 * 1024 * 1024)
        return errorResult('PLUGIN_RESULT_TOO_LARGE: Result exceeds 16 MiB. Request a smaller result.');
      for (const block of result.content)
        if (block.type === 'image') {
          const data = Buffer.from(block.data, 'base64');
          // Only a file that starts with a raster image's own signature reaches libvips: it picks its decoder
          // from the content and finds an SVG tag even behind unrelated bytes, whatever mimeType says (the
          // bundled librsvg has a memory-safety advisory until sharp 0.35.5+ is bundled).
          if (!hasRasterSignature(data))
            return errorResult('PLUGIN_IMAGE_UNSUPPORTED: Only PNG, JPEG, GIF, WebP and AVIF images are accepted.');
          const info = await sharp(data, { limitInputPixels: 36000000 }).metadata();
          if (!info.width || !info.height || info.width * info.height > 36000000)
            return errorResult('PLUGIN_IMAGE_TOO_LARGE: Image exceeds the decoded-pixel limit.');
          if (block.mimeType !== `image/${info.format === 'svg' ? 'svg+xml' : info.format}`)
            return errorResult('PLUGIN_IMAGE_INVALID: Image MIME type does not match its decoded content.');
        }
      if (result.isError) onOutcome?.('tool_execution_error');
      return this.redactResult(result);
    } catch (error) {
      // A JSON-RPC error response proves the server is still speaking MCP. Treat it
      // as a tool execution failure, not as a broken transport that needs restart.
      // Keep client-side output-schema failures fatal: those mean the server returned
      // a successful response that violated the contract CoS discovered for the tool.
      if (error instanceof ProtocolError && !isLocalToolOutputValidationError(error))
        return errorResult(`PLUGIN_TOOL_ERROR: ${error.message}`);
      // An SDK request deadline/abort cancels only this call. The transport
      // remains usable; actual disconnects are handled by client.onclose.
      if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)
        return errorResult('PLUGIN_CALL_TIMEOUT: The call timed out or was cancelled. The operation may have completed; inspect its state before retrying. CoS did not retry.');
      // A failed/ambiguous call must not leave a broken process running idle.
      if (this.live.get(row.id) === live && this.records.includes(row)) {
        const needsAuth = error instanceof PluginNeedsAuth || error instanceof UnauthorizedError;
        row.status = row.enabled ? needsAuth ? 'needs-auth' : 'error' : 'disabled';
        row.error = needsAuth ? 'Sign in again to reconnect this plugin.' : 'Server call failed or disconnected. Restart after checking its application.';
        const reason = row.status === 'error' && row.source.kind === 'remote' ? remoteConnectionFailure(error) : undefined;
        if (reason && !live.retryBlocked) this.scheduleReconnect(row, reason);
        else if (!reason && row.source.kind === 'remote') {
          live.retryBlocked = true;
          this.cancelReconnect(row.id, 'non-retryable call failure');
        }
        this.changed();
      }
      return errorResult(
        'PLUGIN_CALL_FAILED: The server failed or disconnected. The operation may have completed; inspect its state before retrying. CoS did not retry.',
      );
    } finally { this.release(row, live); }
  }
  async close(): Promise<void> {
    this.unsubscribeSlotRevocation?.();
    this.unsubscribeSlotRevocation = null;
    this.verifiedSlots.clear();
    for (const timer of this.verificationTimers.values()) clearTimeout(timer);
    this.verificationTimers.clear();
    this.observedSlotGenerations.clear();
    this.revokedSlotGenerations.clear();
    this.closing = true;
    const scoped = [...this.slotCalls];
    for (const call of scoped) call.abort.abort();
    await Promise.all(scoped.map(call => call.settled));
    for (const row of this.records) this.cancelReconnect(row.id, 'shutdown');
    for (const operation of this.starting.values()) operation.controller.abort();
    await Promise.all(this.records.map(row => this.disconnect(row)));
    await stopInstallers();
    await Promise.all(
      [...this.connecting].map(async ([client, transport]) => {
        if (transport?.pid) await terminateProcessTree(transport.pid, true);
        await client.close().catch(() => undefined);
      }),
    );
    await Promise.all(this.queues.values());
    await Promise.all(this.records.map((row) => this.disconnect(row)));
    this.changed();
  }
}
export const pluginManager = new PluginManager();
