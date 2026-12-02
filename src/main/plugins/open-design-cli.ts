/** Configure Claude Code and Codex through OpenDesign's supported CLI installer. */
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { parse as parseToml } from 'smol-toml';
import type { OpenDesignExecutable } from './open-design.js';
import { detectOpenDesignExecutable, openDesignEnvironment } from './open-design.js';

export type OpenDesignCli = 'claude' | 'codex';
export type OpenDesignCliState = 'missing' | 'ready' | 'configured' | 'managed' | 'changed' | 'unsafe' | 'unavailable';
export interface OpenDesignCliTarget { cli: OpenDesignCli; state: OpenDesignCliState; path: string; reason?: string }
export interface OpenDesignCliPlan { targets: OpenDesignCliTarget[] }
export interface OpenDesignCliResult { applied: OpenDesignCli[]; skipped: Array<{ cli: OpenDesignCli; reason: string }> }
interface Journal { schema: 3; managed: Array<{ cli: OpenDesignCli; entryHash: string | null }> }
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_JOURNAL_BYTES = 16 * 1024;
const MCP_NAME = 'open-design';
const CLI_AGENT: Record<OpenDesignCli, string> = { claude: 'claude-code', codex: 'codex' };
const UNAVAILABLE = 'Automatic setup unavailable';
const operationTails = new Map<string, Promise<void>>();

/** Serialize Chat Marks apply/undo operations for one journal. */
async function withOperationLock<T>(stateFile: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(stateFile);
  const previous = operationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  operationTails.set(key, current);
  await previous;
  try { return await work(); }
  finally {
    release();
    if (operationTails.get(key) === current) operationTails.delete(key);
  }
}

function targets(home: string): Array<{ cli: OpenDesignCli; file: string }> {
  const root = path.resolve(home);
  return [
    { cli: 'claude', file: path.join(root, '.claude.json') },
    { cli: 'codex', file: path.join(root, '.codex', 'config.toml') },
  ];
}

function ownedDirectory(stat: import('node:fs').Stats): boolean {
  const owner = stat.uid === 0 || (typeof process.getuid === 'function' && stat.uid === process.getuid());
  return stat.isDirectory() && owner && ((stat.mode & 0o022) === 0 || (stat.uid === 0 && (stat.mode & 0o1000) !== 0));
}

async function pathProblem(file: string, allowMissing = true): Promise<string | null> {
  const absolute = path.resolve(file);
  let current = path.parse(absolute).root;
  for (const segment of absolute.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) return `Symlink path component: ${current}`;
      if (current === absolute) {
        const owner = typeof process.getuid !== 'function' || stat.uid === process.getuid();
        if (!stat.isFile() || stat.nlink !== 1 || !owner || (stat.mode & 0o022) !== 0) return 'Target is not a safe regular file';
      } else if (!ownedDirectory(stat)) return `Parent path is not a safe directory: ${current}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'Path cannot be inspected safely';
      if (!allowMissing) return 'Path does not exist';
      break;
    }
  }
  return null;
}

async function readSafe(file: string): Promise<string | null> {
  const problem = await pathProblem(file);
  if (problem) throw new Error(problem);
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw new Error('Target is not a safe regular file');
    if (stat.size > MAX_CONFIG_BYTES) throw new Error('Configuration exceeds size limit');
    return await handle.readFile('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  } finally { await handle?.close(); }
}

function claudeConfigured(current: string | null): boolean {
  if (current === null) return false;
  const parsed: unknown = JSON.parse(current);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Claude config must be a JSON object');
  const servers = (parsed as Record<string, unknown>).mcpServers;
  if (servers === undefined) return false;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Claude mcpServers must be an object');
  return Object.hasOwn(servers, MCP_NAME);
}

function codexConfigured(current: string | null): boolean {
  if (current === null) return false;
  // OpenDesign owns the TOML edit; this parser is only a read-only status check.
  const parsed = parseToml(current) as Record<string, unknown>;
  const servers = parsed.mcp_servers;
  if (servers === undefined) return false;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Codex mcp_servers must be a table');
  return Object.hasOwn(servers, MCP_NAME);
}

function cliEntry(current: string | null, cli: OpenDesignCli): unknown | null {
  if (current === null) return null;
  if (cli === 'claude') {
    const parsed = JSON.parse(current) as Record<string, unknown>;
    const servers = parsed.mcpServers;
    if (servers === undefined) return null;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Claude mcpServers must be an object');
    return Object.hasOwn(servers, MCP_NAME) ? (servers as Record<string, unknown>)[MCP_NAME] : null;
  }
  const parsed = parseToml(current) as Record<string, unknown>;
  const servers = parsed.mcp_servers;
  if (servers === undefined) return null;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Codex mcp_servers must be a table');
  return Object.hasOwn(servers, MCP_NAME) ? (servers as Record<string, unknown>)[MCP_NAME] : null;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function entryHash(value: unknown | null): string | null {
  return value === null ? null : createHash('sha256').update(canonical(value)).digest('hex');
}

async function journalRead(stateFile: string): Promise<Journal | null> {
  const current = await readSafe(stateFile);
  if (current === null) return null;
  if (Buffer.byteLength(current) > MAX_JOURNAL_BYTES) throw new Error('OpenDesign integration journal exceeds size limit');
  const value = JSON.parse(current) as { schema?: unknown; managed?: unknown };
  if (value.schema === 2 && Array.isArray(value.managed) && value.managed.length <= 2 &&
      value.managed.every(cli => cli === 'claude' || cli === 'codex') && new Set(value.managed).size === value.managed.length)
    return { schema: 3, managed: (value.managed as OpenDesignCli[]).map(cli => ({ cli, entryHash: null })) };
  if (value.schema !== 3 || !Array.isArray(value.managed) || value.managed.length > 2 ||
      value.managed.some(row => !row || typeof row !== 'object' ||
        ((row as { cli?: unknown }).cli !== 'claude' && (row as { cli?: unknown }).cli !== 'codex') ||
        ((row as { entryHash?: unknown }).entryHash !== null && !/^[a-f0-9]{64}$/.test(String((row as { entryHash?: unknown }).entryHash)))) ||
      new Set(value.managed.map(row => (row as { cli: string }).cli)).size !== value.managed.length)
    throw new Error('Invalid OpenDesign integration journal');
  return value as Journal;
}

async function journalWrite(stateFile: string, journal: Journal): Promise<void> {
  const absolute = path.resolve(stateFile);
  const directory = path.dirname(absolute);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const problem = await pathProblem(absolute);
  if (problem) throw new Error('OpenDesign integration state is unsafe');
  const temporary = `${absolute}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(journal)}\n`, { flag: 'wx', mode: 0o600 });
    await fs.rename(temporary, absolute);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

type CliAction = 'install' | 'uninstall' | 'print';
type Runner = (input: { executable: string; args: string[]; home: string }) => Promise<string>;

async function runOpenDesignCli(input: { executable: string; args: string[]; home: string }): Promise<string> {
  const detected = await detectOpenDesignExecutable({ env: { ...process.env, HOME: input.home, USERPROFILE: input.home } });
  if (!detected || path.resolve(detected.command) !== path.resolve(input.executable)) throw new Error(UNAVAILABLE);
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(input.executable, input.args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: openDesignEnvironment({ ...process.env, HOME: input.home, USERPROFILE: input.home }) });
    } catch { reject(new Error(UNAVAILABLE)); return; }
    let output = '';
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(output);
    };
    const collect = (chunk: Buffer | string): void => {
      output += String(chunk);
      if (Buffer.byteLength(output) > MAX_OUTPUT_BYTES) {
        child.kill();
        finish(new Error(UNAVAILABLE));
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const timer = setTimeout(() => { child.kill(); finish(new Error(UNAVAILABLE)); }, 15_000);
    timer.unref?.();
    child.once('error', () => finish(new Error(UNAVAILABLE)));
    child.once('close', code => code === 0 ? finish() : finish(new Error(UNAVAILABLE)));
  });
}

async function invoke(input: { executable: OpenDesignExecutable; home: string; cli: OpenDesignCli; action: CliAction; runner: Runner }): Promise<string> {
  const args = ['mcp', 'install', CLI_AGENT[input.cli]];
  if (input.action === 'print') args.push('--print');
  if (input.action === 'uninstall') args.push('--uninstall');
  return input.runner({ executable: input.executable.command, args, home: input.home });
}

export async function planOpenDesignCli(home: string, stateFile: string): Promise<OpenDesignCliPlan> {
  const journal = await journalRead(stateFile);
  const managed = new Map((journal?.managed ?? []).map(row => [row.cli, row.entryHash]));
  const result: OpenDesignCliTarget[] = [];
  for (const target of targets(home)) {
    try {
      const contents = await readSafe(target.file);
      const configured = target.cli === 'claude' ? claudeConfigured(contents) : codexConfigured(contents);
      if (managed.has(target.cli)) result.push({ cli: target.cli, path: target.file,
        state: configured && managed.get(target.cli) !== null && entryHash(cliEntry(contents, target.cli)) === managed.get(target.cli) ? 'managed' : 'changed' });
      else result.push(configured
        ? { cli: target.cli, path: target.file, state: 'configured' }
        : { cli: target.cli, path: target.file, state: contents === null ? 'missing' : 'ready' });
    } catch (error) { result.push({ cli: target.cli, path: target.file, state: 'unsafe', reason: error instanceof Error ? error.message : 'Cannot inspect config safely' }); }
  }
  return { targets: result };
}

async function applyOpenDesignCliUnlocked(input: {
  home: string; stateFile: string; selected: OpenDesignCli[]; executable: OpenDesignExecutable; confirmed: boolean; runner?: Runner;
}): Promise<OpenDesignCliResult> {
  if (!input.confirmed) throw new Error('OpenDesign CLI configuration requires explicit confirmation');
  if (!path.isAbsolute(input.home) || !path.isAbsolute(input.stateFile)) throw new Error('OpenDesign paths must be absolute');
  if (!input.selected.length || input.selected.length > 2 || new Set(input.selected).size !== input.selected.length)
    throw new Error('Select Claude, Codex or both once');
  const runner = input.runner ?? runOpenDesignCli;
  const journal = await journalRead(input.stateFile) ?? { schema: 3 as const, managed: [] };
  const plan = await planOpenDesignCli(input.home, input.stateFile);
  const applied: OpenDesignCli[] = [];
  const skipped: Array<{ cli: OpenDesignCli; reason: string }> = [];
  for (const cli of input.selected) {
    const target = plan.targets.find(row => row.cli === cli)!;
    if (target.state === 'unsafe' || target.state === 'configured' || target.state === 'managed' || target.state === 'changed') {
      skipped.push({ cli, reason: target.reason ?? 'Existing OpenDesign configuration was preserved.' });
      continue;
    }
    try {
      await invoke({ executable: input.executable, home: input.home, cli, action: 'print', runner });
      const beforeInstall = await readSafe(target.path);
      if (cli === 'claude' ? claudeConfigured(beforeInstall) : codexConfigured(beforeInstall)) {
        skipped.push({ cli, reason: 'OpenDesign was configured after the setup check; the existing entry was preserved.' });
        continue;
      }
      await invoke({ executable: input.executable, home: input.home, cli, action: 'install', runner });
      const updated = await readSafe(target.path);
      const configured = cli === 'claude' ? claudeConfigured(updated) : codexConfigured(updated);
      if (!configured) throw new Error(UNAVAILABLE);
      const installedHash = entryHash(cliEntry(updated, cli));
      if (!installedHash) throw new Error(UNAVAILABLE);
      if (!journal.managed.some(row => row.cli === cli)) journal.managed.push({ cli, entryHash: installedHash });
      await journalWrite(input.stateFile, journal);
      applied.push(cli);
    } catch (error) {
      // A CLI may report failure after it has written its config. Keep enough ownership
      // state to let the official uninstall command clean that partial installation.
      try {
        const afterFailure = await readSafe(target.path);
        if (cli === 'claude' ? claudeConfigured(afterFailure) : codexConfigured(afterFailure)) {
          const hash = entryHash(cliEntry(afterFailure, cli));
          if (hash && !journal.managed.some(row => row.cli === cli)) journal.managed.push({ cli, entryHash: hash });
          await journalWrite(input.stateFile, journal);
        }
      } catch { /* Leave the original CLI failure visible; never guess about unsafe state. */ }
      skipped.push({ cli, reason: error instanceof Error ? error.message : UNAVAILABLE });
    }
  }
  return { applied, skipped };
}

export function applyOpenDesignCli(input: {
  home: string; stateFile: string; selected: OpenDesignCli[]; executable: OpenDesignExecutable; confirmed: boolean; runner?: Runner;
}): Promise<OpenDesignCliResult> {
  return withOperationLock(input.stateFile, () => applyOpenDesignCliUnlocked(input));
}

async function undoOpenDesignCliUnlocked(home: string, stateFile: string, executable: OpenDesignExecutable, runner: Runner): Promise<{ restored: OpenDesignCli[]; skipped: Array<{ cli: OpenDesignCli; reason: string }> }> {
  if (!path.isAbsolute(home) || !path.isAbsolute(stateFile)) throw new Error('OpenDesign paths must be absolute');
  const journal = await journalRead(stateFile);
  if (!journal) return { restored: [], skipped: [] };
  const allowed = new Map(targets(home).map(target => [target.cli, target.file]));
  const restored: OpenDesignCli[] = [];
  const skipped: Array<{ cli: OpenDesignCli; reason: string }> = [];
  for (const ownership of [...journal.managed]) {
    const { cli } = ownership;
    const file = allowed.get(cli)!;
    try {
      const current = await readSafe(file);
      const configured = cli === 'claude' ? claudeConfigured(current) : codexConfigured(current);
      const currentHash = entryHash(cliEntry(current, cli));
      if (configured && (!ownership.entryHash || currentHash !== ownership.entryHash)) {
        skipped.push({ cli, reason: 'OpenDesign entry changed since setup; it was preserved.' });
        continue;
      }
      if (configured) await invoke({ executable, home, cli, action: 'uninstall', runner });
      const after = await readSafe(file);
      const remains = cli === 'claude' ? claudeConfigured(after) : codexConfigured(after);
      if (remains) throw new Error(UNAVAILABLE);
      journal.managed = journal.managed.filter(item => item.cli !== cli);
      await journalWrite(stateFile, journal);
      restored.push(cli);
    } catch (error) {
      skipped.push({ cli, reason: error instanceof Error ? error.message : UNAVAILABLE });
    }
  }
  if (journal.managed.length === 0) await fs.rm(stateFile, { force: true });
  return { restored, skipped };
}

export function undoOpenDesignCli(home: string, stateFile: string, executable: OpenDesignExecutable, runner: Runner = runOpenDesignCli): Promise<{ restored: OpenDesignCli[]; skipped: Array<{ cli: OpenDesignCli; reason: string }> }> {
  return withOperationLock(stateFile, () => undoOpenDesignCliUnlocked(home, stateFile, executable, runner));
}
