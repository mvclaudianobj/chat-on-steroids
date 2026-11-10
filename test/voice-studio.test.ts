import { expect, it, vi } from 'vitest';
import { VoiceStudioModule } from '../src/main/voice-studio.js';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

it('installs a pinned tag and controls only its own fake processes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'voice-studio-fixture-'));
  const launched: string[] = [];
  const killed: number[] = [];
  const execute = vi.fn(async (_binary: string, args: string[]) => {
    if (args[0] === 'clone') {
      await mkdir(args.at(-1)!, { recursive: true });
      await writeFile(path.join(args.at(-1)!, 'package.json'), '{}');
    }
    return args[0] === 'rev-parse' ? 'beeaae08204f0de5f49d4a087ef2b0ea8fecfcb9' : '';
  });
  const module = new VoiceStudioModule({
    root: () => root,
    platform: () => 'linux',
    execute,
    launch: vi.fn((binary, args) => {
      launched.push(binary + ' ' + args.join(' '));
      return { pid: 55, exitCode: null, killed: false, kill: vi.fn(), on: vi.fn(), once: vi.fn() };
    }),
    stop: vi.fn(child => { if (child.pid) killed.push(child.pid); }),
    fetch: vi.fn(async (url: string) => {
      if (url.includes('.well-known')) return new Response(JSON.stringify(launched.length ? { protocol: 'voicestudio.speech.v1' } : {}));
      if (url.endsWith('/voices')) return new Response(JSON.stringify({
        voices: [{ type: 'profile', voice_id: 'sample-1', name: 'Sample', language: 'pt-BR' }],
        engines: [{ id: 'local-tts', cloning: true }]
      }));
      if (url.endsWith('/speech')) return new Response(new Uint8Array([73, 68, 51]));
      return new Response(JSON.stringify({ text: 'Transcrição de exemplo' }));
    }),
    open: vi.fn()
  });
  try {
    await module.action('install');
    expect(execute.mock.calls.some(([, args]) => args[0] === 'clone' && args.includes('v0.5.7'))).toBe(true);
    await module.action('start');
    expect(launched).toEqual(['bun run dev:api', 'bun run dev:frontend']);
    expect(await module.voices()).toEqual([{ id: 'sample-1', name: 'Sample' }]);
    expect((await module.speak('Olá', 'sample-1', new AbortController().signal)).mime).toBe('audio/mpeg');
    expect(await module.transcribe(new Uint8Array([1]), 'audio/webm', 'pt-BR', new AbortController().signal)).toBe('Transcrição de exemplo');
    await module.action('stop');
    expect(killed).toEqual([55, 55]);
    await module.action('uninstall');
    expect((await module.status()).installed).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function onlineWith(fetchVoiceStudio: (url: string, options?: RequestInit) => Promise<Response>): VoiceStudioModule {
  return new VoiceStudioModule({
    root: () => '/unused/voice-studio',
    platform: () => 'linux',
    execute: vi.fn(async () => ''),
    launch: vi.fn(() => { throw new Error('must not launch'); }),
    stop: vi.fn(),
    fetch: (url, options) => url.includes('.well-known')
      ? Promise.resolve(new Response(JSON.stringify({ protocol: 'voicestudio.speech.v1' })))
      : fetchVoiceStudio(url, options),
    open: vi.fn()
  });
}

it('reads the official GET /v1/audio/voices contract and preserves legacy list variants', async () => {
  const official = onlineWith(async () => new Response(JSON.stringify({
    voices: [
      { type: 'profile', voice_id: 'profile-1', name: 'Voz autorizada', language: 'pt-BR' },
      { type: 'preset', id: 'alloy', name: 'Alloy' },
      { voice_id: '../unsafe', name: 'Invalid' }
    ],
    engines: [{ id: 'tts-local', supports_cloning: true }]
  })));
  expect(await official.voices()).toEqual([
    { id: 'profile-1', name: 'Voz autorizada' },
    { id: 'alloy', name: 'Alloy' }
  ]);
  for (const shape of [
    [{ voice_id: 'legacy-1', name: 'Older' }],
    { data: [{ id: 'legacy-1', name: 'Older' }] }
  ]) {
    expect(await onlineWith(async () => new Response(JSON.stringify(shape))).voices())
      .toEqual([{ id: 'legacy-1', name: 'Older' }]);
  }
});

function chunked(size: number, count: number): { response: Response; consumed: () => number; cancelled: () => boolean } {
  let pulled = 0;
  let cancelled = false;
  const response = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= count) { controller.close(); return; }
      pulled++;
      controller.enqueue(new Uint8Array(size).fill(65));
    },
    cancel() { cancelled = true; }
  }));
  return { response, consumed: () => pulled, cancelled: () => cancelled };
}

it('stops reading chunked JSON after the byte cap rather than buffering the whole response', async () => {
  const oversized = chunked(8 * 1024, 64);
  const studio = onlineWith(async () => oversized.response);
  await expect(studio.voices()).rejects.toThrow('response is too large');
  expect(oversized.consumed()).toBeLessThan(30);
  expect(oversized.cancelled()).toBe(true);
});

it('stops reading chunked TTS audio after 8 MiB, without buffering an unlimited body', async () => {
  const oversized = chunked(256 * 1024, 48);
  const studio = onlineWith(async () => oversized.response);
  await expect(studio.speak('Olá', 'profile-1', new AbortController().signal))
    .rejects.toThrow('VoiceStudio audio too large');
  expect(oversized.consumed()).toBeLessThan(40);
  expect(oversized.cancelled()).toBe(true);
});

it('does not manage experimental platforms or accept unsupported actions', async () => {
  const module = new VoiceStudioModule({
    root: () => '/unused/voice-studio',
    platform: () => 'win32',
    execute: vi.fn(async () => ''),
    launch: vi.fn(() => { throw new Error('must not launch'); }),
    stop: vi.fn(),
    fetch: vi.fn(async () => new Response('{}')),
    open: vi.fn()
  });
  await expect(module.action('install')).rejects.toThrow('experimental');
  await expect(module.action('start')).rejects.toThrow('experimental');
  await expect(module.action('open')).rejects.toThrow('experimental');
});

it('reports the exact failed installation stage and does not keep staging', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'voice-studio-error-'));
  const execute = vi.fn(async (_bin: string, args: string[]) => {
    if (args[0] === 'clone') {
      await mkdir(args.at(-1)!, { recursive: true });
      await writeFile(path.join(args.at(-1)!, 'package.json'), '{}');
    }
    if (args[0] === 'rev-parse') return 'beeaae08204f0de5f49d4a087ef2b0ea8fecfcb9';
    if (args[0] === 'install') throw new Error('synthetic missing package');
    return '';
  });
  const module = new VoiceStudioModule({ root: () => root, platform: () => 'linux', execute,
    launch: vi.fn(() => { throw new Error('not launched'); }), stop: vi.fn(),
    fetch: vi.fn(async () => new Response('{}')), open: vi.fn() });
  try {
    await expect(module.action('install')).rejects.toThrow(/falha em bun install: synthetic missing package/);
    expect(await import('node:fs/promises').then(fs => fs.stat(path.join(root, 'staging')).catch(() => null))).toBeNull();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('finds safe executables without relying on any host binary', async () => {
  const { resolveVoiceTool } = await import('../src/main/voice-studio.js');
  const make = (mode: number, uid = 1000, gid = 1000, type: 'file' | 'dir' = 'file') =>
    ({ mode, uid, gid, isFile: () => type === 'file', isDirectory: () => type === 'dir' });
  const metadata = new Map<string, ReturnType<typeof make>>([
    ['/owned/bun', make(0o755)], ['/owned', make(0o775, 1000, 1000, 'dir')],
    ['/root/bin/bun', make(0o755, 0, 0)], ['/root/bin', make(0o755, 0, 0, 'dir')],
    ['/unsafe/bun', make(0o777)], ['/unsafe', make(0o755, 1000, 1000, 'dir')],
    ['/shared/bun', make(0o755)], ['/shared', make(0o775, 1000, 2000, 'dir')],
    ['/foreign/bun', make(0o755, 2000)], ['/foreign', make(0o755, 1000, 1000, 'dir')],
    ['/world/bun', make(0o755)], ['/world', make(0o777, 1000, 1000, 'dir')],
    ['/root-group/bun', make(0o775, 0, 0)], ['/root-group', make(0o755, 0, 0, 'dir')],
    ['/group-binary/bun', make(0o775, 1000, 2000)], ['/group-binary', make(0o755, 1000, 1000, 'dir')]
  ]);
  const lookup = (candidates: string[]) => ({ candidates, uid: 1000, gid: 1000,
    stat: async (file: string) => { const entry = metadata.get(file); if (!entry) throw Error('ENOENT'); return entry; },
    realpath: async (file: string) => file });
  const env = { HOME: '/unused', PATH: 'relative::/world:/owned' };
  expect(await resolveVoiceTool('bun', env, lookup(['/owned/bun']))).toBe('/owned/bun');
  expect(await resolveVoiceTool('bun', env, lookup(['/root/bin/bun']))).toBe('/root/bin/bun');
  for (const candidate of ['/unsafe/bun', '/shared/bun', '/foreign/bun', '/world/bun', '/root-group/bun', '/group-binary/bun', 'relative/bun', '']) {
    await expect(resolveVoiceTool('bun', env, lookup([candidate]))).rejects.toThrow('local seguro');
  }
  expect(await resolveVoiceTool('bun', env, lookup(['/unsafe/bun', '/owned/bun']))).toBe('/owned/bun');
});

it('preserves old staging when previous run needs inspection', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'voice-studio-stale-'));
  const staging = path.join(root, 'staging');
  await mkdir(staging);
  await writeFile(path.join(staging, 'keep.txt'), 'must survive');
  const module = new VoiceStudioModule({ root: () => root, platform: () => 'linux',
    execute: vi.fn(async () => { throw Error('should not run'); }),
    launch: vi.fn(() => { throw Error('should not launch'); }), stop: vi.fn(),
    fetch: vi.fn(async () => new Response('{}')), open: vi.fn() });
  try {
    await expect(module.action('install')).rejects.toThrow('needs inspection');
    expect(await import('node:fs/promises').then(fs => fs.readFile(path.join(staging, 'keep.txt'), 'utf8'))).toBe('must survive');
  } finally { await rm(root, { recursive: true, force: true }); }
});
