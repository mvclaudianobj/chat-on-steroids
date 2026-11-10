/** Mesh-LLM phase 1: one independent, loopback-only process. No discovery or peers. */
import { app, dialog, BrowserWindow } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, mkdir, mkdtemp, lstat, readdir, rename, rm, chmod, copyFile, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { MARKS_MODULE_SOURCES } from '../shared/module-sources.js';
import type { MarksModuleState } from '../shared/modules.js';
import { mainText } from './main-texts.js';
import { startMeshBridge, MESH_PROXY_PORT, MESH_RESOURCE_LIMITS, type MeshBridgeHandle } from './mesh-llm-bridge.js';

const run = promisify(execFile);
export const MESH_BASE_URL = 'http://127.0.0.1:9337/v1';
const VERSION = 'v0.77.0';
const ASSET = 'mesh-llm-v0.77.0-x86_64-unknown-linux-gnu.tar.gz';
/** Official GitHub release asset digest; upgrades require review of a new release and digest. */
const SHA256 = '775ee7611a99da18b14cb2eebe81a8e278b83809273ea70a27c898304fc12940';
const URL = `https://github.com/Mesh-LLM/mesh-llm/releases/download/${VERSION}/${ASSET}`;
const MAX_ARCHIVE = 90 * 1024 * 1024;
const MAX_EXPANDED_ARCHIVE = 256 * 1024 * 1024;
const MAX_ARCHIVE_FILE = 128 * 1024 * 1024;
const MAX_GGUF_BYTES = 24 * 1024 * 1024 * 1024;
const DISK_RESERVE_BYTES = 2 * 1024 * 1024 * 1024;
const CONFIG = 'model.json';
export type MeshCommand = 'install' | 'update' | 'configure' | 'start' | 'stop' | 'restart';

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}

type ReleaseIdentity = { dev: number; ino: number };
function matchesRelease(stat: Stats | null, identity: ReleaseIdentity): boolean {
  return !!stat && stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === identity.dev && stat.ino === identity.ino;
}

async function writeDurableFile(file: string, contents: string): Promise<void> {
  const handle = await open(file, 'wx', 0o600);
  try { await handle.writeFile(contents, 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
  await syncDirectory(path.dirname(file));
}

async function writeDurableJournal(root: string, data: Record<string, unknown>): Promise<void> {
  const journal = path.join(root, 'rollback.json');
  const temporary = path.join(root, `rollback-${randomUUID()}.tmp`);
  try {
    await writeDurableFile(temporary, JSON.stringify(data));
    await rename(temporary, journal);
    await syncDirectory(root);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface MeshDeps {
  root(): string;
  platform(): NodeJS.Platform;
  arch(): string;
  download(url: string, output: string): Promise<void>;
  unpack(archive: string, directory: string): Promise<void>;
  bridge?(binary: string, args: string[], cwd: string, scopeUnit: string): Promise<MeshBridgeHandle>;
  freeBytes?(directory: string): Promise<number>;
  consent?(action: MeshCommand, profile: string): Promise<boolean>;
  modelRoot?(): string;
  recoverScope?(scopeUnit: string): Promise<void>;
  supplyChainVerified?(): boolean;
  /** Test seam for filesystem failures while recovering the update ledger. */
  inspectRelease?(file: string): Promise<Stats>;
}

/** Stream to a private staging file with a hard byte cap and the pinned SHA-256. */
export async function downloadPinnedAsset(fetchImpl: typeof fetch, url: string, dest: string): Promise<void> {
  if (url !== URL) throw new Error('Unreviewed Mesh-LLM download URL.');
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(8 * 60_000) });
  if (!response.ok || !response.body) throw new Error(`Mesh-LLM download HTTP ${response.status}.`);
  if (Number(response.headers.get('content-length') || 0) > MAX_ARCHIVE) throw new Error('Mesh-LLM archive exceeds limit.');
  const handle = await open(dest, 'wx', 0o600);
  const reader = response.body.getReader();
  let total = 0;
  const hash = createHash('sha256');
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ARCHIVE) throw new Error('Mesh-LLM archive exceeds limit.');
      hash.update(value);
      await handle.writeFile(value);
    }
    if (hash.digest('hex') !== SHA256) throw new Error('Mesh-LLM release SHA-256 mismatch.');
    await handle.sync();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    await handle.close().catch(() => undefined);
    await rm(dest, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
    await handle.close().catch(() => undefined);
  }
}

/** Inspect both names and entry types before tar can write anything. */
export function validateMeshArchiveListing(names: string, verbose: string): number {
  const entries = names.trimEnd().split('\n');
  const types = verbose.trimEnd().split('\n');
  if (entries.length < 1 || entries.length > 500 || entries.length !== types.length) throw new Error('Unexpected Mesh-LLM archive members.');
  let expanded = 0;
  for (let i = 0; i < entries.length; i++) {
    const name = entries[i]!;
    const parts = name.replace(/\/$/, '').replace(/^\.\//, '').split('/');
    if (!name || name.startsWith('/') || name.includes('\\') || parts.some(bit => bit === '..' || bit === '') ||
      !/^[\w.\- /]+$/.test(name) || !['-', 'd'].includes(types[i]![0]!)) {
      throw new Error('Unsafe Mesh-LLM archive member.');
    }
    if (types[i]![0] === '-') {
      const size = Number(types[i]!.trim().split(/\s+/)[2]);
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ARCHIVE_FILE || expanded + size > MAX_EXPANDED_ARCHIVE)
        throw new Error('Mesh-LLM expanded archive exceeds its limit.');
      expanded += size;
    }
  }
  return expanded;
}

export function addMeshExpandedBytes(current: number, next: number): number {
  if (!Number.isSafeInteger(current) || !Number.isSafeInteger(next) || current < 0 || next < 0 ||
      next > MAX_ARCHIVE_FILE || current + next > MAX_EXPANDED_ARCHIVE) {
    throw new Error('Mesh-LLM expanded archive exceeds its limit.');
  }
  return current + next;
}

export async function unpackChecked(archive: string, directory: string): Promise<void> {
  const { stdout: names } = await run('tar', ['-tzf', archive], { maxBuffer: 1024 * 1024, timeout: 30_000 });
  const { stdout: verbose } = await run('tar', ['-tvzf', archive], { maxBuffer: 1024 * 1024, timeout: 30_000 });
  validateMeshArchiveListing(names, verbose);
  await run('tar', ['-xzf', archive, '--no-same-owner', '--no-same-permissions', '-C', directory], { timeout: 120_000 });
  let expandedTotal = 0;
  const verify = async (folder: string, depth = 0): Promise<number> => {
    if (depth > 8) throw new Error('Mesh archive nesting exceeds limit.');
    let total = 0;
    for (const item of await readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, item.name);
      if (item.isSymbolicLink() || (!item.isFile() && !item.isDirectory())) throw new Error('Unsafe extracted Mesh archive entry.');
      if (item.isDirectory()) total += await verify(file, depth + 1);
      else {
        const st = await lstat(file);
        if (!st.isFile()) throw new Error('Unsafe extracted Mesh archive entry.');
        expandedTotal = addMeshExpandedBytes(expandedTotal, st.size);
        if ((total += st.size) > MAX_EXPANDED_ARCHIVE)
          throw new Error('Mesh-LLM expanded archive exceeds its limit.');
      }
    }
    return total;
  };
  await verify(directory);
}

/** Refuse a symlink at any existing directory component (including parent folders). */
async function safeParents(target: string): Promise<void> {
  if (!path.isAbsolute(target) || path.normalize(target) !== target) throw new Error('Unsafe Mesh-LLM path.');
  let current = path.parse(target).root;
  const pieces = target.slice(current.length).split(path.sep).filter(Boolean);
  for (const part of pieces.slice(0, -1)) {
    current = path.join(current, part);
    const entry = await lstat(current).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error('Unsafe Mesh-LLM ancestor (symlink or non-directory).');
  }
}

/** Open the actual inode, without following a final symlink, then cross-check its path. */
async function openVerifiedRegular(file: string) {
  await safeParents(file);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const inode = await handle.stat();
    if (!inode.isFile()) throw new Error('Unsafe Mesh-LLM non-regular file.');
    await safeParents(file);
    const entry = await lstat(file);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.dev !== inode.dev || entry.ino !== inode.ino) {
      throw new Error('Mesh-LLM file changed during verification.');
    }
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

/** Snapshot from the verified descriptor. A hardlink is NOT safe: another writer
 * can modify the same inode after launch, even if its pathname is renamed. */
async function pinInRun(source: string, dest: string, executable: boolean): Promise<void> {
  const sourceHandle = await openVerifiedRegular(source);
  try {
    const original = await sourceHandle.stat();
    try {
      // O_EXCL also prevents replacing a pre-existing file in the run directory.
      const target = await open(dest, 'wx', 0o600);
      await target.close();
      // FICLONE uses copy-on-write when the filesystem supports it; otherwise
      // Node copies bytes. The /proc path still references the opened source FD.
      await copyFile(`/proc/self/fd/${sourceHandle.fd}`, dest, constants.COPYFILE_FICLONE);
      const snapshotHandle = await open(dest, constants.O_RDONLY | constants.O_NOFOLLOW);
      try { await snapshotHandle.sync(); } finally { await snapshotHandle.close(); }
      const after = await sourceHandle.stat();
      const snapshot = await lstat(dest);
      if (original.dev !== after.dev || original.ino !== after.ino || original.size !== after.size ||
          original.mtimeMs !== after.mtimeMs || original.ctimeMs !== after.ctimeMs ||
          !snapshot.isFile() || snapshot.isSymbolicLink() || snapshot.size !== original.size) {
        throw new Error('Mesh-LLM file changed during snapshot.');
      }
      await chmod(dest, executable ? 0o500 : 0o400);
    } catch (error) {
      await rm(dest, { force: true });
      throw error;
    }
    await safeParents(dest);
    const pinned = await openVerifiedRegular(dest);
    await pinned.close();
  } finally { await sourceHandle.close(); }
}

/** No user Mesh config/environment may turn listen_all on in this process. */
export function meshRunEnvironment(cwd: string, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    HOME: cwd, XDG_CONFIG_HOME: path.join(cwd, 'config'),
    MESH_LLM_CONFIG: path.join(cwd, 'config', 'mesh.toml'),
    PATH: '/usr/bin:/bin',
    LANG: environment.LANG && /^[A-Za-z0-9_.@-]{1,64}$/.test(environment.LANG) ? environment.LANG : 'C'
  };
}

async function regular(file: string): Promise<boolean> {
  try { const handle = await openVerifiedRegular(file); await handle.close(); return true; }
  catch { return false; }
}

async function locateBinary(root: string, depth = 0): Promise<string | null> {
  if (depth > 3) return null;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Mesh-LLM archive contains a symlink.');
    const file = path.join(root, entry.name);
    if (entry.isFile() && entry.name === 'mesh-llm') return file;
    if (entry.isDirectory()) {
      const found = await locateBinary(file, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

const defaults: MeshDeps = {
  root: () => path.join(app.getPath('userData'), 'modules', 'mesh-llm'),
  platform: () => process.platform,
  arch: () => process.arch,
  download: url => Promise.reject(new Error(`Missing output file for ${url}`)),
  unpack: unpackChecked,
  bridge: (binary, args, cwd, scopeUnit) => startMeshBridge(binary, args, cwd, MESH_PROXY_PORT, scopeUnit),
  modelRoot: () => path.join(app.getPath('userData'), 'modules', 'mesh-llm', 'models'),
  freeBytes: async directory => {
    const { stdout } = await run('df', ['-Pk', directory], { timeout: 3000, maxBuffer: 4096 });
    const freeKb = Number(stdout.trim().split('\n').at(-1)?.trim().split(/\s+/)[3]);
    if (!Number.isFinite(freeKb) || freeKb < 0) throw new Error('Cannot determine free disk space; Mesh operation refused.');
    return freeKb * 1024;
  },
  consent: async (action, profile) => {
    const owner = BrowserWindow.getFocusedWindow();
    const options = { type: 'warning' as const, buttons: [mainText('Cancel'), mainText('Authorize')], defaultId: 0, cancelId: 0,
      title: mainText('Authorize local Mesh-LLM'),
      message: mainText('Authorize {0} in the local profile “{1}”?').replace('{0}', () => action).replace('{1}', () => profile),
      detail: mainText('Limits: 12 GiB RAM, 2 CPUs, 16 processes and one concurrent inference. The model stays in this profile’s private storage.') };
    const result = owner ? await dialog.showMessageBox(owner, options) : await dialog.showMessageBox(options);
    return result.response === 1;
  },
  // Published SPDX files describe native packages, not the exact upstream
  // tar.gz consumed here. Its upstream-provenance sidecar records the archive
  // digest but is not a tarball SBOM or a transitive license attestation.
  supplyChainVerified: () => false
};
defaults.download = (url, output) => downloadPinnedAsset(fetch, url, output);

export class MeshLlmModule {
  private bridge: MeshBridgeHandle | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly profile = 'default';
  private pendingUpdateValidation = false;
  apiToken(): string | null {
    if (!this.bridge || this.bridge.child.exitCode !== null || (this.bridge.child.signalCode ?? null) !== null) return null;
    return this.bridge.token;
  }
  private busy = false;
  constructor(private readonly deps: MeshDeps = defaults) {}
  private release(): string { return path.join(this.deps.root(), 'release'); }
  private config(): string { return path.join(this.deps.root(), CONFIG); }
  private modelRoot(): string { return this.deps.modelRoot?.() ?? path.join(this.deps.root(), 'models'); }
  private async existingRelease(file: string): Promise<Stats | null> {
    try { return await (this.deps.inspectRelease ?? lstat)(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  }
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }
  private async ensureSafeRoot(): Promise<void> {
    await safeParents(this.deps.root());
    await mkdir(this.deps.root(), { recursive: true, mode: 0o700 });
    await safeParents(this.deps.root());
    const root = await lstat(this.deps.root());
    if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('Unsafe module root.');
    if (!this.pendingUpdateValidation) await this.recoverUpdate();
    await this.recoverRunFolders();
  }
  private async recoverUpdate(): Promise<void> {
    const root = this.deps.root();
    const journal = path.join(root, 'rollback.json');
    const data = await readFile(journal, 'utf8').then(value => JSON.parse(value) as { previous?: unknown; candidate?: unknown; state?: unknown; discarded?: unknown; oldIdentity?: ReleaseIdentity })
      .catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw new Error('Mesh update journal is unreadable; recovery stopped.'); });
    if (data === undefined) return;
    const previous = path.join(root, 'previous');
    if (!data || typeof data !== 'object' || data.previous !== previous || data.candidate !== this.release() ||
        !['prepared', 'pending-health', 'rolling-back'].includes(String(data.state)) ||
        !data.oldIdentity || !Number.isSafeInteger(data.oldIdentity.dev) || !Number.isSafeInteger(data.oldIdentity.ino) ||
        (data.state === 'rolling-back' &&
          (typeof data.discarded !== 'string' || !/^rollback-discarded-[0-9a-f-]{36}$/.test(path.basename(data.discarded)) ||
           path.dirname(data.discarded) !== root))) {
      throw new Error('Mesh update journal paths/state are invalid; manual recovery required.');
    }
    await this.rollbackPendingUpdate();
  }
  private async rollbackPendingUpdate(): Promise<void> {
    const root = this.deps.root();
    const journal = path.join(root, 'rollback.json');
    const previous = path.join(root, 'previous');
    const data = await readFile(journal, 'utf8').then(value => JSON.parse(value) as {
      previous?: unknown; candidate?: unknown; state?: unknown; discarded?: unknown; oldIdentity?: ReleaseIdentity;
    });
    if (!data || data.previous !== previous || data.candidate !== this.release() ||
        !['prepared', 'pending-health', 'rolling-back'].includes(String(data.state)) ||
        !data.oldIdentity || !Number.isSafeInteger(data.oldIdentity.dev) || !Number.isSafeInteger(data.oldIdentity.ino))
      throw new Error('Unsafe Mesh rollback journal; snapshot retained.');
    const discarded = data.state === 'rolling-back' ? data.discarded : path.join(root, `rollback-discarded-${randomUUID()}`);
    if (typeof discarded !== 'string' || path.dirname(discarded) !== root ||
        !/^rollback-discarded-[0-9a-f-]{36}$/.test(path.basename(discarded)))
      throw new Error('Unsafe Mesh rollback candidate path; snapshot retained.');
    const previousStat = await this.existingRelease(previous);
    if (data.state === 'prepared' && !previousStat) {
      // Journal was durable, but no old-release rename happened yet. The
      // original release is still in place; do not quarantine it.
      const oldRelease = await this.existingRelease(this.release());
      if (!matchesRelease(oldRelease, data.oldIdentity))
        throw new Error('Mesh prepared update has no safe original release.');
      await rm(journal, { force: true });
      await syncDirectory(root);
      return;
    }
    // A pending-health journal without `previous` could be an unverified new
    // candidate. Only rolling-back proves the old snapshot was being restored.
    if (data.state === 'pending-health' && !previousStat)
      throw new Error('Mesh previous release is missing; recovery requires inspection.');
    if (data.state !== 'rolling-back') {
      // Durable intent precedes either rename. Recovery can distinguish an
      // interrupted rollback from an unverified new candidate.
      await writeDurableJournal(root, { previous, candidate: this.release(), state: 'rolling-back', discarded, oldIdentity: data.oldIdentity });
    }
    if (previousStat) {
      if (!matchesRelease(previousStat, data.oldIdentity)) throw new Error('Unverified previous Mesh release; rollback stopped.');
      const candidateStat = await this.existingRelease(this.release());
      const discardedStat = await this.existingRelease(discarded);
      if (candidateStat && discardedStat) throw new Error('Ambiguous Mesh rollback candidates; snapshots retained.');
      if (candidateStat) {
        if (!candidateStat.isDirectory() || candidateStat.isSymbolicLink()) throw new Error('Unsafe Mesh candidate; snapshot retained.');
        await rename(this.release(), discarded);
        await syncDirectory(root);
      }
      await rename(previous, this.release());
      await syncDirectory(root);
    } else {
      const restored = await this.existingRelease(this.release());
      if (!matchesRelease(restored, data.oldIdentity))
        throw new Error('Mesh rollback missing both releases; snapshots retained.');
    }
    if (!matchesRelease(await this.existingRelease(this.release()), data.oldIdentity))
      throw new Error('Mesh rollback restored an unverified release; snapshots retained.');
    // Only clean the candidate once the old release is durably restored.
    await rm(discarded, { recursive: true, force: true });
    await syncDirectory(root);
    await rm(journal, { force: true });
    await syncDirectory(root);
    this.pendingUpdateValidation = false;
  }
  private async recoverRunFolders(): Promise<void> {
    const root = this.deps.root();
    for (const name of await readdir(root)) {
      if (!/^run-[A-Za-z0-9_-]{1,80}$/.test(name)) continue;
      const folder = path.join(root, name);
      const stat = await lstat(folder);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe orphaned Mesh run folder.');
      const manifestPath = path.join(folder, 'owner.json');
      const manifestStat = await lstat(manifestPath).catch(() => null);
      if (!manifestStat || !manifestStat.isFile() || manifestStat.isSymbolicLink()) {
        throw new Error('Mesh run ownership manifest is missing or unsafe; manual recovery required.');
      }
      const manifest = await readFile(manifestPath, 'utf8')
        .then(value => JSON.parse(value) as { scopeUnit?: unknown; profile?: unknown });
      if (!manifest || typeof manifest !== 'object' || (typeof manifest.scopeUnit !== 'string' ||
          !/^chat-marks-mesh-[0-9a-f-]{36}\.scope$/.test(manifest.scopeUnit) || manifest.profile !== this.profile)) {
        throw new Error('Mesh run ownership is ambiguous; manual recovery required.');
      }
      if (manifest?.scopeUnit && this.bridge?.scopeUnit === manifest.scopeUnit &&
          this.bridge.child.exitCode === null && (this.bridge.child.signalCode ?? null) === null) continue;
      if (manifest?.scopeUnit) {
        try {
          if (this.deps.recoverScope) await this.deps.recoverScope(manifest.scopeUnit as string);
          else {
            await run('systemctl', ['--user', 'stop', manifest.scopeUnit as string], { timeout: 10_000, maxBuffer: 4096 });
            let stillActive = false;
            try {
              await run('systemctl', ['--user', 'is-active', '--quiet', manifest.scopeUnit as string], { timeout: 3000, maxBuffer: 1024 });
              stillActive = true;
            } catch (error) {
              // `is-active --quiet` returns exit 3 for a confirmed inactive unit;
              // D-Bus failures, missing systemctl and timeouts are NOT proof.
              if ((error as { code?: string | number }).code !== 3 &&
                  (error as { code?: string | number }).code !== '3') throw error;
            }
            if (stillActive) throw new Error('Orphaned Mesh scope remains active.');
          }
        }
        catch { throw new Error('An orphaned Mesh resource scope could not be stopped; run snapshot retained.'); }
      }
      await rm(folder, { recursive: true, force: true });
    }
  }
  private supported(): boolean { return this.deps.platform() === 'linux' && this.deps.arch() === 'x64'; }
  private async binary(): Promise<string | null> {
    const folder = this.release();
    await safeParents(folder);
    if ((await lstat(folder).catch(() => null))?.isSymbolicLink()) return null;
    if (!(await lstat(folder).catch(() => null))?.isDirectory()) return null;
    const file = await locateBinary(folder);
    return file && await regular(file) ? file : null;
  }
  private async model(): Promise<string | null> {
    try {
      const handle = await openVerifiedRegular(this.config());
      let contents: string;
      try { contents = await handle.readFile('utf8'); } finally { await handle.close(); }
      const raw = JSON.parse(contents) as { path?: unknown; profile?: unknown };
      return raw.profile === this.profile && typeof raw.path === 'string' &&
        path.isAbsolute(raw.path) && raw.path.startsWith(this.modelRoot() + path.sep) ? raw.path : null;
    } catch { return null; }
  }
  async status(): Promise<MarksModuleState> {
    // A read must not recover a run snapshot while an action is publishing it.
    // Share the mutation queue; otherwise a Settings refresh can stop a start.
    return this.serialize(async () => {
    if (this.bridge && (this.bridge.child.exitCode !== null || (this.bridge.child.signalCode ?? null) !== null)) this.bridge = null;
    let recoveryError: string | null = null;
    try { await this.ensureSafeRoot(); }
    catch { recoveryError = 'Mesh recovery is blocked; an orphaned resource scope or update journal requires local repair.'; }
    const installed = !!await this.binary();
    const current = this.bridge !== null && this.bridge.child.exitCode === null && (this.bridge.child.signalCode ?? null) === null;
    const running = current && await this.bridge!.probe();
    const model = await this.model();
    return {
      id: 'mesh-llm', name: 'Mesh-LLM', description: 'Inferência GGUF local (fase 1, um nó)',
      source: MARKS_MODULE_SOURCES['mesh-llm'], installed, enabled: current,
      running, supported: this.supported() && !!this.deps.supplyChainVerified?.(), consoleAvailable: false, managementUrl: '',
      modelName: model ? path.basename(model) : undefined,
      detail: recoveryError ?? (this.busy ? 'Instalação ou atualização em andamento.'
        : this.pendingUpdateValidation ? 'Atualização aguardando inicialização e health-check autenticado; a versão anterior está preservada.'
        : !this.supported() ? 'Mesh-LLM está disponível somente em Linux x64.'
          : !this.deps.supplyChainVerified?.() ? 'Bloqueado: SBOM SPDX e licenças transitivas do asset exato ainda não foram atestadas.'
          : !installed ? `Instale a release oficial ${VERSION} (Apache-2.0, CPU x64; ~69 MB, modelos separados).`
            : !model ? 'Selecione um arquivo GGUF local antes de iniciar; nenhum download automático de modelos.'
              : running ? `API OpenAI local disponível em ${MESH_BASE_URL}. Nenhum peer conectado.`
                : current ? 'Processo iniciou, mas o modelo/API ainda não respondeu.'
                  : 'Instalado e parado. Fase 1 não inicia descoberta de peers.')
    };
    });
  }
  async action(action: MeshCommand, modelPath?: string): Promise<void> {
    return this.serialize(() => this.perform(action, modelPath));
  }
  private async perform(action: MeshCommand, modelPath?: string): Promise<void> {
    if (!this.supported()) throw new Error('Mesh-LLM phase 1 supports Linux x64 only.');
    if (['install','update','configure','start','restart'].includes(action) && !this.deps.supplyChainVerified?.()) {
      throw new Error('Mesh-LLM is disabled: exact release SBOM and transitive license attestation are not verified.');
    }
    if (this.busy) throw new Error('Mesh-LLM operation already running.');
    if (action === 'configure') {
      if (this.bridge) throw new Error('Stop Mesh-LLM before changing its model.');
      if (!modelPath || !path.isAbsolute(modelPath) || path.dirname(path.resolve(modelPath)) !== path.resolve(this.modelRoot()) ||
          !modelPath.toLowerCase().endsWith('.gguf') || !await regular(modelPath)) {
        throw new Error('Select an existing regular .gguf file inside the approved Mesh model folder.');
      }
      if (!await this.deps.consent?.('configure', this.profile)) throw new Error('Mesh model selection was not authorized.');
      await this.ensureSafeRoot();
      await mkdir(this.modelRoot(), { recursive: true, mode: 0o700 });
      const modelRoot = await lstat(this.modelRoot());
      if (!modelRoot.isDirectory() || modelRoot.isSymbolicLink()) throw new Error('Unsafe approved Mesh model root.');
      const source = await openVerifiedRegular(modelPath);
      try {
        const original = await source.stat();
        if (original.size <= 0 || original.size > MAX_GGUF_BYTES) throw new Error('GGUF exceeds the approved 24 GiB limit.');
        const after = await source.stat();
        if (after.dev !== original.dev || after.ino !== original.ino || after.size !== original.size ||
            after.mtimeMs !== original.mtimeMs) throw new Error('GGUF changed during profile approval.');
        const configStage = path.join(this.deps.root(), `config-${randomUUID()}.tmp`);
        await writeDurableFile(configStage, JSON.stringify({ path: modelPath, profile: this.profile }));
        try { await rename(configStage, this.config()); await syncDirectory(this.deps.root()); }
        finally { await rm(configStage, { force: true }); }
      } finally { await source.close(); }
      return;
    }
    if (action === 'stop') {
      const bridge = this.bridge;
      if (bridge) {
        await bridge.stop();
        this.bridge = null;
        const runs = await readdir(this.deps.root()).then(rows => rows.filter(name => name.startsWith('run-')), () => []);
        for (const name of runs) await rm(path.join(this.deps.root(), name), { recursive: true, force: true });
      } else await this.ensureSafeRoot();
      return;
    }
    if (action === 'restart') { await this.perform('stop'); return this.perform('start'); }
    if (action === 'start') {
      if (this.bridge?.child.exitCode === null && (this.bridge.child.signalCode ?? null) === null) return;
      if (this.bridge) this.bridge = null;
      if (!await this.deps.consent?.('start', this.profile)) throw new Error('Mesh start was not authorized.');
      const binary = await this.binary();
      if (!binary) throw new Error('Install Mesh-LLM first.');
      const model = await this.model();
      if (!model || !await regular(model)) throw new Error('Choose an approved GGUF model before starting.');
      const modelStat = await lstat(model);
      if (modelStat.size <= 0 || modelStat.size > MAX_GGUF_BYTES) throw new Error('GGUF exceeds the approved 24 GiB limit.');
      // Snapshot both verified inodes into one private directory. Neither an external
      // model-path swap nor a release-directory rename can redirect the subsequent spawn.
      await this.ensureSafeRoot();
      const free = await (this.deps.freeBytes?.(this.deps.root()) ?? Promise.resolve(Number.POSITIVE_INFINITY));
      if (free < modelStat.size + DISK_RESERVE_BYTES) throw new Error('Insufficient disk space for runtime snapshot and reserve.');
      const folder = await mkdtemp(path.join(this.deps.root(), 'run-'));
      let candidate: MeshBridgeHandle | null = null;
      try {
        const scopeUnit = `chat-marks-mesh-${randomUUID()}.scope`;
        await writeDurableFile(path.join(folder, 'owner.json'), JSON.stringify({ scopeUnit, profile: this.profile, createdAt: Date.now() }));
        const configRoot = path.join(folder, 'config');
        await mkdir(configRoot, { mode: 0o700 });
        // Private per-run config rather than trusting any user/global Mesh file.
        // The exact binary's parser must still be verified before the supply-chain
        // gate can be enabled; unknown/ignored options are never accepted as proof.
        await writeDurableFile(path.join(configRoot, 'mesh.toml'),
          `[defaults.throughput]\nthreads = ${MESH_RESOURCE_LIMITS.threadsPerInference}\nthreads_batch = ${MESH_RESOURCE_LIMITS.threadsPerInference}\nparallel = ${MESH_RESOURCE_LIMITS.inferenceConcurrency}\n`);
        const pinnedBinary = path.join(folder, 'mesh-llm');
        const pinnedModel = path.join(folder, 'model.gguf');
        await pinInRun(binary, pinnedBinary, true);
        await pinInRun(model, pinnedModel, false);
        await syncDirectory(folder);
        const args = ['serve', '--local-model-only', '--bind-ip', '127.0.0.1', '--gguf', pinnedModel, '--port', String(MESH_PROXY_PORT)];
        candidate = await (this.deps.bridge?.(pinnedBinary, args, folder, scopeUnit) ??
          Promise.reject(new Error('Authenticated Mesh bridge is mandatory; direct upstream launch is disabled.')));
        if (!candidate) throw new Error('Authenticated Mesh bridge is unavailable.');
        if (!await candidate.probe()) {
          throw new Error('Authenticated Mesh API health check failed.');
        }
        this.bridge = candidate;
        if (this.pendingUpdateValidation) {
          // Bridge readiness is an authenticated /models health check through the proxy.
          await rm(path.join(this.deps.root(), 'previous'), { recursive: true, force: true });
          await rm(path.join(this.deps.root(), 'rollback.json'), { force: true });
          await syncDirectory(this.deps.root());
          this.pendingUpdateValidation = false;
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes('snapshot must be retained')) {
          throw error;
        }
        if (this.bridge) {
          try { await this.bridge.stop(); this.bridge = null; }
          catch { throw new Error('Mesh health check failed and its resource scope could not be stopped; snapshots retained.'); }
        } else if (candidate) {
          try { await candidate.stop(); }
          catch { throw new Error('Mesh API health check failed and its resource scope could not be stopped; snapshots retained.'); }
        }
        await rm(folder, { recursive: true, force: true });
        if (this.pendingUpdateValidation) await this.rollbackPendingUpdate();
        throw error;
      }
      return;
    }
    if (action !== 'install' && action !== 'update') throw new Error('Unsupported Mesh-LLM action.');
    if (this.bridge) throw new Error('Stop Mesh-LLM before installing or updating.');
    if (!await this.deps.consent?.(action, this.profile)) throw new Error('Mesh install/update was not authorized.');
    this.busy = true;
    const root = this.deps.root();
    let stage: string | null = null;
    try {
      const installed = !!await this.binary();
      if (action === 'install' && installed) throw new Error('Mesh-LLM is already installed.');
      if (action === 'update' && !installed) throw new Error('Install Mesh-LLM before updating.');
      await this.ensureSafeRoot();
      const free = await (this.deps.freeBytes?.(root) ?? Promise.resolve(Number.POSITIVE_INFINITY));
      if (free < MAX_ARCHIVE * 2 + MAX_EXPANDED_ARCHIVE + DISK_RESERVE_BYTES) throw new Error('Insufficient disk space for Mesh installation staging.');
      stage = await mkdtemp(path.join(root, 'staging-'));
      const archive = path.join(stage, 'release.tar.gz');
      const unpacked = path.join(stage, 'files');
      await mkdir(unpacked);
      await this.deps.download(URL, archive);
      await this.deps.unpack(archive, unpacked);
      const executable = await locateBinary(unpacked);
      if (!executable || !await regular(executable)) throw new Error('Mesh-LLM executable missing from verified bundle.');
      await chmod(executable, 0o700);
      const old = path.join(root, 'previous');
      if (await this.existingRelease(old)) throw new Error('Previous update needs inspection.');
      if (installed) {
        const original = await this.existingRelease(this.release());
        if (!original?.isDirectory() || original.isSymbolicLink()) throw new Error('Original Mesh release is unsafe.');
        const oldIdentity = { dev: original.dev, ino: original.ino };
        await writeDurableJournal(root, {
          previous: old, candidate: this.release(), state: 'prepared', oldIdentity, updatedAt: Date.now()
        });
        await rename(this.release(), old);
        await syncDirectory(root);
        // Only this durable boundary permits recovery to interpret the
        // publication as a candidate requiring an authenticated health-check.
        await writeDurableJournal(root, {
          previous: old, candidate: this.release(), state: 'pending-health', oldIdentity, updatedAt: Date.now()
        });
      }
      try { await rename(unpacked, this.release()); await syncDirectory(root); }
      catch (error) {
        // Journal and old-release identity remain authoritative even when the
        // candidate rename or directory fsync failed. Never clear the journal
        // based on an unreadable snapshot or an unverified release.
        if (installed) await this.rollbackPendingUpdate();
        throw error;
      }
      if (installed) this.pendingUpdateValidation = true;
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true });
      this.busy = false;
    }
  }
}

export const meshLlm = new MeshLlmModule();
/** Main-process only credential; never expose this through module status or renderer IPC. */
export function meshApiToken(): string | null { return meshLlm.apiToken(); }
