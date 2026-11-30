/** OpenDesign CLI inspection with fail-closed mutation until the filesystem has true CAS. */
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { OpenDesignExecutable } from './open-design.js';

export type OpenDesignCli = 'claude' | 'codex';
export type OpenDesignCliState = 'missing' | 'ready' | 'configured' | 'managed' | 'changed' | 'unsafe' | 'unavailable';
export interface OpenDesignCliTarget { cli: OpenDesignCli; state: OpenDesignCliState; path: string; reason?: string }
export interface OpenDesignCliPlan { targets: OpenDesignCliTarget[] }
export interface OpenDesignCliResult { applied: OpenDesignCli[]; skipped: Array<{ cli: OpenDesignCli; reason: string }> }
interface Snapshot { cli: OpenDesignCli; file: string; existed: boolean; backupFile?: string; beforeHash: string | null; afterHash: string }
interface Journal { schema: 1; snapshots: Snapshot[] }
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MCP_NAME = 'open-design';
const CONDITIONAL_WRITE_UNAVAILABLE = 'Safe automatic CLI file updates are unavailable; no files were changed.';
const CONDITIONAL_DELETE_UNAVAILABLE = 'Safe automatic restore or deletion is unavailable; the current file, journal, and backup were preserved.';
const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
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
  const parsed = parseToml(current) as Record<string, unknown>;
  const servers = parsed.mcp_servers;
  if (servers === undefined) return false;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Codex mcp_servers must be a table');
  return Object.hasOwn(servers, MCP_NAME);
}

async function journalRead(stateFile: string): Promise<Journal | null> {
  const current = await readSafe(stateFile);
  if (current === null) return null;
  if (Buffer.byteLength(current) > MAX_CONFIG_BYTES) throw new Error('OpenDesign integration journal exceeds size limit');
  const value = JSON.parse(current) as Journal;
  if (value.schema !== 1 || !Array.isArray(value.snapshots) || value.snapshots.length > 2) throw new Error('Invalid OpenDesign integration journal');
  return value;
}

export async function planOpenDesignCli(home: string, stateFile: string): Promise<OpenDesignCliPlan> {
  const journal = await journalRead(stateFile);
  const managed = new Map((journal?.snapshots ?? []).map(row => [row.cli, row]));
  const result: OpenDesignCliTarget[] = [];
  for (const target of targets(home)) {
    try {
      const contents = await readSafe(target.file);
      const snapshot = managed.get(target.cli);
      if (snapshot) {
        result.push({ cli: target.cli, path: target.file, state: 'unavailable', reason: CONDITIONAL_DELETE_UNAVAILABLE });
      } else {
        const configured = target.cli === 'claude' ? claudeConfigured(contents) : codexConfigured(contents);
        result.push(configured
          ? { cli: target.cli, path: target.file, state: 'configured' }
          : { cli: target.cli, path: target.file, state: 'unavailable', reason: CONDITIONAL_WRITE_UNAVAILABLE });
      }
    } catch (error) { result.push({ cli: target.cli, path: target.file, state: 'unsafe', reason: error instanceof Error ? error.message : 'Cannot inspect config safely' }); }
  }
  return { targets: result };
}

async function applyOpenDesignCliUnlocked(input: {
  home: string; stateFile: string; selected: OpenDesignCli[]; executable: OpenDesignExecutable; confirmed: boolean;
}): Promise<OpenDesignCliResult> {
  if (!input.confirmed) throw new Error('OpenDesign CLI configuration requires explicit confirmation');
  if (!path.isAbsolute(input.home) || !path.isAbsolute(input.stateFile)) throw new Error('OpenDesign paths must be absolute');
  if (!input.selected.length || input.selected.length > 2 || new Set(input.selected).size !== input.selected.length)
    throw new Error('Select Claude, Codex or both once');
  // A read-then-rename is not compare-and-swap: Claude/Codex can replace the file in
  // the gap between readSafe() and rename(). operationTails only coordinates this
  // process, and those external writers do not honor an advisory sidecar lock. Node's
  // portable fs API has no replace-if-inode/content-matches primitive, so fail closed.
  throw new Error(CONDITIONAL_WRITE_UNAVAILABLE);
}

export function applyOpenDesignCli(input: {
  home: string; stateFile: string; selected: OpenDesignCli[]; executable: OpenDesignExecutable; confirmed: boolean;
}): Promise<OpenDesignCliResult> {
  return withOperationLock(input.stateFile, () => applyOpenDesignCliUnlocked(input));
}

async function undoOpenDesignCliUnlocked(home: string, stateFile: string): Promise<{ restored: OpenDesignCli[]; skipped: Array<{ cli: OpenDesignCli; reason: string }> }> {
  if (!path.isAbsolute(home) || !path.isAbsolute(stateFile)) throw new Error('OpenDesign paths must be absolute');
  const journal = await journalRead(stateFile);
  if (!journal) return { restored: [], skipped: [] };
  const allowed = new Map(targets(home).map(target => [target.cli, path.resolve(target.file)]));
  const backupRoot = `${path.resolve(`${stateFile}.backups`)}${path.sep}`;
  const restored: OpenDesignCli[] = [];
  const skipped: Array<{ cli: OpenDesignCli; reason: string }> = [];
  for (const row of journal.snapshots) {
    if ((row.cli !== 'claude' && row.cli !== 'codex') || allowed.get(row.cli) !== path.resolve(row.file) ||
        !/^[a-f0-9]{64}$/.test(row.afterHash) || (row.beforeHash !== null && !/^[a-f0-9]{64}$/.test(row.beforeHash)) ||
        (row.existed && (!row.backupFile || !path.resolve(row.backupFile).startsWith(backupRoot) ||
          !path.basename(row.backupFile).startsWith(`${row.cli}-`) || !row.backupFile.endsWith('.bak'))) ||
        (!row.existed && row.backupFile !== undefined)) throw new Error('Invalid integration journal target');
    const current = await readSafe(row.file);
    if (row.existed) {
      const backup = await readSafe(row.backupFile!);
      if (backup === null || hash(backup) !== row.beforeHash) throw new Error('Safety backup is missing or changed');
    }
    if ((current === null ? null : hash(current)) === row.beforeHash) restored.push(row.cli);
    else skipped.push({ cli: row.cli, reason: CONDITIONAL_DELETE_UNAVAILABLE });
  }
  // The same TOCTOU applies to restoring a backup with rename and to removing a
  // file created by setup with unlink. Keep the journal/backups so a future version
  // with a conditional filesystem primitive can safely finish the undo.
  return { restored, skipped };

}

export function undoOpenDesignCli(home: string, stateFile: string): Promise<{ restored: OpenDesignCli[]; skipped: Array<{ cli: OpenDesignCli; reason: string }> }> {
  return withOperationLock(stateFile, () => undoOpenDesignCliUnlocked(home, stateFile));
}
