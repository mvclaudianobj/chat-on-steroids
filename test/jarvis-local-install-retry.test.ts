import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const fixture = vi.hoisted(() => ({ userData: '', digests: [] as string[] }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.userData } }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn() }));
// A synthetic archive cannot have the pinned production SHA. Mock only digest()
// in this installer regression fixture; the regular Jarvis tests keep real SHA.
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    createHash: () => ({
      update: () => undefined,
      digest: () => {
        const next = fixture.digests.shift();
        if (!next) throw new Error('Unexpected digest during synthetic install');
        return next;
      }
    })
  };
});
import { installJarvisLocal, jarvisLocalStatus } from '../src/main/jarvis-local.js';

let directory = '';
let previousPath = '';
afterEach(async () => {
  process.env.PATH = previousPath;
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

describe('Jarvis installer directory failure recovery (REVIEW-F1)', () => {
  it('installs successfully on retry after an initial userData directory failure', async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'marks-jarvis-install-retry-'));
    previousPath = process.env.PATH ?? '';
    const bin = path.join(directory, 'bin');
    await mkdir(bin);
    const ffmpeg = path.join(bin, 'ffmpeg');
    await writeFile(ffmpeg, '#!/bin/sh\nexit 0\n');
    await chmod(ffmpeg, 0o700);
    process.env.PATH = `${bin}:${previousPath}`;

    const source = path.join(directory, 'archive-src');
    const whisper = path.join(source, 'whisper-bin-ubuntu-x64');
    const piper = path.join(source, 'piper');
    await mkdir(whisper, { recursive: true });
    await mkdir(piper);
    for (const file of [path.join(whisper, 'whisper-cli'), path.join(piper, 'piper')]) {
      await writeFile(file, '#!/bin/sh\nexit 0\n');
      await chmod(file, 0o700);
    }
    const whisperArchive = path.join(directory, 'whisper.tar.gz');
    const piperArchive = path.join(directory, 'piper.tar.gz');
    execFileSync('tar', ['-czf', whisperArchive, '-C', source, 'whisper-bin-ubuntu-x64']);
    execFileSync('tar', ['-czf', piperArchive, '-C', source, 'piper']);

    const bodies = [
      await readFile(whisperArchive),
      await readFile(piperArchive),
      Buffer.from('synthetic-whisper-model'),
      Buffer.from('synthetic-piper-voice'),
      Buffer.from('{"sample_rate":22050}')
    ];
    fixture.digests = [
      'a72becf15d7917f990f6313867a52638b82b7f9ef237fb0c980dac56a135781c',
      'a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992',
      '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
      '858555e3a064209c57088fe6bd70c4c3dc54d03eaa00c45d5ecaf43a33f95aa7',
      '7e694de195ae3fc36dd732c445eb04fb49b649854893cb5506b978f0d50a1d6f'
    ];
    const fetchMock = vi.fn(async () => {
      const body = bodies.shift();
      if (!body) throw new Error('Unexpected synthetic download');
      return new Response(new Uint8Array(body));
    });
    vi.stubGlobal('fetch', fetchMock);

    const blockedParent = path.join(directory, 'not-a-directory');
    await writeFile(blockedParent, 'file');
    fixture.userData = blockedParent;
    await expect(installJarvisLocal('base', new AbortController().signal)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();

    fixture.userData = directory;
    await expect(installJarvisLocal('base', new AbortController().signal)).resolves.toMatchObject({
      installed: true, stt: true, tts: true, model: 'base'
    });
    expect(await jarvisLocalStatus()).toMatchObject({ installed: true, model: 'base' });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fixture.digests).toEqual([]);
  });
});
