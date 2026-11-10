import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile, chmod, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const state = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.userData, getLocale: () => 'pt-BR' } }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn() }));
import { jarvisLocalStatus, likelyHallucination, speakJarvisLocal, transcribeJarvisLocal, wavLevels, whisperLanguage } from '../src/main/jarvis-local.js';

/** 16 kHz mono 16-bit PCM WAV: a sine tone at the given amplitude (0 = digital silence). */
function wav(seconds: number, amplitude: number): Buffer {
  const samples = Math.round(16_000 * seconds);
  const data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF', 0, 'ascii'); data.writeUInt32LE(36 + samples * 2, 4); data.write('WAVE', 8, 'ascii');
  data.write('fmt ', 12, 'ascii'); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16_000, 24); data.writeUInt32LE(32_000, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36, 'ascii'); data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 220 * i / 16_000) * amplitude * 32767), 44 + i * 2);
  return data;
}

let directory = '';
let previousPath = '';
const binary = async (file: string, contents: string): Promise<void> => {
  await writeFile(file, `#!/bin/sh\n${contents}\n`, { mode: 0o700 });
  await chmod(file, 0o700);
};
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'marks-local-test-'));
  state.userData = directory;
  previousPath = process.env.PATH ?? '';
  process.env.MARKS_TEST_WAV = path.join(directory, 'input.wav');
  await writeFile(process.env.MARKS_TEST_WAV, wav(2, 0.3));
  const bin = path.join(directory, 'test-bin');
  await mkdir(bin);
  await binary(path.join(bin, 'ffmpeg'), 'if [ "$1" = "-version" ]; then exit 0; fi\nwhile [ "$#" -gt 1 ]; do shift; done\ncp "$MARKS_TEST_WAV" "$1"');
  process.env.PATH = `${bin}:${previousPath}`;
});
afterEach(async () => {
  process.env.PATH = previousPath;
  delete process.env.MARKS_TEST_WAV;
  await rm(directory, { recursive: true, force: true });
});

describe('Jarvis managed offline voice', () => {
  it('reports missing engines without downloading any file', async () => {
    const result = await jarvisLocalStatus();
    expect(result.stt).toBe(false);
    expect(result.tts).toBe(false);
    expect(result.ffmpeg).toBe(true);
  });

  const install = async (transcript = 'fala local'): Promise<string> => {
    const root = path.join(directory, 'modules', 'jarvis-local', 'current');
    await mkdir(path.join(root, 'whisper-bin-ubuntu-x64'), { recursive: true });
    await mkdir(path.join(root, 'piper'), { recursive: true });
    await writeFile(path.join(root, 'selection.json'), '"base"');
    await writeFile(path.join(root, 'ggml-base.bin'), 'synthetic');
    await writeFile(path.join(root, 'pt_BR-faber-medium.onnx'), 'synthetic');
    await writeFile(path.join(root, 'pt_BR-faber-medium.onnx.json'), '{}');
    const args = path.join(directory, 'whisper-args');
    await binary(path.join(root, 'whisper-bin-ubuntu-x64', 'whisper-cli'), `echo "$@" > '${args}'\nwhile [ "$#" -gt 1 ]; do if [ "$1" = "-of" ]; then shift; printf '%s' '${transcript}' > "$1.txt"; exit 0; fi; shift; done\nexit 2`);
    await binary(path.join(root, 'piper', 'piper'), 'while [ "$#" -gt 1 ]; do if [ "$1" = "--output_file" ]; then shift; printf "RIFFsynthetic" > "$1"; exit 0; fi; shift; done\nexit 2');
    return args;
  };
  const whisperArgs = async (file: string): Promise<string | null> => readFile(file, 'utf8').then(v => v.trim(), () => null);
  const signal = () => new AbortController().signal;

  it('runs fake ffmpeg, whisper.cpp and Piper with local model files and no network', async () => {
    const args = await install();
    expect(await jarvisLocalStatus()).toMatchObject({ stt: true, tts: true, installed: true, model: 'base' });
    expect(await transcribeJarvisLocal(new Uint8Array([1, 2]), 'pt-BR', signal())).toBe('fala local');
    expect(await whisperArgs(args)).toMatch(/ -l pt -nth 0\.6 -sns -mc 0$/);
    expect(await speakJarvisLocal('Olá', signal())).toMatchObject({ mime: 'audio/wav' });
  });

  it('passes the UI language instead of auto when Jarvis has no explicit language', async () => {
    const args = await install();
    await transcribeJarvisLocal(new Uint8Array([1]), '', signal());
    expect(await whisperArgs(args)).toContain(' -l pt ');
    expect(whisperLanguage('pt-BR')).toBe('pt');
    expect(whisperLanguage('en_US')).toBe('en');
    expect(whisperLanguage('', () => 'pt-BR')).toBe('pt');
    expect(whisperLanguage('', () => '')).toBe('auto');
  });

  it('skips silent and too-short recordings without running Whisper', async () => {
    const args = await install('Ich bin der Herr der Spiele, der Hunkestabwas.');
    await writeFile(process.env.MARKS_TEST_WAV!, wav(3, 0));
    expect(await transcribeJarvisLocal(new Uint8Array([1]), 'pt-BR', signal())).toBe('');
    await writeFile(process.env.MARKS_TEST_WAV!, wav(0.2, 0.4));
    expect(await transcribeJarvisLocal(new Uint8Array([1]), 'pt-BR', signal())).toBe('');
    expect(await whisperArgs(args)).toBeNull();
  });

  it('drops known hallucination phrases on short or weak audio', async () => {
    await install('ご視聴ありがとうございました!');
    expect(await transcribeJarvisLocal(new Uint8Array([1]), 'pt-BR', signal())).toBe('');
    await install('Obrigado por assistir.');
    expect(await transcribeJarvisLocal(new Uint8Array([1]), 'pt-BR', signal())).toBe('');
    await install('Abra o projeto e rode os testes.');
    expect(await transcribeJarvisLocal(new Uint8Array([1]), 'pt-BR', signal())).toBe('Abra o projeto e rode os testes.');
  });

  it('measures WAV levels and classifies hallucinations', () => {
    expect(wavLevels(Buffer.from('RIFF'))).toBeNull();
    const silent = wavLevels(wav(1, 0))!;
    expect(silent.seconds).toBeCloseTo(1, 2);
    expect(silent.rms).toBe(0);
    const tone = wavLevels(wav(1, 0.3))!;
    expect(tone.rms).toBeGreaterThan(0.2);
    expect(tone.active).toBeGreaterThan(0.9);
    const short = { seconds: 2, rms: 0.05, active: 0.5 };
    const long = { seconds: 30, rms: 0.1, active: 0.8 };
    expect(likelyHallucination('Legendas pela comunidade Amara.org', short, 'pt')).toBe(true);
    expect(likelyHallucination('[Música]', long, 'pt')).toBe(true);
    expect(likelyHallucination('Obrigado por assistir a demonstração do sistema inteiro', long, 'pt')).toBe(false);
    expect(likelyHallucination('ご視聴ありがとうございました', long, 'pt')).toBe(true);
    expect(likelyHallucination('ご視聴ありがとうございました', long, 'ja')).toBe(false);
    expect(likelyHallucination('Bom dia, Jarvis.', short, 'pt')).toBe(false);
  });
});
