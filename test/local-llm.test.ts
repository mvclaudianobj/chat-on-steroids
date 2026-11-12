import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOCAL_LLM_MODELS, localLlmDownloadableModel, localLlmFit, localLlmStatus, type LocalLlmHardware
} from '../src/shared/local-llm.js';

const GIB = 1024 ** 3;
const hardware = (overrides: Partial<LocalLlmHardware> = {}): LocalLlmHardware => ({
  platform: 'linux', cpuModel: 'Test CPU', cpuThreads: 24, ramTotalBytes: 32 * GIB,
  ramAvailableBytes: 14 * GIB, gpuName: 'NVIDIA test GPU',
  vramTotalBytes: 8188 * 1024 ** 2, vramFreeBytes: 6506 * 1024 ** 2,
  gpuError: null, ...overrides
});

describe('LLM Chat Marks initial catalog and safety fence', () => {
  it('is always OFF and cannot download, open a port, start a runtime or claim measured speed', () => {
    const view = localLlmStatus(hardware());
    expect(view).toMatchObject({
      enabled: false, running: false, apiListening: false,
      installationAllowed: false, apiAddress: null
    });
    expect(Object.keys(view)).not.toContain('install');
    expect(view.models.map(item => item.role)).toEqual(['reviewer', 'programmer', 'operator', 'reasoning', 'general', 'reasoning', 'operator']);
    for (const item of view.models) {
      expect(item.downloadable).toBe(Boolean(item.ollamaName));
      if(item.ollamaName) expect(item.sha256).toMatch(/^[a-f0-9]{64}$/);
      else expect(item.sha256).toBeNull();
      expect(item.tokensPerSecond).toBeNull();
      expect(item.downloaded).toBe(false);
      expect(item.source.startsWith('https://huggingface.co/')||item.source.startsWith('https://ollama.com/')).toBe(true);
      expect(['Apache-2.0', 'MIT']).toContain(item.license);
    }
  });

  it('fits Qwen Q4 in available VRAM but requires hybrid for Bonsai and GPT-OSS', () => {
    expect(localLlmStatus(hardware()).models.map(item => item.fit)).toEqual([
      'hybrid', 'gpu', 'insufficient', 'hybrid',
      'gpu', 'gpu', 'gpu'
    ]);
    expect(LOCAL_LLM_MODELS[0]?.weightBytes).toBe(5_950_000_000);
  });

  it('fails closed on memory pressure and never grants CPU operator before integrity review', () => {
    expect(localLlmStatus(hardware({ ramAvailableBytes: 2 * GIB, vramFreeBytes: 2 * GIB }))
      .models.slice(0,4).map(model => model.fit)).toEqual(['insufficient', 'insufficient', 'insufficient', 'insufficient']);
    expect(localLlmFit(LOCAL_LLM_MODELS[2]!, hardware({ ramAvailableBytes: 31 * GIB }))).toBe('insufficient');
    expect(localLlmStatus(hardware({ gpuName: null, vramFreeBytes: null, vramTotalBytes: null, gpuError: 'unavailable' }))
      .models[1]?.fit).toBe('unknown');
  });
  it('only admits exact reviewed Ollama tags with full upstream manifests',()=>{
    expect(localLlmDownloadableModel('qwen3:8b-q4_K_M')?.weightSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(localLlmDownloadableModel('qwen3:8b')).toBeNull();
    expect(localLlmDownloadableModel('bitnet-2b4t')).toBeNull();
    expect(localLlmDownloadableModel('gpt-oss-20b')).toBeNull();
  });
});

const calls = vi.hoisted(() => ({
  files: [] as string[],
  argv: [] as string[][],
  stdout: 'NVIDIA RTX test, 8188, 6506\n',
  fail: false
}));
vi.mock('node:child_process', () => ({
  execFile: (command: string, args: string[], options: unknown,
    callback: (err: Error | null, stdout: string, stderr: string) => void) => {
    calls.files.push(command); calls.argv.push(args);
    expect(options).toMatchObject({ timeout: 2500, maxBuffer: 4096 });
    callback(calls.fail ? new Error('unavailable') : null, calls.stdout, '');
  }
}));

const { detectLocalLlmHardware, parseNvidiaMemory, parseMemAvailable } = await import('../src/main/local-llm.js');
beforeEach(() => { calls.files = []; calls.argv = []; calls.stdout = 'NVIDIA RTX test, 8188, 6506\n'; calls.fail = false; });
afterEach(() => { vi.restoreAllMocks(); });

describe('read-only hardware preflight', () => {
  it('parses GPU and Linux MemAvailable strictly', () => {
    expect(parseNvidiaMemory('NVIDIA GeForce RTX 4060 Laptop GPU, 8188, 6506')).toEqual({
      gpuName: 'NVIDIA GeForce RTX 4060 Laptop GPU', vramTotalBytes: 8188 * 1024 ** 2,
      vramFreeBytes: 6506 * 1024 ** 2
    });
    expect(parseNvidiaMemory('NVIDIA, 8188, 20000')).toBeNull();
    expect(parseNvidiaMemory('NVIDIA, nan, 12')).toBeNull();
    expect(parseNvidiaMemory('NVIDIA, 500, -3')).toBeNull();
    expect(parseNvidiaMemory('malformed')).toBeNull();
    expect(parseMemAvailable('MemTotal: 32000 kB\nMemAvailable: 12345 kB\n')).toBe(12345 * 1024);
    expect(parseMemAvailable('MemAvailable: -1 kB')).toBeNull();
  });

  it('runs one fixed read-only nvidia-smi probe, never a shell command', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const result = await detectLocalLlmHardware();
    expect(result).toMatchObject({
      gpuName: 'NVIDIA RTX test',
      vramTotalBytes: 8188 * 1024 ** 2,
      vramFreeBytes: 6506 * 1024 ** 2,
      gpuError: null
    });
    expect(calls.files).toEqual(['/usr/bin/nvidia-smi']);
    expect(calls.argv).toEqual([[
      '--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'
    ]]);
  });

  it('does not mistake a failed GPU probe for zero available memory or crash the panel', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    calls.fail = true;
    const result = await detectLocalLlmHardware();
    expect(result.gpuName).toBeNull();
    expect(result.gpuError).toBe('unavailable');
    expect(result.ramAvailableBytes).toBeGreaterThan(0);
    expect(localLlmStatus(result).enabled).toBe(false);
  });
});
