/** Read-only hardware preflight. No model is pulled, loaded or enabled by querying it. */
import os from 'node:os';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { localLlmStatus, type LocalLlmHardware, type LocalLlmStatus } from '../shared/local-llm.js';

const MIB = 1024 ** 2;

export function parseMemAvailable(meminfo: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB\s*$/m.exec(meminfo);
  if (!match) return null;
  const kib = Number(match[1]);
  return Number.isSafeInteger(kib) && kib >= 0 ? kib * 1024 : null;
}

export function parseNvidiaMemory(output: string): Pick<LocalLlmHardware, 'gpuName' | 'vramTotalBytes' | 'vramFreeBytes'> | null {
  const [line] = output.trim().split(/\r?\n/);
  if (!line) return null;
  // Query columns are fixed by the main process, never built from renderer input.
  const parts = line.split(',').map(value => value.trim());
  if (parts.length !== 3 || !parts[0] || parts[0].length > 180) return null;
  const total = Number(parts[1]);
  const free = Number(parts[2]);
  if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0 ||
      free < 0 || free > total || !Number.isInteger(total) || !Number.isInteger(free)) return null;
  return { gpuName: parts[0], vramTotalBytes: total * MIB, vramFreeBytes: free * MIB };
}

export async function detectLocalLlmHardware(): Promise<LocalLlmHardware> {
  let ramAvailableBytes = os.freemem();
  if (process.platform === 'linux') {
    try { ramAvailableBytes = parseMemAvailable(await readFile('/proc/meminfo', 'utf8')) ?? ramAvailableBytes; }
    catch { /* Memory probes never block the renderer or alter host configuration. */ }
  }
  const result: LocalLlmHardware = {
    platform: process.platform,
    cpuModel: os.cpus()[0]?.model ?? '',
    cpuThreads: os.cpus().length,
    ramTotalBytes: os.totalmem(),
    ramAvailableBytes: Math.min(os.totalmem(), ramAvailableBytes),
    gpuName: null, vramTotalBytes: null, vramFreeBytes: null, gpuError: 'not_found'
  };
  if (process.platform !== 'linux') return result;
  try {
    // Fixed argv; no shell, elevation, driver writes, downloads or model probing.
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile('/usr/bin/nvidia-smi',
        ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'],
        { timeout: 2500, maxBuffer: 4096, windowsHide: true },
        (error, output) => error ? reject(error) : resolve(output));
    });
    const parsed = parseNvidiaMemory(stdout);
    return parsed ? { ...result, ...parsed, gpuError: null } : { ...result, gpuError: 'unavailable' };
  } catch { return { ...result, gpuError: 'unavailable' }; }
}

export async function localLlmPreflight(): Promise<LocalLlmStatus> {
  return localLlmStatus(await detectLocalLlmHardware());
}
