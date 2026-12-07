#!/usr/bin/env node
/** Serial, fail-closed local release runner. No GitHub Actions runner signs a production add-on. */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, constants as fsConstants, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, chmodSync, fsyncSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyReleaseVersion } from './verify-release-version.mjs';
import { releaseTargets } from './release-targets.mjs';
import { RELEASE_FILES, releaseFilesForFirefoxMode, verifyReleaseAssets } from './verify-release-assets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = 'mvclaudianobj/chat-on-steroids';
const STATE = path.join(os.homedir(), '.local/state/chat-marks-handoff');
const RELEASE = path.join(ROOT, 'release');
const TARGETS = releaseTargets('all').include;
const ASSETS = releaseTargets('all').files;
const STAGES = ['Preflight', 'Typecheck e Vitest completo', 'Pacotes nativos', 'Montagem e hashes', 'Assinatura Firefox', 'Publicacao GitHub', 'Verificacao remota', 'Backup e limpeza'];

function fail(message) { throw new Error(message); }
function run(bin, args, { cwd = ROOT, env = process.env, quiet = false } = {}) {
  const result = spawnSync(bin, args, { cwd, env, encoding: quiet ? 'utf8' : undefined, stdio: quiet ? 'pipe' : 'inherit', maxBuffer: 4 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (quiet) fail(`${bin} ${args[0] ?? ''} failed (${result.status}): ${(result.stderr ?? '').trim().slice(0, 350)}`);
    fail(`${bin} ${args[0] ?? ''} failed with exit ${result.status ?? 'signal'}`);
  }
  return quiet ? result.stdout.trim() : '';
}

function gh(args) { return run('gh', args, { quiet: true }); }

const HASH_LINE = /^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/;

function syncPath(file) {
  const fd = openSync(file, fsConstants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Copy regular files and directories without following symlinks, verifying each copied byte. */
async function copyDirectoryVerified(from, to, hooks) {
  const sourceStat = lstatSync(from);
  if (!sourceStat.isDirectory()) fail('Origem EXDEV nao e diretorio regular.');
  mkdirSync(to, { mode: 0o700 });
  const names = readdirSync(from).sort();
  for (const name of names) {
    const source = path.join(from, name);
    const target = path.join(to, name);
    const sourceEntry = lstatSync(source);
    if (sourceEntry.isDirectory()) {
      await copyDirectoryVerified(source, target, hooks);
    } else if (sourceEntry.isFile()) {
      (hooks.copyFileSync ?? copyFileSync)(source, target, fsConstants.COPYFILE_EXCL);
      chmodSync(target, sourceEntry.mode & 0o7777);
      await hooks.beforeFsync?.(target);
      syncPath(target);
      const targetEntry = lstatSync(target);
      if (!targetEntry.isFile() || sourceEntry.size !== targetEntry.size ||
          (sourceEntry.mode & 0o7777) !== (targetEntry.mode & 0o7777) ||
          await sha256(source) !== await sha256(target)) {
        fail(`Copia EXDEV diverge da origem: ${name}`);
      }
    } else {
      fail(`Entrada nao regular no diretorio EXDEV: ${name}`);
    }
  }
  if (JSON.stringify(readdirSync(from).sort()) !== JSON.stringify(names) ||
      JSON.stringify(readdirSync(to).sort()) !== JSON.stringify(names)) {
    fail('Conteudo EXDEV mudou durante a copia do diretorio.');
  }
  chmodSync(to, sourceStat.mode & 0o7777);
  await hooks.beforeFsync?.(to);
  syncPath(to);
}

/** Rename a file or directory, falling back only for EXDEV to a verified, durable copy. */
export async function moveWithFallback(from, to, hooks = {}) {
  const rename = hooks.renameSync ?? renameSync;
  try {
    rename(from, to);
    return;
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
  }

  const sourceEntry = lstatSync(from);
  if (!sourceEntry.isFile() && !sourceEntry.isDirectory()) fail('Origem EXDEV nao e arquivo ou diretorio regular.');
  if (existsSync(to) && (!hooks.replace || sourceEntry.isDirectory())) fail(`Destino ja existe; movimento EXDEV recusado: ${path.basename(to)}`);
  const temp = path.join(path.dirname(to), `.${path.basename(to)}-${randomUUID()}.moving`);
  try {
    if (sourceEntry.isDirectory()) {
      await copyDirectoryVerified(from, temp, hooks);
    } else {
      (hooks.copyFileSync ?? copyFileSync)(from, temp, fsConstants.COPYFILE_EXCL);
      await hooks.beforeFsync?.(temp);
      syncPath(temp);
      const [sourceStat, copyStat] = [statSync(from), statSync(temp)];
      if (sourceStat.size !== copyStat.size || await sha256(from) !== await sha256(temp)) {
        fail(`Copia EXDEV diverge da origem: ${path.basename(from)}`);
      }
    }
    // Same-directory rename keeps publication atomic, including latest.txt replacement.
    renameSync(temp, to);
    syncPath(path.dirname(to));
    if (sourceEntry.isDirectory()) rmSync(from, { recursive: true });
    else unlinkSync(from);
    syncPath(path.dirname(from));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function readStrictManifest(dir, releaseFiles = RELEASE_FILES) {
  const manifestFile = path.join(dir, 'SHA256SUMS.txt');
  if (!lstatSync(manifestFile).isFile()) fail('SHA256SUMS.txt nao e arquivo regular.');
  const text = readFileSync(manifestFile, 'utf8');
  if (!text.endsWith('\n') || text.includes('\r')) fail('Manifesto SHA256 malformado.');
  const lines = text.slice(0, -1).split('\n');
  const result = new Map();
  for (const line of lines) {
    const match = HASH_LINE.exec(line);
    if (!match || result.has(match[2]) || !releaseFiles.includes(match[2])) fail('Manifesto SHA256 invalido ou contem arquivo desconhecido.');
    result.set(match[2], match[1]);
  }
  if (result.size !== releaseFiles.length || releaseFiles.some(name => !result.has(name))) fail('Manifesto SHA256 incompleto.');
  if (lines.some((line, index) => HASH_LINE.exec(line)?.[2] !== releaseFiles[index])) fail('Ordem do manifesto SHA256 invalida.');
  return result;
}

/** Builder/signing/native source scratch from stages 3, 4 and 5: never published or copied to the durable backup.
 * The release directory was required to be empty before packaging. Exact names and
 * lstat types are still checked, so an unknown file or symlink always fails closed.
 */
function isReleaseScratchEntry(dir, name) {
  const entry = lstatSync(path.join(dir, name));
  if (name === 'firefox-extension') return entry.isDirectory();
  if (name === 'firefox-signed') return entry.isDirectory() && readdirSync(path.join(dir, name)).length === 0;
  // Native source staging from stage 4 is neither part of SHA256SUMS nor a
  // publishable asset. Allow only these exact names with exact lstat types.
  if (name === 'native-sources') return entry.isDirectory();
  if (name === 'native-source-files.txt') return entry.isFile();
  // electron-builder retains unpacked app trees for the package smoke test.
  if (/^(?:linux|win)(?:-(?:x64|arm64))?-unpacked$/.test(name)) return entry.isDirectory();
  if (!entry.isFile()) return false;
  // electron-builder writes diagnostics and update metadata beside installers.
  if (['builder-debug.yml', 'builder-effective-config.yaml', 'latest.yml', 'latest-arm64.yml',
    'latest-linux.yml', 'latest-linux-arm64.yml'].includes(name)) return true;
  // NSIS blockmaps are for the exact installer filenames we just built.
  return ASSETS.some(asset => asset.endsWith('.exe') && name === `${asset}.blockmap`);
}

async function assertBackupFiles(dir, expectedManifest = null, exact = true, releaseFiles = RELEASE_FILES) {
  const backupFiles = [...releaseFiles, 'SHA256SUMS.txt'];
  const actualNames = readdirSync(dir).sort();
  if (exact && JSON.stringify(actualNames) !== JSON.stringify([...backupFiles].sort())) fail('Conteudo do backup diverge da lista autorizada.');
  if (!exact) {
    for (const name of actualNames) {
      if (backupFiles.includes(name)) continue;
      if (!isReleaseScratchEntry(dir, name)) fail('Origem contem item desconhecido.');
    }
  }
  const sums = readStrictManifest(dir, releaseFiles);
  if (expectedManifest && readFileSync(path.join(dir, 'SHA256SUMS.txt')).compare(expectedManifest) !== 0) fail('Manifesto do backup diverge da origem.');
  for (const name of releaseFiles) {
    const file = path.join(dir, name);
    const st = lstatSync(file);
    if (!st.isFile()) fail(`Artefato do backup nao e arquivo regular: ${name}`);
    if (await sha256(file) !== sums.get(name)) fail(`Hash invalido no backup: ${name}`);
  }
  return sums;
}

/** Copy, verify and durably publish a release backup before deleting the source. */
export async function backupReleaseArtifacts({ releaseDir = RELEASE, stateDir = STATE, tag, firefoxMode = 'included', hooks = {} }) {
  if (!/^v\d+\.\d+\.\d+(?:\.\d+)?$/.test(tag ?? '')) fail('Tag invalida para backup.');
  const releaseFiles = releaseFilesForFirefoxMode(firefoxMode);
  const backupFiles = [...releaseFiles, 'SHA256SUMS.txt'];
  const parent = path.join(stateDir, 'releases-backup');
  const backup = path.join(parent, tag);
  const pending = path.join(parent, `.${tag}.partial`);
  mkdirSync(parent, { recursive: true });
  let sourceSums = null;
  if (existsSync(backup)) {
    await assertBackupFiles(backup, null, true, releaseFiles);
    sourceSums = readFileSync(path.join(backup, 'SHA256SUMS.txt'));
    if (existsSync(releaseDir)) {
      const expected = readStrictManifest(backup, releaseFiles);
      const sourceEntries = readdirSync(releaseDir);
      for (const name of sourceEntries) {
        const item = path.join(releaseDir, name);
        const st = lstatSync(item);
        if (isReleaseScratchEntry(releaseDir, name)) continue;
        if (!backupFiles.includes(name) || !st.isFile()) fail(`Origem contem item inesperado durante retry: ${name}`);
        if (name === 'SHA256SUMS.txt') {
          if (readFileSync(item).compare(sourceSums) !== 0) fail('Manifesto residual diverge do backup duravel.');
        } else if (await sha256(item) !== expected.get(name)) {
          fail(`Artefato residual diverge do backup duravel: ${name}`);
        }
        if ((st.mode & 0o7777) !== (lstatSync(path.join(backup, name)).mode & 0o7777)) {
          fail(`Modo residual diverge do backup duravel: ${name}`);
        }
      }
    }
  } else if (existsSync(releaseDir)) {
    sourceSums = readFileSync(path.join(releaseDir, 'SHA256SUMS.txt'));
    await assertBackupFiles(releaseDir, null, false, releaseFiles);
  } else {
    fail('Origem e backup ausentes; nao ha dados comprovados para recuperar.');
  }

  if (!existsSync(backup)) {
    // A prior interrupted copy is disposable only while the complete source remains.
    rmSync(pending, { recursive: true, force: true });
    mkdirSync(pending, { mode: 0o700 });
    for (const name of backupFiles) {
      const source = path.join(releaseDir, name);
      const target = path.join(pending, name);
      const mode = statSync(source).mode & 0o7777;
      copyFileSync(source, target, fsConstants.COPYFILE_EXCL);
      chmodSync(target, mode);
      await hooks.beforeFsync?.(target);
      syncPath(target);
      await hooks.afterCopy?.(name, target);
    }
    await assertBackupFiles(pending, sourceSums, true, releaseFiles);
    for (const name of backupFiles) {
      if ((lstatSync(path.join(releaseDir, name)).mode & 0o7777) !== (lstatSync(path.join(pending, name)).mode & 0o7777)) {
        fail(`Modo de arquivo nao preservado: ${name}`);
      }
    }
    await hooks.beforeFsync?.(pending);
    syncPath(pending);
    await hooks.afterVerify?.(pending);
    await moveWithFallback(pending, backup, hooks);
    await hooks.beforeFsync?.(parent);
    syncPath(parent);
    await hooks.afterBackupPublish?.(backup);
  }

  // A retry may observe a rename whose parent fsync failed (or whose process
  // died before the durability barrier). Re-establish both directory-entry
  // barriers before publishing latest.txt or deleting the source.
  await hooks.beforeFsync?.(backup);
  syncPath(backup);
  await hooks.beforeFsync?.(parent);
  syncPath(parent);

  // Verify the published copy again before advancing the pointer or deleting any source bytes.
  await assertBackupFiles(backup, sourceSums, true, releaseFiles);
  const latestTemp = path.join(stateDir, `.latest-${randomUUID()}.tmp`);
  try {
    writeFileSync(latestTemp, `${tag}\n`, { mode: 0o600, flag: 'wx' });
    await hooks.beforeFsync?.(latestTemp);
    syncPath(latestTemp);
    await moveWithFallback(latestTemp, path.join(stateDir, 'latest.txt'), { ...hooks, replace: true });
    await hooks.beforeFsync?.(stateDir);
    syncPath(stateDir);
  } finally { rmSync(latestTemp, { force: true }); }
  await hooks.afterLatestPublish?.(backup);
  await hooks.beforeCleanup?.(releaseDir);
  rmSync(releaseDir, { recursive: true, force: true });
  syncPath(path.dirname(releaseDir));
  return backup;
}

/** The public release target is a version-bound, metadata-only orphan commit.
 * Check its immutable Git objects in the PUBLIC repository, never in the private
 * local checkout. A missing API result or a truncated tree fails closed.
 */
export function verifyPublicReleaseTarget(commit, tag, fetchJson = endpoint => JSON.parse(gh(['api', endpoint]))) {
  if (!/^v\d+\.\d+\.\d+(?:\.\d+)?$/.test(tag)) fail('Tag publica invalida.');
  if (!/^[a-f0-9]{40}$/.test(commit)) fail('releases-commit.txt nao contem SHA completo valido.');
  const prefix = `repos/${PUBLIC}/git`;
  const record = fetchJson(`${prefix}/commits/${commit}`);
  if (record?.sha !== commit || !/^[a-f0-9]{40}$/.test(record?.tree?.sha ?? '')) {
    fail('Commit publico nao corresponde ao SHA registrado em releases-commit.txt.');
  }
  if (!Array.isArray(record.parents) || record.parents.length !== 0) {
    fail('Commit publico deve ser independente, sem historico de codigo.');
  }
  const tree = fetchJson(`${prefix}/trees/${record.tree.sha}?recursive=1`);
  if (tree?.sha !== record.tree.sha || tree.truncated !== false || !Array.isArray(tree.tree)) {
    fail('Arvore do commit publico nao foi comprovada integralmente.');
  }
  const allowed = new Set(['README.md', 'release-version.txt', `docs/release-notes/${tag}.md`]);
  const folders = new Set(['docs', 'docs/release-notes']);
  const files = new Map();
  for (const item of tree.tree) {
    if (item?.type === 'tree' && folders.has(item.path)) continue;
    if (item?.type !== 'blob' || item.mode !== '100644' || !allowed.has(item.path) ||
        !/^[a-f0-9]{40}$/.test(item.sha ?? '') || files.has(item.path)) {
      fail(`Arvore publica contem codigo ou arquivo nao autorizado: ${String(item?.path ?? '?').slice(0, 120)}.`);
    }
    files.set(item.path, item.sha);
  }
  if (!files.has('README.md') || !files.has('release-version.txt')) {
    fail('Commit publico precisa de README.md e release-version.txt para comprovar a versao.');
  }
  const blob = fetchJson(`${prefix}/blobs/${files.get('release-version.txt')}`);
  if (blob?.encoding !== 'base64' || blob.size > 128 || blob.size < 1 || typeof blob.content !== 'string') {
    fail('Metadado de versao do commit publico nao pode ser validado.');
  }
  const bytes = Buffer.from(blob.content.replace(/\s/g, ''), 'base64');
  if (bytes.length !== blob.size || bytes.toString('utf8').trim() !== tag) {
    fail(`Commit publico nao corresponde a versao ${tag}.`);
  }
  // If the public tag already exists, gh release create may ignore --target.
  // Require its actual ref (including annotated tags) to match the recorded SHA.
  let ref;
  try { ref = fetchJson(`repos/${PUBLIC}/git/ref/tags/${tag}`); }
  catch (error) {
    if (!/\b(?:HTTP\s*404|HTTP\s+404)\b/.test(String(error))) throw error;
    ref = null; // A new release normally has no public tag yet.
  }
  if (ref) {
    if (ref.ref !== `refs/tags/${tag}`) fail('Referencia da tag publica diverge da versao solicitada.');
    let target = ref.object;
    if (target?.type === 'tag' && /^[a-f0-9]{40}$/.test(target.sha ?? '')) {
      const annotated = fetchJson(`${prefix}/tags/${target.sha}`);
      target = annotated?.object;
    }
    if (target?.type !== 'commit' || target.sha !== commit) {
      fail('Tag publica aponta para SHA diferente do registrado em releases-commit.txt.');
    }
  }
  return commit;
}

function recordedReleaseTarget(tag) {
  const recorded = readFileSync(path.join(STATE, 'releases-commit.txt'), 'utf8').trim();
  return verifyPublicReleaseTarget(recorded, tag);
}

function checkReleaseAbsent(tag) {
  const result = spawnSync('gh', ['api', '-i', `repos/${PUBLIC}/releases/tags/${tag}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  if (result.error) throw result.error;
  const status = (result.stdout ?? '').match(/^HTTP\/\S+\s+(\d+)/m)?.[1] ?? (result.stderr ?? '').match(/HTTP (\d+)/)?.[1];
  if (status === '404') return;
  if (status === '200') fail(`Release ${tag} ja existe em ${PUBLIC}; operacao recusada.`);
  fail(`Nao foi possivel confirmar ausencia da release ${tag} (HTTP ${status ?? 'desconhecido'}); operacao recusada.`);
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function checksums(files) {
  for (const name of files) {
    if (!existsSync(path.join(RELEASE, name))) fail(`Artefato ausente: ${name}`);
  }
  const lines = [];
  for (const name of files) lines.push(`${await sha256(path.join(RELEASE, name))}  ${name}`);
  writeFileSync(path.join(RELEASE, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`);
}

/** The test suite may leave an empty release/ behind (fixtures staging under it). Only real
 * files there are preexisting artifacts that a release must not mix with or overwrite. */
export function assertReleaseDirClear(dir = RELEASE) {
  if (existsSync(dir) && (!statSync(dir).isDirectory() || readdirSync(dir).length)) {
    fail('Diretorio release/ ja contem arquivos; preserve os arquivos preexistentes e remova-o manualmente antes da execucao.');
  }
}

export function prepareReleaseDir(dir = RELEASE) {
  assertReleaseDirClear(dir);
  mkdirSync(dir, { recursive: true });
}

function assertArchive(name, required) {
  const entries = new Set(run('unzip', ['-Z1', path.join(RELEASE, name)], { quiet: true }).split('\n'));
  for (const entry of required) if (!entries.has(entry)) fail(`${name} sem ${entry}`);
}

function checkDeb(arch, version, directory = RELEASE) {
  const file = path.join(directory, `ChatMarks-Linux-${arch}.deb`);
  const get = field => run('dpkg-deb', ['--field', file, field], { quiet: true });
  if (get('Package') !== 'chat-marks') fail(`Package incorreto: ${arch}`);
  if (get('Version') !== version) fail(`Version incorreta: ${arch}`);
  if (get('Architecture') !== (arch === 'x64' ? 'amd64' : 'arm64')) fail(`Architecture incorreta: ${arch}`);
  const deps = get('Depends');
  for (const pair of [['libgtk-3-0', 'libgtk-3-0t64'], ['libatspi2.0-0', 'libatspi2.0-0t64']]) {
    const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const alternatives = new RegExp(`(?:${escape(pair[0])}\\s*\\|\\s*${escape(pair[1])}|${escape(pair[1])}\\s*\\|\\s*${escape(pair[0])})`);
    if (!alternatives.test(deps)) fail(`Depends nao contem alternativa ${pair.join(' | ')} (${arch})`);
  }
}

function credentials(file) {
  if (!file) {
    const { WEB_EXT_API_KEY, WEB_EXT_API_SECRET } = process.env;
    if (!WEB_EXT_API_KEY || !WEB_EXT_API_SECRET) fail('Credenciais AMO ausentes (WEB_EXT_API_KEY/SECRET ou --amo-credentials).');
    return { WEB_EXT_API_KEY, WEB_EXT_API_SECRET };
  }
  const canonical = realpathSync(file);
  if (canonical === ROOT || canonical.startsWith(`${ROOT}${path.sep}`)) fail('Arquivo AMO deve ficar fora do repositorio.');
  if ((statSync(canonical).mode & 0o077) !== 0) fail('Arquivo AMO requer permissoes privadas (chmod 600).');
  const content = readFileSync(canonical, 'utf8');
  let values;
  if (content.trimStart().startsWith('{')) values = JSON.parse(content);
  else values = Object.fromEntries(content.split(/\r?\n/).filter(line => /^(WEB_EXT_API_KEY|WEB_EXT_API_SECRET)=/.test(line)).map(line => {
    const pos = line.indexOf('=');
    return [line.slice(0, pos), line.slice(pos + 1).replace(/^['"]|['"]$/g, '')];
  }));
  const { WEB_EXT_API_KEY, WEB_EXT_API_SECRET } = values;
  if (typeof WEB_EXT_API_KEY !== 'string' || !WEB_EXT_API_KEY || typeof WEB_EXT_API_SECRET !== 'string' || !WEB_EXT_API_SECRET) {
    fail('Arquivo AMO precisa de WEB_EXT_API_KEY e WEB_EXT_API_SECRET.');
  }
  return { WEB_EXT_API_KEY, WEB_EXT_API_SECRET };
}

export function parseArgs(args) {
  const flags = new Set(['--dry-run', '--skip-release-absent-check', '--prerelease']);
  const values = new Set(['--tag', '--amo-credentials', '--firefox-mode', '--artifact-dir', '--artifact-source-commit']);
  const options = { dryRun: false, skipAbsent: false, prerelease: false, tag: null, amoCredentials: null, firefoxMode: 'included', artifactDir: null, artifactSourceCommit: null };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (flags.has(arg)) {
      if (arg === '--dry-run') options.dryRun = true;
      if (arg === '--skip-release-absent-check') options.skipAbsent = true;
      if (arg === '--prerelease') options.prerelease = true;
    } else if (arg.startsWith('--firefox-mode=')) {
      options.firefoxMode = arg.slice('--firefox-mode='.length);
    } else if (values.has(arg) && args[i + 1] && !args[i + 1].startsWith('--')) {
      if (arg === '--tag') options.tag = args[++i];
      else if (arg === '--amo-credentials') options.amoCredentials = args[++i];
      else if (arg === '--artifact-dir') options.artifactDir = args[++i];
      else if (arg === '--artifact-source-commit') options.artifactSourceCommit = args[++i];
      else options.firefoxMode = args[++i];
    } else fail(`Argumento invalido: ${arg}. Uso: --tag vX.Y.Z.N [--dry-run] [--firefox-mode included|omitted] [--artifact-dir /pasta/de/artefatos --artifact-source-commit SHA] [--skip-release-absent-check] [--prerelease] [--amo-credentials /fora/do/repo]`);
  }
  if (!/^v\d+\.\d+\.\d+(?:\.\d+)?$/.test(options.tag ?? '')) fail('Tag invalida; use --tag vX.Y.Z.N.');
  if (options.skipAbsent && !options.dryRun) fail('--skip-release-absent-check permitido SOMENTE com --dry-run.');
  releaseFilesForFirefoxMode(options.firefoxMode);
  if (options.artifactDir && options.firefoxMode !== 'omitted') {
    fail('--artifact-dir permitido SOMENTE com --firefox-mode omitted.');
  }
  if (options.artifactDir && !/^[a-f0-9]{40}$/.test(options.artifactSourceCommit ?? '')) {
    fail('--artifact-dir requer --artifact-source-commit com SHA completo.');
  }
  if (options.artifactSourceCommit && !options.artifactDir) fail('--artifact-source-commit requer --artifact-dir.');
  if (options.artifactDir) options.artifactDir = path.resolve(options.artifactDir);
  return options;
}

function externalArtifactDir(dir) {
  let canonical;
  try { canonical = realpathSync(dir); } catch { fail('Diretorio de artefatos precompilados nao existe.'); }
  if (canonical === ROOT || canonical.startsWith(`${ROOT}${path.sep}`)) {
    fail('Diretorio de artefatos precompilados deve ficar fora da worktree.');
  }
  if (!lstatSync(canonical).isDirectory()) fail('Diretorio de artefatos precompilados nao e um diretorio regular.');
  return canonical;
}

export function maySkipTagBindingForDryRun({ dryRun, firefoxMode = 'included' }) {
  return dryRun === true && firefoxMode === 'omitted';
}

export function releaseArtifactsDirectory({ artifactDir = null, releaseDir = RELEASE } = {}) {
  return artifactDir ?? releaseDir;
}

export async function releaseLocal(options) {
  const { tag, dryRun, skipAbsent, amoCredentials, firefoxMode = 'included' } = options;
  const artifactDir = options.artifactDir ? externalArtifactDir(options.artifactDir) : null;
  const artifactSourceCommit = options.artifactSourceCommit ?? null;
  const releaseFiles = releaseFilesForFirefoxMode(firefoxMode);
  let verifiedTarget = null;
  const elapsed = [];
  let step = 0;
  async function stage(fn) {
    const label = STAGES[step++];
    const start = performance.now();
    console.log(`\n[${step}/8] ${label}`);
    try { return await fn(); }
    finally {
      const seconds = ((performance.now() - start) / 1000).toFixed(1);
      elapsed.push(`${step}. ${label}: ${seconds}s`);
      console.log(`[${step}/8] ${seconds}s`);
    }
  }
  try {
    await stage(async () => {
      // This cheap check must precede all expensive local work, including verification.
      if (!skipAbsent) checkReleaseAbsent(tag);
      // Fail before expensive builds and the one-time AMO signature.
      if (!dryRun) verifiedTarget = recordedReleaseTarget(tag);
      const head = run('git', ['rev-parse', 'HEAD'], { quiet: true });
      if (!maySkipTagBindingForDryRun({ dryRun, firefoxMode })) {
        const tagged = run('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], { quiet: true });
        if (head !== tagged) fail(`HEAD ${head} diferente da tag ${tag} (${tagged}). Abra um worktree limpo nessa tag.`);
      } else {
        console.log(`Dry-run local de oito arquivos: HEAD ${head}; sem vinculo a tag para nao criar tag de teste.`);
      }
      if (run('git', ['status', '--porcelain', '--untracked-files=normal'], { quiet: true })) fail('Worktree sujo; release exige arvore limpa.');
      verifyReleaseVersion({ root: ROOT, tag });
      const notes = path.join(ROOT, 'docs/release-notes', `${tag}.md`);
      if (!existsSync(notes) || !readFileSync(notes, 'utf8').trim()) fail(`Notas ausentes: ${tag}`);
      if (artifactDir) {
        const problems = await verifyReleaseAssets({ dir: artifactDir, tag, firefoxMode });
        if (problems.length) fail(`Artefatos precompilados invalidos: ${problems.join('; ')}`);
        console.log(`Artefatos de ${artifactSourceCommit} validados antes dos testes em ${artifactDir}; nenhum rebuild sera feito.`);
      }
      run('npm', ['run', 'verify:privacy']);
      run('npm', ['run', 'verify:tunnel-current']);
      assertReleaseDirClear();
      // Electron downloads its binary on first require; warm it here so that download cannot race the suite.
      run('node', ['-e', "require('electron')"]);
    });
    await stage(() => {
      run('npm', ['run', 'typecheck']);
      // The handoff wrapper serializes complete suites and caps workers for this host.
      run('bash', [path.join(STATE, 'run-full-suite.sh'), ROOT]);
    });
    await stage(async () => {
      prepareReleaseDir();
      const version = run('node', ['scripts/release-version.mjs', '--deb'], { quiet: true });
      if (artifactDir) {
        for (const name of releaseFiles) {
          const item = lstatSync(path.join(artifactDir, name));
          if (!item.isFile()) fail(`Artefato precompilado nao e arquivo regular: ${name}`);
        }
        for (const arch of ['x64', 'arm64']) checkDeb(arch, version, artifactDir);
        console.log(`Usando os ${releaseFiles.length} artefatos precompilados do candidato ${artifactSourceCommit}; etapa de empacotamento ignorada.`);
        return;
      }
      for (const target of TARGETS) {
        console.log(`Pacote ${target.platform}/${target.arch} (${target.script})`);
        if (target.platform === 'darwin') fail('Target macOS habilitado sem runner local; revisar release-targets.json.');
        run('npm', ['run', target.script]);
        for (const name of target.files.split(/\s+/)) if (!existsSync(path.join(ROOT, name))) fail(`Pacote nao produzido: ${name}`);
        if (target.platform === 'linux') checkDeb(target.arch, version);
      }
      run('node', ['scripts/smoke-packaged-runtime.mjs', '--platform', 'linux', '--arch', 'x64']);
    });
    await stage(async () => {
      if (artifactDir) {
        const problems = await verifyReleaseAssets({ dir: artifactDir, tag, firefoxMode });
        if (problems.length) fail(`Manifesto precompilado invalido: ${problems.join('; ')}`);
        const manifest = readStrictManifest(artifactDir, releaseFiles);
        for (const name of releaseFiles) console.log(`${manifest.get(name)}  ${name}`);
        console.log(`Manifesto original de C: ${releaseFiles.length} assets; todos os hashes conferem; nenhuma saida de build foi reescrita.`);
        return;
      }
      run('node', ['scripts/package-native-sources.mjs']);
      run('node', ['scripts/write-extension-stamp.mjs']);
      run('zip', ['-qr', path.join(RELEASE, 'ChatMarks-Extension.zip'), '.', '-x', '*.map'], { cwd: path.join(ROOT, 'extension') });
      run('zip', ['-q', path.join(RELEASE, 'ChatMarks-Extension.zip'), 'LICENSE']);
      run('node', ['scripts/verify-release-version.mjs', '--package-only']);
      assertArchive('ChatMarks-Extension.zip', ['manifest.json', 'build-stamp.txt', 'background.js', 'chatgpt-dom.js', 'content.js', 'fiber.js', 'overlay.css', 'popup.html', 'popup.css', 'popup.js', 'icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png', 'LICENSE']);
      await checksums(ASSETS);
      if (firefoxMode === 'omitted') {
        const problems = await verifyReleaseAssets({ dir: RELEASE, tag, firefoxMode });
        if (problems.length) fail(`Assets invalidos no modo Firefox omitido: ${problems.join('; ')}`);
        console.log(`Manifesto validado no modo explicitamente nomeado Firefox omitted: ${releaseFiles.length} assets.`);
      }
    });
    if (dryRun) {
      const assembledAssets = ASSETS.length;
      const manifestAssets = releaseFiles.length;
      const source = artifactDir ? `artefatos precompilados do candidato ${artifactSourceCommit} validados` : `${assembledAssets} assets montados nesta worktree`;
      console.log(`DRY-RUN concluido: ${source}; manifesto ${manifestAssets} (${firefoxMode}); assinatura e publicacao nao executadas.`);
      return;
    }
    await stage(async () => {
      if (firefoxMode === 'omitted') {
        console.log('Assinatura Firefox omitida somente pelo modo explicito --firefox-mode omitted.');
        const problems = await verifyReleaseAssets({ dir: releaseArtifactsDirectory({ artifactDir }), tag, firefoxMode });
        if (problems.length) fail(`Assets invalidos: ${problems.join('; ')}`);
        return;
      }
      checkReleaseAbsent(tag);
      const creds = credentials(amoCredentials);
      run('node', ['scripts/stage-firefox-extension.mjs', 'release/firefox-extension']);
      run('npx', ['--yes', 'web-ext@10.7.0', 'lint', '--source-dir', 'release/firefox-extension', '--self-hosted']);
      // Secrets exist only in this child process environment; never pass them on the command line.
      run('npx', ['--yes', 'web-ext@10.7.0', 'sign', '--channel=unlisted', '--source-dir', 'release/firefox-extension', '--artifacts-dir', 'release/firefox-signed', '--approval-timeout', '1500000'], { env: { ...process.env, ...creds } });
      const signed = readdirSync(path.join(RELEASE, 'firefox-signed')).filter(name => name.endsWith('.xpi'));
      if (signed.length !== 1) fail(`Esperado um XPI assinado; obtidos ${signed.length}.`);
      const from = path.join(RELEASE, 'firefox-signed', signed[0]);
      run('node', ['scripts/firefox-update-manifest.mjs', '--verify-signed', from, tag.slice(1)]);
      const xpi = path.join(RELEASE, 'ChatMarks-Firefox.xpi');
      await moveWithFallback(from, xpi);
      run('node', ['scripts/firefox-update-manifest.mjs', xpi, tag.slice(1), path.join(RELEASE, 'firefox-updates.json')]);
      await checksums(releaseFiles);
      const problems = await verifyReleaseAssets({ dir: RELEASE, tag, firefoxMode });
      if (problems.length) fail(`Assets invalidos: ${problems.join('; ')}`);
    });
    await stage(async () => {
      checkReleaseAbsent(tag);
      run('npm', ['run', 'verify:tunnel-current']);
      // A changed handoff file or a remote API failure blocks publication.
      const commit = recordedReleaseTarget(tag);
      if (commit !== verifiedTarget) fail('SHA publico diverge do alvo validado no preflight.');
      const notesPath = path.join(ROOT, 'docs/release-notes', `${tag}.md`);
      const title = readFileSync(notesPath, 'utf8').match(/^## (.+)$/m)?.[1];
      if (!title) fail('Notas de release sem titulo ##.');
      const assetsDir = releaseArtifactsDirectory({ artifactDir });
      const problems = await verifyReleaseAssets({ dir: assetsDir, tag, firefoxMode });
      if (problems.length) fail(`Assets invalidos antes da publicacao: ${problems.join('; ')}`);
      run('gh', ['release', 'create', tag, ...releaseFiles.map(name => path.join(assetsDir, name)), path.join(assetsDir, 'SHA256SUMS.txt'), '-R', PUBLIC, '--target', commit, options.prerelease ? '--prerelease' : '--latest', '--title', title, '--notes-file', notesPath]);
    });
    await stage(async () => {
      const latest = JSON.parse(gh(['api', options.prerelease ? `repos/${PUBLIC}/releases/tags/${tag}` : `repos/${PUBLIC}/releases/latest`]));
      if (latest.tag_name !== tag) fail(`${options.prerelease ? 'Release' : 'Latest'} aponta para ${latest.tag_name}, esperado ${tag}.`);
      if (options.prerelease && latest.prerelease !== true) fail('Release criada deveria ser pre-release.');
      const expectedNames = [...releaseFiles, 'SHA256SUMS.txt'].sort();
      const assetsDir = releaseArtifactsDirectory({ artifactDir });
      const remoteNames = (latest.assets ?? []).map(asset => asset.name).sort();
      if (JSON.stringify(remoteNames) !== JSON.stringify(expectedNames)) fail(`Assets remotos divergem dos ${expectedNames.length} arquivos esperados.`);
      const downloaded = mkdtempSync(path.join(os.tmpdir(), 'marks-release-verify-'));
      try {
        const downloads = ['SHA256SUMS.txt', 'ChatMarks-Linux-x64.deb', ...(firefoxMode === 'included' ? ['ChatMarks-Firefox.xpi', 'firefox-updates.json'] : [])];
        for (const name of downloads) {
          run('gh', ['release', 'download', tag, '-R', PUBLIC, '-p', name, '-D', downloaded]);
          if (await sha256(path.join(downloaded, name)) !== await sha256(path.join(assetsDir, name))) fail(`Download remoto divergente: ${name}`);
        }
      } finally { rmSync(downloaded, { recursive: true, force: true }); }
      const problems = await verifyReleaseAssets({ dir: assetsDir, tag, firefoxMode });
      if (problems.length) fail(`Verificacao final: ${problems.join('; ')}`);
    });
    await stage(() => {
      if (artifactDir) {
        console.log(`Artefatos precompilados preservados em ${artifactDir}; hashes remotos conferidos.`);
        return;
      }
      return backupReleaseArtifacts({ releaseDir: RELEASE, stateDir: STATE, tag, firefoxMode });
    }).then(backup => {
      if (backup) console.log(`Backup salvo em ${backup}`);
    });
  } finally {
    console.log('\nTempos por etapa:');
    for (const line of elapsed) console.log(line);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await releaseLocal(parseArgs(process.argv.slice(2))); }
  catch (error) { console.error(`LOCAL-RELEASE: ${error.message}`); process.exitCode = 1; }
}
