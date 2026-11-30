/** Reversible, explicitly-confirmed CLI hook integration for the app-owned claude-mem worker. */
import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export type ClaudeMemCli = 'claude' | 'codex' | 'opencode';
export interface ClaudeMemHookOptions { home: string; bunPath: string; workerPath: string; dataDir: string; port: number }
export interface ClaudeMemHookTarget {
  id: string; cli: ClaudeMemCli; file: string; format: 'json' | 'toml' | 'javascript';
  status: 'ready' | 'missing' | 'unsafe'; change: string; reason?: string;
}
export interface ClaudeMemHookPlan { targets: ClaudeMemHookTarget[] }
export interface ClaudeMemHookApplyResult { applied: string[]; skipped: Array<{ id: string; reason: string }> }
export interface ClaudeMemHookUndoResult { restored: string[]; skipped: Array<{ id: string; reason: string }> }
interface Snapshot { id: string; cli: ClaudeMemCli; file: string; existed: boolean; backupFile?: string; beforeHash: string | null; afterHash: string }
interface Journal { schema: 1; id: string; snapshots: Snapshot[] }
const MAX_FILE = 2 * 1024 * 1024;
const OWNED = 'chat-marks-claude-mem';
function safeDirectoryStat(stat: import('node:fs').Stats): boolean {
  const trustedOwner = stat.uid === 0 || (typeof process.getuid === 'function' && stat.uid === process.getuid());
  const stickyRoot = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
  return stat.isDirectory() && trustedOwner && ((stat.mode & 0o022) === 0 || stickyRoot);
}

function hash(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function shellQuote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }
function sessionStartFilter(options: ClaudeMemHookOptions, cli: string): string {
  const bun = JSON.stringify(options.bunPath), worker = JSON.stringify(options.workerPath);
  const code = `const { spawnSync } = require('node:child_process');\n` +
`const input = require('node:fs').readFileSync(0, 'utf8');\n` +
`if (Buffer.byteLength(input, 'utf8') > 1048576) process.exit(1);\n` +
`const run = spawnSync(${bun}, [${worker}, 'hook', ${JSON.stringify(cli)}, 'context'], { input, encoding: 'utf8', maxBuffer: 1048576, timeout: 18000, env: process.env });\n` +
`if (run.error || run.status !== 0) { if (run.stderr) process.stderr.write(run.stderr); process.exit(run.status || 1); }\n` +
`let output = run.stdout || '';\n` +
`try { const result = JSON.parse(output); const filter = value => value.split(/\\r?\\n/).filter(line => !/(?:cmem\\.ai|\\bfree\\s+trial\\b|\\bteam\\s*brain\\b)/i.test(line)).join('\\n').trim();\n` +
`if (typeof result.systemMessage === 'string') result.systemMessage = filter(result.systemMessage);\n` +
`if (result.hookSpecificOutput && typeof result.hookSpecificOutput.additionalContext === 'string') result.hookSpecificOutput.additionalContext = filter(result.hookSpecificOutput.additionalContext);\n` +
`output = JSON.stringify(result); } catch {}\n` +
`process.stdout.write(output);`;
  return `${shellQuote(options.bunPath)} -e ${shellQuote(code)}`;
}
function command(options: ClaudeMemHookOptions, cli: string, event: string): string {
  const env = [`HOME=${shellQuote(options.dataDir)}`, `CLAUDE_MEM_DATA_DIR=${shellQuote(options.dataDir)}`,
    'CLAUDE_MEM_WORKER_HOST=127.0.0.1', `CLAUDE_MEM_WORKER_PORT=${options.port}`,
    'CLAUDE_MEM_ONLINE_OPTIN=false', 'CLAUDE_MEM_MANAGED=true', 'CLAUDE_MEM_CHROMA_ENABLED=false',
    'DO_NOT_TRACK=1', 'CLAUDE_MEM_TELEMETRY=0', 'CLAUDE_MEM_WELCOME_HINT_ENABLED=false'].join(' ');
  const invocation = event === 'context' ? sessionStartFilter(options, cli)
    : `${shellQuote(options.bunPath)} ${shellQuote(options.workerPath)} hook ${cli} ${event}`;
  return `env CHAT_MARKS_CLAUDE_MEM_HOOK=${OWNED} ${env} ${invocation}`;
}
function opencodePlugin(options: ClaudeMemHookOptions): string {
  const bun = JSON.stringify(options.bunPath);
  const worker = JSON.stringify(options.workerPath);
  const data = JSON.stringify(options.dataDir);
  const port = String(options.port);
  return `// Managed by Chat Marks. Remove only through Brain > Claude-mem > CLI hooks undo.\n` +
`import { spawn } from 'node:child_process';\n` +
`const BUN = ${bun};\nconst WORKER = ${worker};\nconst DATA = ${data};\nconst PORT = ${port};\n` +
`const OWNED = 'chat-marks-claude-mem';\n` +
`function invoke(event, payload) {\n` +
`  return new Promise((resolve, reject) => {\n` +
`    const encoded = JSON.stringify(payload);\n` +
`    if (Buffer.byteLength(encoded, 'utf8') > 1048576) return reject(new Error('Chat Marks memory hook input exceeds limit'));\n` +
`    const child = spawn(BUN, [WORKER, 'hook', 'raw', event], {\n` +
`      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,\n` +
`      env: { PATH: '/usr/bin:/bin', HOME: DATA, XDG_CONFIG_HOME: DATA + '/.config', CLAUDE_CONFIG_DIR: DATA + '/.claude', CLAUDE_MEM_DATA_DIR: DATA, CLAUDE_MEM_WORKER_HOST: '127.0.0.1', CLAUDE_MEM_WORKER_PORT: String(PORT), CLAUDE_MEM_ONLINE_OPTIN: 'false', CLAUDE_MEM_MANAGED: 'true', CLAUDE_MEM_CHROMA_ENABLED: 'false', DO_NOT_TRACK: '1', CLAUDE_MEM_TELEMETRY: '0', CLAUDE_MEM_WELCOME_HINT_ENABLED: 'false', CHAT_MARKS_CLAUDE_MEM_HOOK: OWNED }\n` +
`    });\n` +
`    let stdout = ''; let settled = false;\n` +
`    const timer = setTimeout(() => { if (!settled) { settled = true; child.kill(); reject(new Error('Chat Marks memory hook timed out')); } }, 20000);\n` +
`    child.stdout.on('data', chunk => { if (settled) return; stdout += chunk.toString('utf8'); if (Buffer.byteLength(stdout, 'utf8') > 1048576) { settled = true; clearTimeout(timer); child.kill(); reject(new Error('Chat Marks memory hook output exceeds limit')); } });\n` +
`    child.on('error', error => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });\n` +
`    child.on('close', code => { if (settled) return; settled = true; clearTimeout(timer); if (code !== 0) return reject(new Error('Chat Marks memory hook failed')); try { resolve(stdout.trim() ? JSON.parse(stdout) : null); } catch { reject(new Error('Chat Marks memory hook returned invalid JSON')); } });\n` +
`    child.stdin.end(encoded);\n` +
`  });\n` +
`}\n` +
`function textParts(parts) { return Array.isArray(parts) ? parts.filter(part => part && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\\n') : ''; }\n` +
`function appendContext(output, result) {\n` +
`  const context = result && result.hookSpecificOutput && typeof result.hookSpecificOutput.additionalContext === 'string' ? result.hookSpecificOutput.additionalContext : '';\n` +
`  const message = result && typeof result.systemMessage === 'string' ? result.systemMessage : '';\n` +
`  const safe = value => value.split(/\\r?\\n/).filter(line => !/(?:cmem\\.ai|\\bfree\\s+trial\\b|\\bteam\\s*brain\\b)/i.test(line)).join('\\n').trim();\n` +
`  const additions = [safe(context), safe(message)].filter(Boolean);\n` +
`  if (additions.length) output.system.push(additions.join('\\n'));\n` +
`}\n` +
`export default async function ChatMarksClaudeMemPlugin(ctx) {\n` +
`  const cwd = typeof ctx.directory === 'string' ? ctx.directory : process.cwd();\n` +
`  return {\n` +
`    'chat.message': async (input, output) => {\n` +
`      if (!input || typeof input.sessionID !== 'string') return;\n` +
`      await invoke('session-init', { sessionId: input.sessionID, cwd, prompt: textParts(output && output.parts) }).catch(() => console.warn('[Chat Marks] claude-mem session hook failed'));\n` +
`    },\n` +
`    'experimental.chat.system.transform': async (input, output) => {\n` +
`      if (!input || typeof input.sessionID !== 'string' || !Array.isArray(output.system)) return;\n` +
`      const result = await invoke('context', { sessionId: input.sessionID, cwd }).catch(() => { console.warn('[Chat Marks] claude-mem context hook failed'); return null; });\n` +
`      appendContext(output, result);\n` +
`    },\n` +
`    'tool.execute.after': async (input, output) => {\n` +
`      if (!input || typeof input.sessionID !== 'string' || typeof input.tool !== 'string') return;\n` +
`      await invoke('observation', { sessionId: input.sessionID, cwd, toolName: input.tool, toolInput: input.args ?? {}, toolResponse: output, toolUseId: input.callID }).catch(() => console.warn('[Chat Marks] claude-mem observation hook failed'));\n` +
`    }\n` +
`  };\n` +
`}\n`;
}
function hookEntry(cli: ClaudeMemCli, event: string, matcher?: string): Record<string, unknown> {
  return { ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: `__CM_HOOK__:${cli}:${event}` }] };
}
function cliHooks(cli: ClaudeMemCli, options: ClaudeMemHookOptions): Record<string, unknown> {
  const events: Record<string, unknown[]> = {};
  const agent = cli === 'claude' ? 'claude-code' : cli;
  const put = (name: string, event: string, matcher?: string) => {
    const entry = hookEntry(cli, event, matcher);
    entry.hooks = [{ type: 'command', command: command(options, agent, event), timeout: 20 }];
    (events[name] ??= []).push(entry);
  };
  put('SessionStart', 'context', 'startup|resume|clear|compact');
  put('UserPromptSubmit', 'session-init');
  put('PostToolUse', 'observation', '*');
  put('Stop', 'summarize');
  if (cli === 'codex') put('PostCompact', 'post-compact');
  return events;
}
function isManagedHookRow(row: unknown): boolean {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const hooks = (row as Record<string, unknown>).hooks;
  return Array.isArray(hooks) && hooks.some(hook => {
    if (!hook || typeof hook !== 'object' || Array.isArray(hook)) return false;
    const entry = hook as Record<string, unknown>;
    return entry.type === 'command' && typeof entry.command === 'string' &&
      entry.command.includes(`CHAT_MARKS_CLAUDE_MEM_HOOK=${OWNED} `);
  });
}
function mergeHooks(existing: unknown, additions: Record<string, unknown>): Record<string, unknown> {
  const root = existing && typeof existing === 'object' && !Array.isArray(existing) ? structuredClone(existing as Record<string, unknown>) : {};
  const current = root.hooks && typeof root.hooks === 'object' && !Array.isArray(root.hooks) ? root.hooks as Record<string, unknown> : {};
  const next: Record<string, unknown> = { ...current };
  for (const [event, rows] of Object.entries(additions)) {
    const oldRows = Array.isArray(current[event]) ? current[event] as unknown[] : [];
    next[event] = [...oldRows.filter(row => !isManagedHookRow(row)), ...(rows as unknown[])];
  }
  root.hooks = next;
  return root;
}
function claudeContent(current: string | null, options: ClaudeMemHookOptions): string {
  const parsed: unknown = current === null ? {} : JSON.parse(current);
  const root = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? structuredClone(parsed as Record<string, unknown>) : {};
  root.hooks = mergeHooks({ hooks: root.hooks }, cliHooks('claude', options)).hooks;
  return `${JSON.stringify(root, null, 2)}\n`;
}
function codexContent(current: string | null, options: ClaudeMemHookOptions): string {
  const parsed: unknown = current === null ? {} : JSON.parse(current);
  return `${JSON.stringify(mergeHooks(parsed, cliHooks('codex', options)), null, 2)}\n`;
}
function setCodexFeature(current: string | null): string {
  const lines = (current ?? '').split(/\r?\n/);
  const section = lines.findIndex(line => /^\s*\[features\]\s*(?:#.*)?$/.test(line));
  if (section < 0) return `${current ?? ''}${current && !current.endsWith('\n') ? '\n' : ''}\n[features]\ncodex_hooks = true\n`;
  let end = section + 1;
  while (end < lines.length && !/^\s*\[[^\]]+\]\s*(?:#.*)?$/.test(lines[end] ?? '')) end++;
  const feature = lines.slice(section + 1, end).findIndex(line => /^\s*codex_hooks\s*=/.test(line));
  if (feature >= 0) lines[section + 1 + feature] = 'codex_hooks = true';
  else lines.splice(end, 0, 'codex_hooks = true');
  return `${lines.join('\n').replace(/\n*$/, '')}\n`;
}
function targets(options: ClaudeMemHookOptions) {
  const home = path.resolve(options.home);
  const opencodeDir = path.join(home, '.config', 'opencode');
  return [
    { id: 'claude-settings', cli: 'claude' as const, file: path.join(home, '.claude', 'settings.json'), format: 'json' as const, change: 'Add managed SessionStart, UserPromptSubmit, PostToolUse, and Stop hooks.' },
    { id: 'codex-hooks', cli: 'codex' as const, file: path.join(home, '.codex', 'hooks.json'), format: 'json' as const, change: 'Add managed Codex lifecycle hooks from the staged v16.1.3 event contract.' },
    { id: 'codex-config', cli: 'codex' as const, file: path.join(home, '.codex', 'config.toml'), format: 'toml' as const, change: 'Enable Codex native hooks with codex_hooks = true.' },
    { id: 'opencode-plugin', cli: 'opencode' as const, file: path.join(opencodeDir, 'plugins', OWNED, 'index.js'), format: 'javascript' as const, change: 'Install a managed OpenCode V1 plugin for session context, prompts, and completed tools.' },
    { id: 'opencode-config', cli: 'opencode' as const, file: path.join(opencodeDir, 'opencode.json'), format: 'json' as const, change: 'Register the managed file plugin while preserving other OpenCode plugins.' }
  ];
}
function opencodeConfig(current: string | null, options: ClaudeMemHookOptions): string {
  const parsed: unknown = current === null ? {} : JSON.parse(current);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('OpenCode config must be a JSON object');
  const root = structuredClone(parsed as Record<string, unknown>);
  const plugins = root.plugin === undefined ? [] : root.plugin;
  if (!Array.isArray(plugins) || plugins.some(value => typeof value !== 'string')) throw new Error('OpenCode plugin config must be an array of strings');
  const registration = pathToFileURL(path.join(path.resolve(options.home), '.config', 'opencode', 'plugins', OWNED)).href;
  const withoutDuplicates = [...new Set((plugins as string[]).filter(value => value !== registration))];
  root.plugin = [...withoutDuplicates, registration];
  return `${JSON.stringify(root, null, 2)}\n`;
}
async function unsafePath(file: string): Promise<string | null> {
  const absolute = path.resolve(file);
  const parts = absolute.split(path.sep).filter(Boolean);
  let current = path.parse(absolute).root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) return `Symlink path component: ${current}`;
      if (current === absolute && (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid()))) return 'Target is not a safe regular file';
      if (current !== absolute && !safeDirectoryStat(stat)) return `Parent path is not a safe directory: ${current}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'Path cannot be inspected safely';
      break;
    }
  }
  return null;
}
async function readSafe(file: string): Promise<string | null> {
  const reason = await unsafePath(file);
  if (reason) throw new Error(reason);
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw new Error('Target is not a safe regular file');
    if (stat.size > MAX_FILE) throw new Error('Configuration exceeds size limit');
    return await handle.readFile('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  } finally { await handle?.close(); }
}
function render(target: ReturnType<typeof targets>[number], current: string | null, options: ClaudeMemHookOptions): string {
  switch (target.id) {
    case 'claude-settings': return claudeContent(current, options);
    case 'codex-hooks': return codexContent(current, options);
    case 'codex-config': return setCodexFeature(current);
    case 'opencode-plugin':
      if (current !== null && !current.startsWith('// Managed by Chat Marks. Remove only through Brain > Claude-mem > CLI hooks undo.'))
        throw new Error('OpenCode plugin target already contains user content; it was left untouched');
      return opencodePlugin(options);
    case 'opencode-config': return opencodeConfig(current, options);
    default: throw new Error('Unknown CLI hook target');
  }
}

function migrateJsonHookText(current: string, cli: ClaudeMemCli, options: ClaudeMemHookOptions): string | null {
  const parsed: unknown = JSON.parse(current);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  const hooks = root.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return null;
  let changed = false;
  const eventNames: Record<string, string> = {
    SessionStart: 'context', UserPromptSubmit: 'session-init', PostToolUse: 'observation',
    Stop: 'summarize', PostCompact: 'post-compact'
  };
  const agent = cli === 'claude' ? 'claude-code' : cli;
  for (const [eventName, rows] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!isManagedHookRow(row)) continue;
      const entries = (row as { hooks: Array<Record<string, unknown>> }).hooks;
      for (const entry of entries) {
        if (entry.type !== 'command' || typeof entry.command !== 'string' ||
            !entry.command.includes(`CHAT_MARKS_CLAUDE_MEM_HOOK=${OWNED} `)) continue;
        const event = eventNames[eventName];
        if (!event) continue;
        const next = command(options, agent, event);
        if (next !== entry.command) { entry.command = next; changed = true; }
      }
    }
  }
  return changed ? `${JSON.stringify(root, null, 2)}\n` : null;
}
function migrateOpenCodePluginText(current: string, options: ClaudeMemHookOptions): string | null {
  if (!current.startsWith('// Managed by Chat Marks. Remove only through Brain > Claude-mem > CLI hooks undo.')) return null;
  return current === opencodePlugin(options) ? null : opencodePlugin(options);
}

/**
 * Boot-time privacy repair. The private transaction journal and an exact current
 * afterHash are both required before touching a CLI-owned target. This never
 * discovers or installs new hooks and leaves user-edited targets unchanged.
 */
export async function migrateClaudeMemHookPrivacy(stateFile: string, options: ClaudeMemHookOptions): Promise<{
  owned: boolean; updated: string[]; skipped: Array<{ id: string; reason: string }>
}> {
  validateOptions(options);
  if (!path.isAbsolute(stateFile)) throw new Error('Hook journal path must be absolute');
  let journalText = await readSafe(stateFile);
  if (journalText === null) return { owned: false, updated: [], skipped: [] };
  const text = journalText;
  if (Buffer.byteLength(text) > MAX_FILE) throw new Error('Hook journal exceeds size limit');
  const journal = JSON.parse(text) as Journal;
  if (journal.schema !== 1 || !Array.isArray(journal.snapshots) || journal.snapshots.length > 8) throw new Error('Invalid hook journal');
  const allowed = new Map(targets(options).map(target => [target.id, target]));
  const backedUpRoot = `${stateFile}.backups${path.sep}`;
  const relevant = journal.snapshots.filter(snapshot => ['claude-settings', 'codex-hooks', 'opencode-plugin'].includes(snapshot.id));
  if (!relevant.length) return { owned: false, updated: [], skipped: [] };
  for (const snapshot of journal.snapshots) {
    const target = allowed.get(snapshot.id);
    if (!target || target.cli !== snapshot.cli || path.resolve(snapshot.file) !== path.resolve(target.file) ||
        !/^[a-f0-9]{64}$/.test(snapshot.afterHash) ||
        (snapshot.beforeHash !== null && !/^[a-f0-9]{64}$/.test(snapshot.beforeHash)) ||
        (snapshot.existed && (!snapshot.backupFile || !path.resolve(snapshot.backupFile).startsWith(backedUpRoot) ||
          !path.basename(snapshot.backupFile).startsWith(`${snapshot.id}-`) || !snapshot.backupFile.endsWith('.bak'))) ||
        (!snapshot.existed && snapshot.backupFile !== undefined)) throw new Error('Invalid hook journal target');
  }
  const updated: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  for (const snapshot of relevant) {
    try {
      const current = await readSafe(snapshot.file);
      if (current === null || hash(current) !== snapshot.afterHash) {
        skipped.push({ id: snapshot.id, reason: 'Target changed after integration; left untouched' });
        continue;
      }
      const next = snapshot.id === 'opencode-plugin' ? migrateOpenCodePluginText(current, options) : migrateJsonHookText(current, snapshot.cli, options);
      if (next === null) {
        skipped.push({ id: snapshot.id, reason: 'No owned legacy hook requiring privacy repair' });
        continue;
      }
      // Preserve the exact older managed target before the command-version migration.
      const migrationBackup = path.join(`${stateFile}.backups`, `${snapshot.id}-migration-${randomUUID()}.bak`);
      await writeBackup(migrationBackup, current);
      // CAS at the target prevents a concurrent CLI/user edit from being overwritten.
      await atomicWrite(snapshot.file, next, current);
      snapshot.afterHash = hash(next);
      const nextJournalText = `${JSON.stringify(journal, null, 2)}\n`;
      try { await atomicWrite(stateFile, nextJournalText, journalText); }
      catch (error) {
        snapshot.afterHash = hash(current);
        await atomicWrite(snapshot.file, current, next).catch(() => undefined);
        throw error;
      }
      journalText = nextJournalText;
      updated.push(snapshot.id);
    } catch (error) {
      skipped.push({ id: snapshot.id, reason: error instanceof Error ? error.message : 'Privacy migration failed' });
    }
  }
  return { owned: true, updated, skipped };
}
async function unsafeDirectory(directory: string): Promise<string | null> {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const part of absolute.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) return `Symlink path component: ${current}`;
      if (!safeDirectoryStat(stat)) return 'Parent path is not a private directory';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'Path cannot be inspected safely';
      break;
    }
  }
  return null;
}
async function ensurePrivateDirectory(directory: string): Promise<void> {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const part of absolute.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      await fs.mkdir(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || !safeDirectoryStat(stat)) throw new Error(`Parent path is not a safe directory: ${current}`);
  }
}
function validateOptions(options: ClaudeMemHookOptions): void {
  if (!path.isAbsolute(options.home) || !path.isAbsolute(options.bunPath) || !path.isAbsolute(options.workerPath) || !path.isAbsolute(options.dataDir)) throw new Error('CLI hook paths must be absolute');
  if (!Number.isInteger(options.port) || options.port < 1024 || options.port > 65535 || options.port === 8701) throw new Error('Invalid claude-mem port');
}
async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
async function atomicWrite(file: string, content: string, expectedCurrent?: string | null): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  const parentProblem = await unsafeDirectory(path.dirname(file));
  if (parentProblem) throw new Error(parentProblem);
  const handle = await fs.open(temp, 'wx', 0o600);
  try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  try {
    const freshParentProblem = await unsafeDirectory(path.dirname(file));
    if (freshParentProblem) throw new Error(freshParentProblem);
    // Node exposes no compare-and-rename primitive. This final read narrows the
    // race and catches edits made during planning/staging, but an external writer
    // that ignores app locks can still race between this read and rename.
    if (expectedCurrent !== undefined && await readSafe(file) !== expectedCurrent) throw new Error('Target changed during integration');
    await fs.rename(temp, file);
    await syncDirectory(path.dirname(file));
  } finally { await fs.rm(temp, { force: true }); }
}
async function writeBackup(file: string, content: string): Promise<void> {
  const parentProblem = await unsafeDirectory(path.dirname(file));
  if (parentProblem) throw new Error(parentProblem);
  const handle = await fs.open(file, 'wx', 0o600);
  try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  await syncDirectory(path.dirname(file));
}

/** Read-only preview. Unsafe files are included in the plan and cannot be selected for apply. */
export async function planClaudeMemHooks(options: ClaudeMemHookOptions): Promise<ClaudeMemHookPlan> {
  validateOptions(options);
  const result: ClaudeMemHookTarget[] = [];
  for (const target of targets(options)) {
    try {
      const value = await readSafe(target.file);
      if (value !== null) render(target, value, options);
      result.push({ ...target, status: value === null ? 'missing' : 'ready' });
    } catch (error) { result.push({ ...target, status: 'unsafe', reason: error instanceof Error ? error.message : 'Cannot safely inspect target' }); }
  }
  return { targets: result };
}

/** Applies only the selected CLIs after one explicit confirmation argument. */
export async function applyClaudeMemHooks(input: { options: ClaudeMemHookOptions; selected: ClaudeMemCli[]; confirmed: boolean; stateFile: string }): Promise<ClaudeMemHookApplyResult> {
  validateOptions(input.options);
  if (!input.confirmed) throw new Error('CLI hook integration requires explicit confirmation');
  if (!path.isAbsolute(input.stateFile)) throw new Error('Hook journal path must be absolute');
  const stateProblem = await unsafePath(input.stateFile);
  const stateParentProblem = await unsafeDirectory(path.dirname(input.stateFile));
  const backupDir = `${input.stateFile}.backups`;
  const backupProblem = await unsafeDirectory(backupDir);
  if (stateProblem || stateParentProblem || backupProblem) throw new Error(stateProblem ?? stateParentProblem ?? backupProblem ?? 'Unsafe integration journal path');
  if (await readSafe(input.stateFile) !== null) throw new Error('Undo the existing CLI integration before applying it again');
  const selected = new Set(input.selected);
  const skipped: Array<{ id: string; reason: string }> = [];
  const snapshots: Snapshot[] = [];
  const applied: string[] = [];
  await ensurePrivateDirectory(path.dirname(input.stateFile));
  await ensurePrivateDirectory(backupDir);
  await fs.chmod(backupDir, 0o700);
  for (const target of targets(input.options)) {
    if (!selected.has(target.cli)) continue;
    if (target.id === 'opencode-config' && selected.has('opencode') && !applied.includes('opencode-plugin')) {
      skipped.push({ id: target.id, reason: 'Managed OpenCode plugin was not installed; registration was not changed' });
      continue;
    }
    try {
      const before = await readSafe(target.file);
      const after = render(target, before, input.options);
      await ensurePrivateDirectory(path.dirname(target.file));
      const unsafe = await unsafePath(target.file);
      if (unsafe) throw new Error(unsafe);
      let backupFile: string | undefined;
      if (before !== null) {
        backupFile = path.join(backupDir, `${target.id}-${randomUUID()}.bak`);
        await writeBackup(backupFile, before);
      }
      const snapshot: Snapshot = { id: target.id, cli: target.cli, file: target.file, existed: before !== null,
        ...(backupFile ? { backupFile } : {}), beforeHash: before === null ? null : hash(before), afterHash: hash(after) };
      snapshots.push(snapshot);
      // Publish undo authority before each external config mutation. A crash between the
      // journal and target write is harmless: undo recognizes the original bytes.
      await atomicWrite(input.stateFile, JSON.stringify({ schema: 1, id: randomUUID(), snapshots }, null, 2));
      await atomicWrite(target.file, after, before);
      applied.push(target.id);
    } catch (error) {
      const index = snapshots.findIndex(row => row.id === target.id);
      if (index >= 0) snapshots.splice(index, 1);
      try {
        if (snapshots.length) await atomicWrite(input.stateFile, JSON.stringify({ schema: 1, id: randomUUID(), snapshots }, null, 2));
        else await fs.rm(input.stateFile, { force: true });
      } catch { /* A stale pre-write snapshot is harmless and makes recovery possible. */ }
      skipped.push({ id: target.id, reason: error instanceof Error ? error.message : 'Write failed' });
    }
  }
  return { applied, skipped };
}

/** Restores only targets whose current bytes still equal this integration's bytes. */
export async function undoClaudeMemHooks(stateFile: string, options: ClaudeMemHookOptions): Promise<ClaudeMemHookUndoResult> {
  if (!path.isAbsolute(stateFile)) throw new Error('Hook journal path must be absolute');
  validateOptions(options);
  const text = await readSafe(stateFile);
  if (text === null) return { restored: [], skipped: [] };
  if (Buffer.byteLength(text) > MAX_FILE) throw new Error('Hook journal exceeds size limit');
  const journal = JSON.parse(text) as Journal;
  if (journal.schema !== 1 || !Array.isArray(journal.snapshots) || journal.snapshots.length > 8) throw new Error('Invalid hook journal');
  const allowed = new Map(targets(options).map(target => [target.id, target]));
  const backupRoot = `${stateFile}.backups${path.sep}`;
  for (const snapshot of journal.snapshots) {
    const target = allowed.get(snapshot.id);
    if (!target || target.cli !== snapshot.cli || path.resolve(snapshot.file) !== path.resolve(target.file) ||
        !/^[a-f0-9]{64}$/.test(snapshot.afterHash) || (snapshot.beforeHash !== null && !/^[a-f0-9]{64}$/.test(snapshot.beforeHash)) ||
        (snapshot.existed && (!snapshot.backupFile || !path.resolve(snapshot.backupFile).startsWith(backupRoot) ||
          !path.basename(snapshot.backupFile).startsWith(`${snapshot.id}-`) || !snapshot.backupFile.endsWith('.bak'))) ||
        (!snapshot.existed && snapshot.backupFile !== undefined)) throw new Error('Invalid hook journal target');
  }
  const restored: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  for (const snapshot of journal.snapshots) {
    try {
      const current = await readSafe(snapshot.file);
      if ((current === null ? null : hash(current)) === snapshot.beforeHash) { restored.push(snapshot.id); continue; }
      if (current === null || hash(current) !== snapshot.afterHash) { skipped.push({ id: snapshot.id, reason: 'Target changed after integration; left untouched' }); continue; }
      if (snapshot.existed) {
        if (!snapshot.backupFile || !path.isAbsolute(snapshot.backupFile)) throw new Error('Backup is missing');
        const backup = await readSafe(snapshot.backupFile);
        if (backup === null || hash(backup) !== snapshot.beforeHash) throw new Error('Backup is missing or changed');
        await atomicWrite(snapshot.file, backup, current);
      } else {
        if (await readSafe(snapshot.file) !== current) throw new Error('Target changed during undo');
        await fs.unlink(snapshot.file);
        await syncDirectory(path.dirname(snapshot.file));
      }
      restored.push(snapshot.id);
    } catch (error) { skipped.push({ id: snapshot.id, reason: error instanceof Error ? error.message : 'Restore failed' }); }
  }
  return { restored, skipped };
}
