import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { load as loadYaml } from 'js-yaml';
// @ts-expect-error Release planner is an ESM Node script without a declaration file.
import { releaseTargets } from '../scripts/release-targets.mjs';
// @ts-expect-error Release artifact verification is an ESM Node script without types.
import { RELEASE_FILES, releaseFilesForFirefoxMode } from '../scripts/verify-release-assets.mjs';
import { stagedArtifact, manualDownloadName, manualDownloadUrl } from '../src/main/update.js';
import { extensionDownloadUrl } from '../src/main/version.js';

const read = (filename: string): string => readFileSync(new URL(`../${filename}`, import.meta.url), 'utf8');

it('checks only the Marks GitHub release and downloads its platform-specific binaries', () => {
  const update = read('src/main/update.ts');
  expect(update).toContain("const REPO = 'mvclaudianobj/chat-on-steroids'");
  expect(update).not.toContain("const REPO = 'totec448-spec/chat-on-steroids'");
  expect(stagedArtifact('win32', 'x64', undefined, true)?.name).toBe('ChatMarks-Setup-x64.exe');
  expect(stagedArtifact('linux', 'x64', '/opt/marks.AppImage', true)?.name).toBe('ChatMarks-Linux-x64.AppImage');
  // The generic packaged-Linux case is deliberately not classified as a Debian install.
  expect(stagedArtifact('linux', 'arm64', undefined, true)?.name).not.toBe('ChatMarks-Linux-arm64.deb');
  expect(manualDownloadName('linux', 'arm64', undefined, true)).toBeNull();
  expect(manualDownloadUrl('2.1.37', 'ChatMarks-Linux-arm64.deb')).toBe(
    'https://github.com/mvclaudianobj/chat-on-steroids/releases/download/v2.1.37/ChatMarks-Linux-arm64.deb'
  );
  expect(extensionDownloadUrl('2.1.37')).toBe(
    'https://github.com/mvclaudianobj/chat-on-steroids/releases/download/v2.1.37/ChatMarks-Extension.zip'
  );
});

it('makes the published file list exactly match the release planner and the packager', () => {
  const planned = releaseTargets('all').files as string[];
  // The four enabled platforms (macOS is declared but disabled for now) produce 8 core assets;
  // the tag-only Mozilla signing job adds the signed Firefox add-on and update manifest.
  expect(planned).toHaveLength(8);
  const targets = JSON.parse(read('.github/release-targets.json')) as Array<{ platform: string; enabled?: boolean }>;
  expect(targets.filter(target => target.platform === 'darwin').map(target => target.enabled)).toEqual([false, false]);
  expect(planned.some(name => name.includes('macOS'))).toBe(false);
  expect(RELEASE_FILES).toEqual([...planned, 'ChatMarks-Firefox.xpi', 'firefox-updates.json']);
  expect(releaseFilesForFirefoxMode('omitted')).toEqual(planned);
  expect(planned.every(name => name.startsWith('ChatMarks-'))).toBe(true);
  const builder = loadYaml(read('electron-builder.yml')) as any;
  expect(builder.nsis.artifactName).toBe('ChatMarks-Setup-${arch}.${ext}');
  expect(builder.mac.artifactName).toBe('ChatMarks-macOS-${arch}.${ext}');
  expect(builder.linux.artifactName).toBe('ChatMarks-Linux-${env.COS_PACKAGE_ARCH}.${ext}');
  expect(read('scripts/package-native-sources.mjs')).toContain('ChatMarks-Native-Sources.tar.gz');
});

it('runs the one complete release suite through the host memory and lock wrapper', () => {
  const local = read('scripts/release-local.mjs');
  expect(local).toContain("run('bash', [path.join(STATE, 'run-full-suite.sh'), ROOT])");
  expect(local).not.toContain("['vitest', 'run'");
});

it('checks tag releases in CI; signing and publication belong to the local script', () => {
  const publish = loadYaml(read('.github/workflows/publish.yml')) as any;
  const workflow = loadYaml(read('.github/workflows/release.yml')) as any;
  const verification = loadYaml(read('.github/workflows/verify-release.yml')) as any;
  // YAML 1.1 parsers can parse `on` as boolean true; require it in the source as well.
  expect(read('.github/workflows/publish.yml')).toMatch(/on:\s*\n\s*push:\s*\n\s*tags:/);
  expect(Object.keys(publish.jobs)).toEqual(['preflight']);
  expect(publish.permissions.contents).toBe('read');
  expect(read('.github/workflows/publish.yml')).not.toMatch(/web-ext sign|gh release create/);
  const local = read('scripts/release-local.mjs');
  for (const name of ['checkReleaseAbsent', 'verifyReleaseAssets', 'release', 'firefox-update-manifest.mjs', '--channel=unlisted', 'SHA256SUMS.txt']) expect(local).toContain(name);
  const assembly = workflow.jobs.assemble.steps.find((step: any) => step.name === 'Create SHA-256 checksums').run;
  expect(assembly).toContain('sha256sum');
  expect(verification.jobs.verify.if).toBe("github.repository == 'mvclaudianobj/chat-on-steroids'");
  expect(read('.github/workflows/release.yml')).toContain('release/ChatMarks-Extension.zip');
  const preflight = publish.jobs.preflight.steps.find((step: any) => step.name === 'Verify version and release notes');
  expect(preflight.run).toContain('node scripts/verify-release-version.mjs');
  // Platform suites run in the sharded verify matrix and gate both packaging and assembly.
  expect(workflow.jobs.assemble.needs).toContain('verify');
  expect(workflow.jobs.assemble.needs).not.toContain('contracts');
  expect(workflow.jobs.verify.needs).toBe('plan');
  expect(workflow.jobs.verify.strategy.matrix.include).toBe('${{ fromJSON(needs.plan.outputs.verify) }}');
  expect(workflow.jobs.plan.outputs.verify).toBe('${{ steps.plan.outputs.verify }}');
  const verifySteps = workflow.jobs.verify.steps;
  const unitTests = verifySteps.find((step: any) => step.name === 'Unit tests');
  expect(unitTests.run).toContain('npx vitest run --shard=${{ matrix.shard }}');
  expect(unitTests.env.COS_TEST_RETRY).toBe('${{ matrix.retry }}');
  expect(verifySteps.find((step: any) => step.name === 'Tests that need the machine to themselves').run)
    .toContain('--maxWorkers=1');
  expect(workflow.jobs.package.needs).toEqual(['plan', 'verify']);
  expect(workflow.jobs.package.steps.some((step: any) => step.run === 'npm run verify:ci')).toBe(false);
  const cache = workflow.jobs.package.steps.find((step: any) => step.name === 'Reuse Electron packaging downloads');
  expect(cache.uses).toMatch(/^actions\/cache@[a-f0-9]{40}$/);
  expect(cache.with.key).toContain('matrix.arch');
  expect(cache.with.key).toContain("hashFiles('package-lock.json')");
  expect(cache.with.path).toContain('ELECTRON_CACHE');
  expect(cache.with.path).toContain('ELECTRON_BUILDER_CACHE');
  expect(workflow.jobs.package.steps.find((step: any) => step.name === 'Verify package metadata').run)
    .toContain('node scripts/verify-release-version.mjs --package-only');
  // Separating the full suite into parallel jobs must not drop the source/license
  // checks that ran on the three secondary native architectures before acceleration.
  const secondary = workflow.jobs.package.steps.find((step: any) => step.name === 'Verify source contracts (secondary architecture)');
  expect(secondary.if).toContain("matrix.platform == 'win32' && matrix.arch == 'arm64'");
  expect(secondary.if).toContain("matrix.platform == 'darwin' && matrix.arch == 'x64'");
  expect(secondary.if).toContain("matrix.platform == 'linux' && matrix.arch == 'arm64'");
  expect(secondary.run).toContain('npm run typecheck');
  expect(secondary.run).toContain('npm run verify:notices');
  expect(workflow.jobs.package.steps.indexOf(secondary)).toBeLessThan(
    workflow.jobs.package.steps.findIndex((step: any) => step.name === 'Package')
  );
  for (const name of ['Prove native runner target', 'Package', 'Smoke packaged runtime natively',
    'Audit packaged macOS bundle metadata and Mach-O payloads', 'Verify generated macOS archives',
    'Launch packaged macOS app normally', 'Install generated DEB on target distro',
    'Launch installed DEB normally under Xvfb', 'Execute generated static-runtime AppImage']) {
    expect(workflow.jobs.package.steps.some((step: any) => step.name === name), name).toBe(true);
  }
  const native = workflow.jobs.package.steps.find((step: any) => step.name === 'Verify tag matches package version');
  expect(native.run).toContain('node scripts/verify-release-version.mjs');
  const linuxScript = workflow.jobs.package.steps.find((step: any) => step.name === 'Install generated DEB on target distro').run;
  expect(linuxScript).toContain('node scripts/release-version.mjs --deb');
  const extensionScript = workflow.jobs.assemble.steps.find((step: any) => step.name === 'Package standalone extension').run;
  expect(extensionScript).toContain('node scripts/verify-release-version.mjs --package-only');
});
