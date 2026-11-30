import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { OpenDesignStatus } from '../../shared/plugins.js';

export const OPEN_DESIGN_ID = 'opendesign';
export const OPEN_DESIGN_VERSION = '0.27.2';
export const OPEN_DESIGN_DAEMON = 'http://127.0.0.1:7456';
export const OPEN_DESIGN_SKILL_LIMIT = 256;
const OPEN_DESIGN_SKILL_TEXT_LIMIT = 128_000;

export interface OpenDesignExecutable {
  command: string;
  version: string;
}

export const OPEN_DESIGN_ARGS = ['mcp', '--daemon-url', OPEN_DESIGN_DAEMON] as const;

export interface OpenDesignSkillRow {
  id: string;
  name: string;
  description: string;
  revision: string;
}

type SpawnLike = typeof spawn;

function runBounded(command: string, args: string[], spawnProcess: SpawnLike = spawn): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnProcess(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { reject(new Error('OpenDesign executable could not be started')); return; }
    let output = '';
    const collect = (chunk: Buffer | string): void => {
      output += String(chunk);
      if (Buffer.byteLength(output) > 16_384) {
        child.kill();
        reject(new Error('OpenDesign identification output exceeded its limit'));
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('OpenDesign identification timed out'));
    }, 4_000);
    timer.unref?.();
    child.once('error', () => { clearTimeout(timer); reject(new Error('OpenDesign executable could not be started')); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(output.slice(0, 16_384));
      else reject(new Error('Executable is not a verified OpenDesign CLI'));
    });
  });
}

function envPath(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATH ?? env.Path ?? '';
  return raw.split(path.delimiter).filter(Boolean);
}

function candidatePaths(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const home = env.HOME ?? env.USERPROFILE ?? os.homedir();
  const wrapper = path.join(home, '.local', 'share', 'open-design', 'bin', 'open-design-od');
  const candidates = [wrapper];
  if (platform !== 'win32') for (const directory of envPath(env)) candidates.push(path.join(directory, 'od'));
  return [...new Set(candidates.map(candidate => path.resolve(candidate)))];
}

function isCoreutilsOd(candidate: string, real: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return false;
  const denied = new Set(['/usr/bin/od', '/bin/od']);
  return denied.has(path.resolve(candidate)) || denied.has(path.resolve(real));
}

/** Detect by a concrete per-user wrapper or an identity-checked CLI; never accept coreutils od. */
export async function detectOpenDesignExecutable(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawnProcess?: SpawnLike;
} = {}): Promise<OpenDesignExecutable | null> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  for (const candidate of candidatePaths(env, platform)) {
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try { stat = await fs.lstat(candidate); } catch { continue; }
    if (!stat.isFile() || stat.isSymbolicLink() || (platform !== 'win32' && (stat.mode & 0o111) === 0)) continue;
    let real: string;
    try { real = await fs.realpath(candidate); } catch { continue; }
    if (isCoreutilsOd(candidate, real, platform)) continue;
    try {
      const versionText = await runBounded(real, ['--version'], options.spawnProcess);
      if (!/opendesign/i.test(versionText)) continue;
      const mcpHelp = await runBounded(real, ['mcp', '--help'], options.spawnProcess);
      if (!/\bmcp\b/i.test(mcpHelp) || !/opendesign/i.test(`${versionText}\n${mcpHelp}`)) continue;
      // OpenDesign's own (third-party) version, never a Chat Marks release: written without the shared
      // release pattern on purpose, so the app's version checks stay on isReleaseVersion.
      const version = versionText.match(/(?:^|[^0-9])(\d+(?:\.\d+){2}(?:[-+][\w.-]+)?)(?:$|[^\w.-])/)?.[1] ?? 'unknown';
      return { command: real, version };
    } catch { /* A named executable is not enough proof of product identity. */ }
  }
  return null;
}

/** OpenDesign's own PRIVACY.md says optional analytics are disabled when the build has no keys. */
export function openDesignEnvironment(input: Record<string, string>): Record<string, string> {
  const env = { ...input };
  for (const key of Object.keys(env))
    if (/^(?:POSTHOG_(?:KEY|HOST)|NEXT_PUBLIC_POSTHOG_(?:KEY|HOST)|LANGFUSE_(?:PUBLIC_KEY|SECRET_KEY|BASEURL|HOST))$/i.test(key)) delete env[key];
  env.DO_NOT_TRACK = '1';
  return env;
}

function boundedLabel(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : '';
}

/** Parse MCP list_skills JSON with strict count, identity and text bounds. */
export function parseOpenDesignSkills(payload: unknown): OpenDesignSkillRow[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const rows = (payload as { skills?: unknown }).skills;
  if (!Array.isArray(rows) || rows.length > OPEN_DESIGN_SKILL_LIMIT) return [];
  const seen = new Set<string>();
  const output: OpenDesignSkillRow[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const item = row as Record<string, unknown>;
    const id = boundedLabel(item.id, 100);
    const name = boundedLabel(item.name ?? item.title ?? item.id, 100);
    const description = boundedLabel(item.description ?? item.summary, 300);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id) || !name || seen.has(id)) continue;
    seen.add(id);
    const revision = createHash('sha256').update(JSON.stringify([id, name, description])).digest('hex');
    output.push({ id, name, description, revision });
  }
  return output;
}

export function openDesignSkillLibraryId(row: OpenDesignSkillRow): string {
  const stem = row.name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 34) || 'skill';
  return `opendesign-${stem}-${createHash('sha256').update(row.id).digest('hex').slice(0, 10)}`;
}

export function parseOpenDesignSkillBody(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > OPEN_DESIGN_SKILL_TEXT_LIMIT || value.length > OPEN_DESIGN_SKILL_TEXT_LIMIT)
    throw new Error('OpenDesign returned an invalid or oversized Skill resource');
  return value;
}

export async function openDesignDaemonHealth(input: {
  fetcher?: typeof fetch;
  url?: string;
  timeoutMs?: number;
} = {}): Promise<{ healthy: boolean; version: string | null }> {
  const url = new URL(input.url ?? `${OPEN_DESIGN_DAEMON}/api/health`);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || (!input.url && url.port !== '7456') ||
      url.pathname !== '/api/health' || url.username || url.password || url.search || url.hash)
    throw new Error('OpenDesign health is restricted to its loopback endpoint');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 2_000);
  try {
    const response = await (input.fetcher ?? fetch)(url, { method: 'GET', redirect: 'error', signal: controller.signal });
    if (!response.ok) return { healthy: false, version: null };
    if (!response.body) return { healthy: false, version: null };
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > 8_192) {
          await reader.cancel().catch(() => undefined);
          return { healthy: false, version: null };
        }
        chunks.push(next.value);
      }
    } finally { reader.releaseLock(); }
    const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))));
    const parsed = JSON.parse(body) as { ok?: unknown; version?: unknown };
    return parsed?.ok === true
      ? { healthy: true, version: typeof parsed.version === 'string' ? parsed.version.slice(0, 64) : null }
      : { healthy: false, version: null };
  } catch { return { healthy: false, version: null }; }
  finally { clearTimeout(timer); }
}

export async function openDesignStatus(): Promise<OpenDesignStatus> {
  const executable = await detectOpenDesignExecutable();
  const health = await openDesignDaemonHealth();
  return { installed: executable !== null, version: executable?.version ?? null, daemon: health.healthy ? 'healthy' : executable ? 'offline' : 'unknown' };
}

/** Re-identify the executable immediately before every process launch. */
export async function verifyOpenDesignLaunch(input: {
  command: string; args: string[]; version?: string; env?: NodeJS.ProcessEnv;
}): Promise<void> {
  if (input.args.length !== OPEN_DESIGN_ARGS.length || input.args.some((arg, i) => arg !== OPEN_DESIGN_ARGS[i]))
    throw new Error('OpenDesign launch arguments changed; reconnect the verified plugin.');
  const detected = await detectOpenDesignExecutable({ env: input.env });
  if (!detected || path.resolve(detected.command) !== path.resolve(input.command) ||
      (input.version && input.version !== 'unknown' && detected.version !== input.version))
    throw new Error('OpenDesign executable identity changed; reconnect the verified plugin.');
}
