/**
 * Stage the pinned Linux agent-desktop CLI and its required helper for AppImage/DEB.
 * The upstream archive is verified before extraction; no system installation is performed.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AGENT_DESKTOP } from './packaging-versions.mjs';
import { normalizeArch, parseTarget, tarExecutableForPlatform } from './packaging-targets.mjs';
import { fetchWithRetry } from './fetch-retry.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cacheDir = path.join(root, 'node_modules', '.cache', 'agent-desktop');
const stagingRoot = path.join(root, 'resources', 'packaging', 'desktop', 'linux');
const say = (message) => process.stdout.write(`${message}\n`);

export function agentDesktopAssetName(archValue) {
  const arch = normalizeArch(archValue);
  const target = AGENT_DESKTOP.targets.linux[arch];
  if (!target) throw new Error(`No agent-desktop pin for linux-${arch}`);
  return `agent-desktop-v${AGENT_DESKTOP.version}-${target.upstreamArch}-${target.triple}.tar.gz`;
}

export function verifyAgentDesktopArchive(archive, expectedSha256) {
  const actual = createHash('sha256').update(archive).digest('hex');
  if (actual !== expectedSha256) throw new Error(`agent-desktop checksum mismatch: expected ${expectedSha256}, got ${actual}`);
  return actual;
}

function listArchive(archivePath) {
  const output = execFileSync(tarExecutableForPlatform(), ['-tzf', archivePath], { encoding: 'utf8' });
  return output.trim().split(/\r?\n/).filter(Boolean).sort();
}

export async function stageAgentDesktop({ arch: archValue, archivePath, outDir } = {}) {
  const arch = normalizeArch(archValue);
  const target = AGENT_DESKTOP.targets.linux[arch];
  if (!target) throw new Error(`No agent-desktop pin for linux-${arch}`);
  const name = agentDesktopAssetName(arch);
  const bytes = await readFile(archivePath);
  verifyAgentDesktopArchive(bytes, target.sha256);
  const entries = listArchive(archivePath);
  const expected = ['agent-desktop', 'agent-desktop-linux-clipboard-owner'];
  if (entries.length !== expected.length || entries.some((entry, index) => entry !== expected[index])) {
    throw new Error(`Unexpected files in ${name}: ${entries.join(', ')}`);
  }

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  execFileSync(tarExecutableForPlatform(), ['-xzf', archivePath, '-C', outDir], { stdio: 'inherit' });
  for (const file of expected) await chmod(path.join(outDir, file), 0o755);
  await writeFile(path.join(outDir, 'VERSION'), `${AGENT_DESKTOP.version}\n`, 'utf8');
  return { arch, version: AGENT_DESKTOP.version, files: [...expected, 'VERSION'] };
}

async function download(url, target) {
  if (existsSync(target)) return;
  const response = await fetchWithRetry(url, { headers: { 'user-agent': 'chat-marks-build' } });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  await writeFile(target, Buffer.from(await response.arrayBuffer()));
}

async function main() {
  const { platform, arch } = parseTarget();
  if (platform !== 'linux') throw new Error('agent-desktop is bundled only in Linux packages');
  const target = AGENT_DESKTOP.targets.linux[arch];
  const asset = agentDesktopAssetName(arch);
  const cachePath = path.join(cacheDir, asset);
  const outDir = path.join(stagingRoot, arch);
  const url = `https://github.com/vercel-labs/agent-desktop/releases/download/v${AGENT_DESKTOP.version}/${asset}`;

  await mkdir(cacheDir, { recursive: true });
  await download(url, cachePath);
  const actual = verifyAgentDesktopArchive(await readFile(cachePath), target.sha256);
  say(`agent-desktop ${AGENT_DESKTOP.version} linux-${arch} checksum ok (${actual.slice(0, 16)}...)`);
  const result = await stageAgentDesktop({ arch, archivePath: cachePath, outDir });
  say(`agent-desktop ${result.version} linux-${arch} staged (${result.files.join(', ')})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`\nCould not bundle agent-desktop: ${error.message}\n`);
    process.exit(1);
  });
}
