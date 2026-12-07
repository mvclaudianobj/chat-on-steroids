import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error Packaging scripts are plain JavaScript ESM helpers.
import beforePack, { verifyMarksAgentPackage } from '../scripts/verify-marks-agent-package.mjs';
// @ts-expect-error Packaging scripts are plain JavaScript ESM helpers.
import afterPack from '../scripts/afterpack-macos-adhoc-seal.mjs';

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe('Marks Agent packaging', () => {
  it('verifies the manifest digest and Linux-only builder resources', () => {
    expect(verifyMarksAgentPackage()).toMatchObject({ version: '0.7.63-1', file: 'marks-agent_0.7.63-1_amd64.deb' });
  });

  it.each([1, 3, 'x64', 'arm64'])('accepts Linux architecture %s', async (arch) => {
    await expect(beforePack({ electronPlatformName: 'linux', arch })).resolves.toBeUndefined();
  });

  it.each([0, 2, 4, 'ia32', '1', undefined])('rejects unsupported Linux architecture %s', async (arch) => {
    await expect(beforePack({ electronPlatformName: 'linux', arch }))
      .rejects.toThrow('Marks Agent resource packaging supports only Linux x64 and arm64 targets.');
  });

  it('accepts a Windows payload without a Debian package', async () => {
    const appOutDir = await mkdtemp(path.join(os.tmpdir(), 'marks-agent-win-payload-'));
    temporaryDirectories.push(appOutDir);
    await mkdir(path.join(appOutDir, 'resources'), { recursive: true });
    await writeFile(path.join(appOutDir, 'resources', 'app.asar'), 'test payload');
    await expect(afterPack({ electronPlatformName: 'win32', appOutDir } as never)).resolves.toBeUndefined();
  });

  it('rejects a Debian package copied into a Windows payload', async () => {
    const appOutDir = await mkdtemp(path.join(os.tmpdir(), 'marks-agent-win-payload-'));
    temporaryDirectories.push(appOutDir);
    await mkdir(path.join(appOutDir, 'resources', 'marks-agent'), { recursive: true });
    await writeFile(path.join(appOutDir, 'resources', 'marks-agent', 'marks-agent_0.7.63-1_amd64.deb'), 'unexpected');
    await expect(afterPack({ electronPlatformName: 'win32', appOutDir } as never))
      .rejects.toThrow('Windows app payload contains a Debian Marks Agent package');
  });
});
