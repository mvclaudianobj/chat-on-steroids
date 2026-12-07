import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = path.join(root, 'resources/marks-agent/manifest.json');

export function verifyMarksAgentPackage() {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+-\d+$/.test(manifest.version) ||
      manifest.file !== `marks-agent_${manifest.version}_amd64.deb` ||
      typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
    throw new Error('Marks Agent manifest is invalid.');
  }

  const deb = path.join(root, 'resources/marks-agent/linux/x64', manifest.file);
  const bytes = readFileSync(deb);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== manifest.sha256) throw new Error('Marks Agent package SHA-256 does not match its manifest.');

  const config = yaml.load(readFileSync(path.join(root, 'electron-builder.yml'), 'utf8'));
  const commonResources = JSON.stringify(config.extraResources ?? []);
  const windows = JSON.stringify({ files: config.win?.files ?? [], extraResources: config.win?.extraResources ?? [] });
  const linux = JSON.stringify(config.linux?.extraResources ?? []);
  if (/marks-agent/i.test(commonResources) || /marks-agent/i.test(windows) ||
      !linux.includes('resources/marks-agent/manifest.json') || !linux.includes('resources/marks-agent/linux/${arch}')) {
    throw new Error('Marks Agent resources must be Linux-only.');
  }

  const arm64 = path.join(root, 'resources/marks-agent/linux/arm64');
  if (!existsSync(path.join(arm64, 'UNSUPPORTED.txt')) ||
      existsSync(path.join(arm64, manifest.file)) ||
      readFileSync(path.join(arm64, 'UNSUPPORTED.txt'), 'utf8').trim() !== 'Marks Agent is packaged only for Linux x64 (Debian amd64).') {
    throw new Error('Marks Agent arm64 resource must remain explicitly unsupported and package-free.');
  }
  process.stdout.write(`Marks Agent package ${manifest.version} verified (${manifest.sha256}); resources are Linux-only.\n`);
  return manifest;
}

export default async function beforePack(context) {
  verifyMarksAgentPackage();
  // electron-builder Arch enum: x64 = 1, arm64 = 3.
  if (context.electronPlatformName === 'linux' && !['x64', 'arm64', 1, 3].includes(context.arch))
    throw new Error('Marks Agent resource packaging supports only Linux x64 and arm64 targets.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) verifyMarksAgentPackage();
