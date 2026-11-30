/** Owns the optional local claude-mem process for this app's private data directory. */
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { mkdirSync, lstatSync, chmodSync } from 'node:fs';
import { logInfo, logWarn } from '../logger.js';
import { activateClaudeMemWorker, claudeMemHealth, claudeMemWorkerLauncherFailed, packagedClaudeMemOptions, persistClaudeMemTelemetryOptOut,
  readClaudeMemWorkerPid, type ClaudeMemRunning } from './claude-mem-worker.js';
import { configureClaudeMemImport, configureClaudeMemImportDeletionEvidence, startClaudeMemAutoImport, stopClaudeMemAutoImport, waitForClaudeMemImportIdle } from './claude-mem-import.js';
import { configureClaudeMemRecall, retryClaudeMemSavedMemorySync } from './recall.js';
import { createClaudeMemClient } from './claude-mem-client.js';
import { markClaudeMemDeletionJournalActivated } from './claude-mem-deletion-journal.js';
import { applyClaudeMemHooks, migrateClaudeMemHookPrivacy, planClaudeMemHooks, undoClaudeMemHooks, type ClaudeMemCli, type ClaudeMemHookTarget } from './claude-mem-hooks.js';
import type { ClaudeMemObserverSettings } from '../../shared/brain.js';

export const CLAUDE_MEM_PORT = 37_777;
export type ClaudeMemRuntimeState = 'disabled' | 'unsupported' | 'starting' | 'healthy' | 'failed' | 'stopped';
export interface ClaudeMemRuntimeStatus {
  state: ClaudeMemRuntimeState;
  enabled: boolean;
  cliHooks: Record<ClaudeMemCli, 'connected' | 'not-connected' | 'partially-connected' | 'changed' | 'unsupported'>;
  searchAvailable: boolean;
}

let running: ClaudeMemRunning | null = null;
let starting: Promise<ClaudeMemRuntimeStatus> | null = null;
let degrading: Promise<void> | null = null;
let stopping: Promise<void> | null = null;
let stoppingOwner: ClaudeMemRunning | null = null;
let stopFailure: unknown = null;
let configuredEnabled = false;
let lastState: ClaudeMemRuntimeState = 'stopped';
let lifecycleEpoch = 0;
let configuredHome = '';
let configuredPackageRoot = '';
let configuredDataDir = '';
let lastRuntimeInput: Omit<Parameters<typeof startClaudeMemRuntime>[0], 'observerSettings'> | null = null;

const CLI_HOOK_JOURNAL = 'cli-hooks.json';
const CLI_EXPECTED_TARGETS: Record<ClaudeMemCli, string[]> = {
  claude: ['claude-settings'], codex: ['codex-hooks', 'codex-config'], opencode: ['opencode-plugin', 'opencode-config']
};

async function detachMemoryIntegration(): Promise<void> {
  configureClaudeMemRecall(null);
  configureClaudeMemImport(null);
  await waitForClaudeMemImportIdle();
}

/** Keep the owner published until its stop is proven complete. All teardown paths share this promise. */
function stopOwnedWorker(owner: ClaudeMemRunning): Promise<void> {
  if (running !== owner) return Promise.resolve();
  if (stopping && stoppingOwner === owner) return stopping;
  stoppingOwner = owner;
  const operation = (async () => {
    stopClaudeMemAutoImport();
    configureClaudeMemRecall(null);
    configureClaudeMemImport(null);
    await waitForClaudeMemImportIdle();
    await owner.stop();
    if (running === owner) running = null;
    stopFailure = null;
  })();
  stopping = operation.then(() => undefined, error => {
    stopFailure = error;
    lastState = 'failed';
    throw error;
  }).finally(() => {
    stopping = null;
    stoppingOwner = null;
  });
  return stopping;
}

async function failedRuntimeStatus(): Promise<ClaudeMemRuntimeStatus> {
  return { state: 'failed', enabled: configuredEnabled, cliHooks: await claudeMemCliHookStatus(), searchAvailable: false };
}

function safeDataDir(userData: string): string {
  const folder = path.join(userData, 'brain', 'claude-mem');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const info = lstatSync(folder);
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0)
    throw new Error('Unsafe claude-mem data directory');
  chmodSync(folder, 0o700);
  return folder;
}

function packageRoot(appPath: string, resourcesPath: string, packaged: boolean): string {
  return packaged ? path.join(resourcesPath, 'claude-mem') : path.join(appPath, 'resources', 'packaging', 'claude-mem', 'linux', process.arch);
}

/** Starts only the bundled Linux x64 runtime. CLI hook state is reported separately. */
export async function startClaudeMemRuntime(input: {
  enabled: boolean; userData: string; appPath: string; resourcesPath: string; packaged: boolean;
  observerSettings?: ClaudeMemObserverSettings;
  platform?: NodeJS.Platform; arch?: string; home?: string;
}): Promise<ClaudeMemRuntimeStatus> {
  const epoch = lifecycleEpoch;
  // Do not publish new configuration while a previous owner is stopping.
  const pendingStop = stopping;
  if (pendingStop) {
    try { await pendingStop; } catch { return failedRuntimeStatus(); }
  }
  const pendingDegrade = degrading;
  if (pendingDegrade) {
    try { await pendingDegrade; } catch { return failedRuntimeStatus(); }
  }
  if (stopFailure) return failedRuntimeStatus();
  if (epoch !== lifecycleEpoch) return { state: lastState, enabled: configuredEnabled,
    cliHooks: await claudeMemCliHookStatus(), searchAvailable: lastState === 'healthy' };
  const { observerSettings: _observerSettings, ...runtimeInput } = input;
  lastRuntimeInput = runtimeInput;
  configuredEnabled = input.enabled;
  configuredHome = input.home ?? os.homedir();
  configuredPackageRoot = packageRoot(input.appPath, input.resourcesPath, input.packaged);
  configuredDataDir = path.join(input.userData, 'brain', 'claude-mem');
  configureClaudeMemImportDeletionEvidence(path.join(configuredDataDir, 'chat-marks-import.json'),
    path.join(configuredDataDir, 'chat-marks-deletion-journal.json'));
  // Existing CLI hooks may outlive a worker upgrade. Repair privacy settings only
  // when the app's private journal proves ownership and the installed bytes still
  // match its recorded hash; never install hooks as a side effect of startup.
  try {
    const migration = await migrateClaudeMemHookPrivacy(journalPath(), hookOptions());
    if (migration.owned) {
      await persistClaudeMemTelemetryOptOut(configuredDataDir);
      for (const id of migration.updated) logInfo(`brain claude-mem: privacy settings migrated for ${id}`);
      for (const item of migration.skipped) logWarn(`brain claude-mem: privacy migration skipped ${item.id}: ${item.reason}`);
    }
  } catch { logWarn('brain claude-mem: CLI hook privacy migration unavailable'); }
  if (epoch !== lifecycleEpoch) return { state: lastState, enabled: configuredEnabled,
    cliHooks: await claudeMemCliHookStatus(), searchAvailable: lastState === 'healthy' };
  if (!input.enabled) {
    await stopClaudeMemRuntime();
    configuredEnabled = false;
    lastState = 'disabled';
    return claudeMemRuntimeStatus();
  }
  if ((input.platform ?? process.platform) !== 'linux' || (input.arch ?? process.arch) !== 'x64') {
    lastState = 'unsupported';
    return claudeMemRuntimeStatus();
  }
  if (running) return claudeMemRuntimeStatus();
  if (starting) return starting;
  lastState = 'starting';
  starting = (async () => {
    try {
      const root = configuredPackageRoot;
      const dataDir = safeDataDir(input.userData);
      const owner = await activateClaudeMemWorker(packagedClaudeMemOptions(root, dataDir, CLAUDE_MEM_PORT, true, input.observerSettings));
      running = owner;
      if (epoch !== lifecycleEpoch) {
        await stopOwnedWorker(owner);
        lastState = configuredEnabled ? 'stopped' : 'disabled';
        return claudeMemRuntimeStatus();
      }
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        if (epoch !== lifecycleEpoch) {
          await stopOwnedWorker(owner);
          lastState = configuredEnabled ? 'stopped' : 'disabled';
          return claudeMemRuntimeStatus();
        }
        if (claudeMemWorkerLauncherFailed(owner.child)) throw new Error('claude-mem worker launcher failed');
        const workerPid = await readClaudeMemWorkerPid(dataDir);
        if (workerPid !== null && await claudeMemHealth(CLAUDE_MEM_PORT, healthExpectation(dataDir))) {
          if (epoch !== lifecycleEpoch) {
            await stopOwnedWorker(owner);
            lastState = configuredEnabled ? 'stopped' : 'disabled';
            return claudeMemRuntimeStatus();
          }
          const client = createClaudeMemClient(`http://127.0.0.1:${CLAUDE_MEM_PORT}`);
          // This proof is outside brain.sqlite and precedes every possible export.
          // If SQLite later disappears, deletion remains discoverable and visible.
          markClaudeMemDeletionJournalActivated();
          configureClaudeMemRecall(client);
          void retryClaudeMemSavedMemorySync().catch(() => undefined);
          configureClaudeMemImport({
            checkpointFile: path.join(dataDir, 'chat-marks-import.json'),
            sink: client.save,
            deleteSink: client.deleteObservation,
            discoverSink: client.discoverSessionObservations,
            viewerUrl: `http://127.0.0.1:${CLAUDE_MEM_PORT}/`
          });
          // Import is resumed only after this runtime's worker passes its health check.
          // The import owner runs one bounded batch per low-priority continuation.
          startClaudeMemAutoImport();
          lastState = 'healthy';
          logInfo('brain claude-mem: worker healthy on loopback');
          return claudeMemRuntimeStatus();
        }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      await stopOwnedWorker(owner);
      lastState = 'failed';
      logWarn('brain claude-mem: worker did not become healthy');
    } catch {
      const owner = running;
      if (owner) {
        try { await stopOwnedWorker(owner); }
        catch { logWarn('brain claude-mem: worker startup cleanup remains owned and blocked'); }
      } else await detachMemoryIntegration();
      lastState = epoch === lifecycleEpoch ? 'failed' : configuredEnabled ? 'stopped' : 'disabled';
      logWarn('brain claude-mem: worker startup failed');
    }
    return claudeMemRuntimeStatus();
  })().finally(() => { starting = null; });
  return starting;
}

/** Restart the app-owned worker after an explicitly consented observer key is saved. */
export async function restartClaudeMemRuntime(observerSettings: ClaudeMemObserverSettings): Promise<ClaudeMemRuntimeStatus> {
  if (!lastRuntimeInput) throw new Error('claude-mem runtime has not been initialized');
  const runtimeInput = lastRuntimeInput;
  await stopClaudeMemRuntime();
  return startClaudeMemRuntime({ ...runtimeInput, enabled: configuredEnabled, observerSettings });
}

/** Revoke the current observer lease before acknowledging any provider/configuration switch. */
export async function reconfigureClaudeMemRuntime(input: {
  enabled: boolean; observerSettings: ClaudeMemObserverSettings;
  userData: string; appPath: string; resourcesPath: string; packaged: boolean;
}): Promise<ClaudeMemRuntimeStatus> {
  await stopClaudeMemRuntime();
  return startClaudeMemRuntime(input);
}

export async function claudeMemRuntimeStatus(): Promise<ClaudeMemRuntimeStatus> {
  if (stopping || stopFailure) return failedRuntimeStatus();
  const observedOwner = running;
  const observedEpoch = lifecycleEpoch;
  if (!configuredEnabled) lastState = 'disabled';
  else if (observedOwner && !starting) {
    const healthy = !claudeMemWorkerLauncherFailed(observedOwner.child) &&
      await claudeMemHealth(CLAUDE_MEM_PORT, healthExpectation(configuredDataDir));
    // Health belongs to the owner and lifecycle epoch observed before the await.
    // A concurrent stop invalidates it, even if the old endpoint answered healthy.
    if (stopping || stopFailure || running !== observedOwner || lifecycleEpoch !== observedEpoch)
      return failedRuntimeStatus();
    if (healthy) lastState = 'healthy';
    else await degradeClaudeMemRuntime(observedOwner);
  }
  const cliHooks = await claudeMemCliHookStatus();
  if (stopping || stopFailure || running !== observedOwner || lifecycleEpoch !== observedEpoch)
    return failedRuntimeStatus();
  return { state: lastState, enabled: configuredEnabled, cliHooks, searchAvailable: lastState === 'healthy' };
}

function healthExpectation(dataDir: string) {
  return {
    dataDir,
    bunPath: path.join(configuredPackageRoot, 'bun'),
    workerPath: path.join(configuredPackageRoot, 'plugin', 'scripts', 'worker-service.cjs')
  };
}

/** A dead/unowned worker must not leave recall, import or its observer lease attached. */
async function degradeClaudeMemRuntime(expectedOwner: ClaudeMemRunning): Promise<void> {
  if (degrading) return degrading;
  degrading = (async () => {
    if (running !== expectedOwner) return;
    lastState = 'failed';
    try { await stopOwnedWorker(expectedOwner); }
    catch { logWarn('brain claude-mem: failed worker cleanup was incomplete; ownership retained'); }
  })().finally(() => { degrading = null; });
  return degrading;
}

function hookOptions() {
  if (!configuredHome || !configuredDataDir || !configuredPackageRoot) throw new Error('claude-mem runtime has not been configured');
  return { home: configuredHome, bunPath: path.join(configuredPackageRoot, 'bun'),
    workerPath: path.join(configuredPackageRoot, 'plugin', 'scripts', 'worker-service.cjs'),
    dataDir: configuredDataDir, port: CLAUDE_MEM_PORT };
}
function journalPath(): string { return path.join(configuredDataDir, CLI_HOOK_JOURNAL); }
async function requireHealthyWorker(): Promise<void> {
  const owner = running;
  const epoch = lifecycleEpoch;
  const status = await claudeMemRuntimeStatus();
  if (status.state !== 'healthy' || stopping || stopFailure || !owner || running !== owner || lifecycleEpoch !== epoch)
    throw new Error('Activate the healthy claude-mem worker before managing CLI hooks');
}

export interface ClaudeMemCliHooksPlan {
  targets: ClaudeMemHookTarget[];
  unsupported: Array<{ cli: ClaudeMemCli; reason: string }>;
}
export async function claudeMemCliHooksPlan(selected: ClaudeMemCli[]): Promise<ClaudeMemCliHooksPlan> {
  await requireHealthyWorker();
  validateSelectedCliHooks(selected);
  const plan = await planClaudeMemHooks(hookOptions());
  return { targets: plan.targets.filter(target => selected.includes(target.cli)), unsupported: [] };
}

export function validateSelectedCliHooks(selected: unknown): asserts selected is ClaudeMemCli[] {
  if (!Array.isArray(selected) || selected.length < 1 || selected.length > 3 || new Set(selected).size !== selected.length ||
      selected.some(value => value !== 'claude' && value !== 'codex' && value !== 'opencode'))
    throw new Error('Select one or more supported CLI integrations');
}

export async function applyClaudeMemCliHooks(selected: ClaudeMemCli[]): Promise<{ applied: string[]; skipped: Array<{ id: string; reason: string }> }> {
  await requireHealthyWorker();
  validateSelectedCliHooks(selected);
  return applyClaudeMemHooks({ options: hookOptions(), selected, confirmed: true, stateFile: journalPath() });
}

export async function undoClaudeMemCliHooks(): Promise<{ restored: string[]; skipped: Array<{ id: string; reason: string }> }> {
  if (!configuredDataDir || !configuredHome || !configuredPackageRoot) throw new Error('claude-mem runtime has not been configured');
  const file = journalPath();
  const result = await undoClaudeMemHooks(file, hookOptions());
  if (result.skipped.length === 0) {
    try {
      const info = await fs.lstat(file);
      if (info.isFile() && !info.isSymbolicLink()) await fs.rm(file);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return result;
}

type HookJournal = { schema?: unknown; snapshots?: Array<{ id?: unknown; cli?: unknown; file?: unknown; afterHash?: unknown }> };
async function cliHookConnected(cli: ClaudeMemCli): Promise<ClaudeMemRuntimeStatus['cliHooks'][ClaudeMemCli]> {
  if (!configuredDataDir) return 'not-connected';
  let journal: HookJournal;
  try {
    const file = journalPath();
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 256 * 1024) return 'changed';
    journal = JSON.parse(await fs.readFile(file, 'utf8')) as HookJournal;
  } catch { return 'not-connected'; }
  if (journal.schema !== 1 || !Array.isArray(journal.snapshots)) return 'changed';
  const expected = CLI_EXPECTED_TARGETS[cli];
  const snapshots = journal.snapshots.filter(snapshot => snapshot.cli === cli && typeof snapshot.id === 'string' && typeof snapshot.file === 'string');
  if (!snapshots.length) return 'not-connected';
  let matching = 0;
  let changed = false;
  for (const id of expected) {
    const snapshot = snapshots.find(row => row.id === id);
    if (!snapshot || typeof snapshot.file !== 'string' || typeof snapshot.afterHash !== 'string') continue;
    try {
      const info = await fs.lstat(snapshot.file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024) { changed = true; continue; }
      const digest = createHash('sha256').update(await fs.readFile(snapshot.file)).digest('hex');
      if (digest === snapshot.afterHash) matching++;
      else changed = true;
    } catch { changed = true; }
  }
  if (changed) return 'changed';
  return matching === expected.length ? 'connected' : matching ? 'partially-connected' : 'not-connected';
}
export async function claudeMemCliHookStatus(): Promise<ClaudeMemRuntimeStatus['cliHooks']> {
  return { claude: await cliHookConnected('claude'), codex: await cliHookConnected('codex'), opencode: await cliHookConnected('opencode') };
}

/** Stop only this app-owned worker; its private HOME contains its daemon pid/database. */
export async function stopClaudeMemRuntime(): Promise<void> {
  if (stopping) {
    lifecycleEpoch++;
    lastState = 'failed';
    try {
      await stopping;
      lastState = configuredEnabled ? 'stopped' : 'disabled';
      return;
    } catch (error) {
      logWarn('brain claude-mem: worker shutdown failed; ownership retained');
      throw error;
    }
  }
  lifecycleEpoch++;
  lastState = 'failed';
  const pending = starting;
  if (pending) await pending.catch(() => undefined);
  const pendingDegrade = degrading;
  if (pendingDegrade) await pendingDegrade;
  const current = running;
  if (current) {
    try {
      await stopOwnedWorker(current);
      lastState = configuredEnabled ? 'stopped' : 'disabled';
    }
    catch (error) { logWarn('brain claude-mem: worker shutdown failed; ownership retained'); throw error; }
  } else {
    await detachMemoryIntegration();
    lastState = configuredEnabled ? 'stopped' : 'disabled';
  }
}
