/** Build-time pinned Linux staging. Never fetches at app startup or touches CLI config/userData. */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stage = join(root, 'resources', 'packaging', 'claude-mem', 'linux');
export const PINS = Object.freeze({
  release: '16.1.3',
  npm: { file: 'claude-mem-16.1.3.tgz', url: 'https://registry.npmjs.org/claude-mem/-/claude-mem-16.1.3.tgz', sha256: '68ece315714cde7cf6d062df1ea88c35bd19f6ebffb4115550c547db2a04b29e' },
  bun: { file: 'bun-linux-x64-1.4.5.zip', url: 'https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip', sha256: '94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb', binarySha256: 'f05d28a3862f4b84395c7fa32480b835dd47482e80b7e7a49a115227f0c06083', version: '1.4.5' },
  workerSha256: '16cfe9e0dc3347a0a88a8190e08d63d17a8501d3a348b1c3f475b61fca260898'
});
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
function verify(path, expected) { if (!existsSync(path) || sha(path) !== expected) throw new Error(`claude-mem pinned SHA-256 mismatch: ${path}`); }
function packageManifest(root) {
  const files = {};
  const walk = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      const relative = absolute.slice(root.length + 1).split('\\').join('/');
      if (entry.isSymbolicLink()) throw new Error('claude-mem package contains a symlink');
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile()) files[relative] = sha(absolute);
      else throw new Error('claude-mem package contains an unsupported file');
    }
  };
  walk(root);
  return files;
}
const maxArchiveBytes = pin => pin.file.endsWith('.zip') ? 160 * 1024 * 1024 : 32 * 1024 * 1024;
/** Downloads only during package preparation, streams to a private temp file, then verifies before use. */
export async function downloadPinnedArchive(pin, directory, fetchImpl = globalThis.fetch) {
  if (!pin || typeof pin.url !== 'string' || !/^https:\/\//.test(pin.url) || !/^[a-zA-Z0-9._-]+$/.test(pin.file) || !/^[a-f0-9]{64}$/.test(pin.sha256))
    throw new Error('Invalid pinned claude-mem archive');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const destination = join(directory, pin.file);
  const partial = join(directory, `.${pin.file}.${process.pid}.${Date.now()}.partial`);
  const limit = maxArchiveBytes(pin);
  try {
    // GitHub release assets redirect to objects.githubusercontent.com; the pinned digest is
    // verified before extraction, and no credentials are sent with this request.
    const response = await fetchImpl(pin.url, { redirect: 'follow', signal: AbortSignal.timeout(180_000) });
    if (!response.ok || !response.body) throw new Error(`Pinned download failed (${response.status})`);
    const original = new URL(pin.url);
    const final = new URL(response.url || pin.url);
    const allowedHosts = original.hostname === 'github.com'
      ? new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'])
      : new Set([original.hostname]);
    if (final.protocol !== 'https:' || final.port || final.username || final.password || !allowedHosts.has(final.hostname))
      throw new Error('Pinned download redirected outside approved HTTPS hosts');
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > limit) throw new Error('Pinned download exceeds size limit');
    const digest = createHash('sha256');
    let received = 0;
    const counter = new Transform({ transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > limit) { callback(new Error('Pinned download exceeds size limit')); return; }
      digest.update(chunk);
      callback(null, chunk);
    } });
    await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
    if (digest.digest('hex') !== pin.sha256) throw new Error(`claude-mem pinned SHA-256 mismatch: ${pin.file}`);
    renameSync(partial, destination);
    verify(destination, pin.sha256);
    return destination;
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

async function archiveFor(pin, temp) {
  return downloadPinnedArchive(pin, join(temp, 'archives'));
}

export async function prepareClaudeMem(arch = 'x64') {
  if (!['x64', 'arm64'].includes(arch)) throw new Error('Invalid architecture');
  if (arch === 'arm64') {
    mkdirSync(join(stage, arch), { recursive: true });
    writeFileSync(join(stage, arch, 'UNAVAILABLE'), 'claude-mem requires a separately pinned arm64 Bun binary. Disabled.\n');
    return { supported: false };
  }
  const temp = mkdtempSync(join(tmpdir(), 'marks-brain-vendor-'));
  try {
    const npmArchive = await archiveFor(PINS.npm, temp);
    const bunArchive = await archiveFor(PINS.bun, temp);
    const extracted = join(temp, 'extracted');
    mkdirSync(extracted, { mode: 0o700 });
    execFileSync('tar', ['-xzf', npmArchive, '-C', extracted, 'package/plugin', 'package/LICENSE', 'package/NOTICE'], { timeout: 30000 });
    const src = join(extracted, 'package');
    const output = join(stage, 'x64');
    rmSync(output, { recursive: true, force: true });
    mkdirSync(output, { recursive: true });
    const worker = join(src, 'plugin', 'scripts', 'worker-service.cjs');
    verify(worker, PINS.workerSha256);
    // Keep the complete runtime surface (modes, viewer, hooks and helper scripts), while
    // excluding optional user-installable Skills and their large fixture trees.
    cpSync(join(src, 'plugin'), join(output, 'plugin'), {
      recursive: true,
      filter: path => !path.split(/[\\/]/).includes('skills')
    });
    for (const name of ['LICENSE', 'NOTICE']) copyFileSync(join(src, name), join(output, name));
    const bun = execFileSync('unzip', ['-p', bunArchive, 'bun-linux-x64/bun'], { timeout: 30000, maxBuffer: 160 * 1024 * 1024 });
    if (createHash('sha256').update(bun).digest('hex') !== PINS.bun.binarySha256) throw new Error('Extracted Bun checksum mismatch');
    writeFileSync(join(output, 'bun'), bun, { mode: 0o755 });
    chmodSync(join(output, 'bun'), 0o755);
    const manifest = { schema: 1, claudeMem: PINS.release, bun: PINS.bun.version,
      sha256: { bun: PINS.bun.binarySha256, worker: PINS.workerSha256 }, files: packageManifest(output) };
    writeFileSync(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    verify(join(output, 'bun'), PINS.bun.binarySha256);
    verify(join(output, 'plugin', 'scripts', 'worker-service.cjs'), PINS.workerSha256);
    return { supported: true, root: output };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arch = process.argv.find(s => s.startsWith('--arch='))?.slice(7) ?? 'x64';
  console.log(JSON.stringify(await prepareClaudeMem(arch)));
}
