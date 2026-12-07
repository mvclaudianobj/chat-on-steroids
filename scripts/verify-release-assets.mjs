import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import { releaseTargets } from './release-targets.mjs';

const BASE_RELEASE_FILES = releaseTargets('all').files;
const FIREFOX_RELEASE_FILES = ['ChatMarks-Firefox.xpi', 'firefox-updates.json'];

/** Explicit Firefox modes preserve the 10-file default and allow named 8-file releases. */
export function releaseFilesForFirefoxMode(firefoxMode = 'included') {
  if (firefoxMode === 'included') return [...BASE_RELEASE_FILES, ...FIREFOX_RELEASE_FILES];
  if (firefoxMode === 'omitted') return [...BASE_RELEASE_FILES];
  throw new Error(`firefoxMode must be included or omitted, got ${String(firefoxMode)}`);
}

/** Default release inventory remains the established 10-file Firefox-enabled path. */
export const RELEASE_FILES = releaseFilesForFirefoxMode('included');
const EXTENSION = 'ChatMarks-Extension.zip';
const FIREFOX = 'ChatMarks-Firefox.xpi';
const FIREFOX_UPDATES = 'firefox-updates.json';

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * What a user downloads, checked after publishing: every file is there and matches the published
 * checksum, and the published extension package is the tagged version with its build stamp (#568, #572).
 * Returns the problems in plain sentences; an empty list means the release is sound.
 */
export async function verifyReleaseAssets({ dir, tag, firefoxMode = 'included' }) {
  const releaseFiles = releaseFilesForFirefoxMode(firefoxMode);
  const sumsFile = path.join(dir, 'SHA256SUMS.txt');
  if (!existsSync(sumsFile)) return ['SHA256SUMS.txt is missing from the release.'];
  const problems = [];
  const sums = new Map();
  for (const line of readFileSync(sumsFile, 'utf8').split(/\r?\n/).filter(Boolean)) {
    const match = /^([a-f0-9]{64})  ([A-Za-z0-9._-]+)$/.exec(line);
    if (!match) { problems.push('SHA256SUMS.txt contains an invalid line.'); continue; }
    const [, hash, name] = match;
    if (sums.has(name)) { problems.push(`${name} appears more than once in SHA256SUMS.txt.`); continue; }
    if (!releaseFiles.includes(name)) { problems.push(`${name} is not part of the ${firefoxMode} Firefox release manifest.`); continue; }
    sums.set(name, hash.toLowerCase());
  }
  for (const name of releaseFiles) {
    const file = path.join(dir, name);
    if (!existsSync(file)) { problems.push(`${name} is missing from the release.`); continue; }
    if (!sums.has(name)) { problems.push(`${name} is not listed in SHA256SUMS.txt.`); continue; }
    if (await sha256(file) !== sums.get(name)) problems.push(`${name} does not match its SHA256SUMS.txt checksum.`);
  }
  if (firefoxMode === 'omitted') {
    for (const name of FIREFOX_RELEASE_FILES) {
      if (existsSync(path.join(dir, name))) problems.push(`${name} is not allowed when Firefox mode is omitted.`);
    }
  }
  const wanted = tag.replace(/^v/, '');
  const extension = path.join(dir, EXTENSION);
  if (existsSync(extension)) {
    const entries = unzipSync(readFileSync(extension));
    const stamp = entries['build-stamp.txt'] ? strFromU8(entries['build-stamp.txt']).trim() : '';
    if (!stamp) problems.push(`${EXTENSION} is missing build-stamp.txt.`);
    const manifest = entries['manifest.json'] ? JSON.parse(strFromU8(entries['manifest.json'])) : null;
    const version = manifest?.version ?? null;
    if (version !== wanted) problems.push(`The extension in ${EXTENSION} is version ${version ?? 'unknown'}, not ${wanted}.`);
  }
  // Firefox installs what firefox-updates.json names, after checking its hash: both must be this tag's.
  const firefox = path.join(dir, FIREFOX);
  const updates = path.join(dir, FIREFOX_UPDATES);
  if (firefoxMode === 'included' && existsSync(firefox) && existsSync(updates)) {
    const entries = unzipSync(readFileSync(firefox));
    const version = entries['manifest.json'] ? JSON.parse(strFromU8(entries['manifest.json'])).version ?? null : null;
    // A fourth part is the same release signed under another number, because Mozilla never signs
    // one twice (publish.yml `firefox_build`; v2.1.43 shipped add-on 2.1.43.1).
    const ours = typeof version === 'string' && (version === wanted || (version.startsWith(`${wanted}.`) && /^[1-9]\d{0,2}$/.test(version.slice(wanted.length + 1))));
    if (!ours) problems.push(`The add-on in ${FIREFOX} is version ${version ?? 'unknown'}, not ${wanted}.`);
    let offered = [];
    try { offered = Object.values(JSON.parse(readFileSync(updates, 'utf8')).addons ?? {}).flatMap(addon => addon.updates ?? []); } catch { /* reported below */ }
    const hash = `sha256:${await sha256(firefox)}`;
    const expectedLink = `https://github.com/mvclaudianobj/chat-on-steroids/releases/download/v${wanted}/${FIREFOX}`;
    if (!offered.some(update => update.version === (ours ? version : wanted) && update.update_hash === hash && update.update_link === expectedLink)) {
      problems.push(`${FIREFOX_UPDATES} does not offer ${FIREFOX} of ${tag} with its checksum.`);
    }
  }
  return problems;
}

async function main() {
  const args = process.argv.slice(2);
  const [dir, tag] = args;
  let report;
  let firefoxMode = 'included';
  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--firefox-mode' && args[i + 1] && !args[i + 1].startsWith('--')) firefoxMode = args[++i];
    else if (arg.startsWith('--firefox-mode=')) firefoxMode = arg.slice('--firefox-mode='.length);
    else if (!arg.startsWith('--') && !report) report = arg;
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  if (!dir || !tag) throw new Error('Usage: node scripts/verify-release-assets.mjs <folder> <tag> [report.md] [--firefox-mode included|omitted]');
  const releaseFiles = releaseFilesForFirefoxMode(firefoxMode);
  const problems = await verifyReleaseAssets({ dir, tag, firefoxMode });
  if (report) writeFileSync(report, problems.map(problem => `- ${problem}`).join('\n') + '\n');
  if (problems.length) {
    for (const problem of problems) console.error(problem);
    process.exitCode = 1;
  } else console.log(`${tag}: all ${releaseFiles.length} ${firefoxMode} Firefox release assets match SHA256SUMS.txt and the extension package is the tagged build.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
