/**
 * A process and HTTP adapter for the separately licensed VoiceStudio application.
 * AGPL code and model weights live in userData, never in the Chat Marks source or package.
 * Every network request here targets a fixed numeric loopback address.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { app, shell } from 'electron';
import { isReleaseVersion } from '../shared/types.js';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { logInfo, logWarn } from './logger.js';
import { MARKS_MODULE_SOURCES } from '../shared/module-sources.js';
import type { MarksModuleState, MarksModuleAction } from '../shared/modules.js';

const exec = promisify(execFile);
const REPO = 'https://github.com/debpalash/VoiceStudio.git';
const PINNED_TAG = 'v0.5.7';
const PINNED_SHA = 'beeaae08204f0de5f49d4a087ef2b0ea8fecfcb9';
const API = 'http://127.0.0.1:3900';
const UI = 'http://127.0.0.1:3902';
const MAX_AUDIO = 8 * 1024 * 1024;
type Proc = Pick<ChildProcess, 'pid' | 'kill' | 'on' | 'once' | 'exitCode' | 'killed'>;
export type StudioVoice = { id: string; name: string };

export interface VoiceStudioDeps {
  root(): string;
  platform(): NodeJS.Platform;
  execute(binary: string, args: string[], cwd?: string): Promise<string>;
  launch(binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Proc;
  stop(proc: Proc): void;
  fetch(url: string, options?: RequestInit): Promise<Response>;
  open(url: string): Promise<void>;
}

/** Desktop launchers often omit /usr/local/bin and ~/.bun/bin from PATH.
 * Never execute a tool controlled by another user or a shared writable group.
 */
export interface VoiceToolLookup {
  candidates?: string[];
  stat?: (file: string) => Promise<Pick<import('node:fs').Stats, 'uid' | 'gid' | 'mode' | 'isFile' | 'isDirectory'>>;
  realpath?: (file: string) => Promise<string>;
  uid?: number;
  gid?: number;
}
export async function resolveVoiceTool(name: 'bun' | 'git' | 'uv', env = process.env, lookup: VoiceToolLookup = {}): Promise<string> {
  const home = env.HOME || os.homedir();
  const candidates = lookup.candidates ?? [...(env.PATH || '').split(path.delimiter)
    .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, name)),
    ...(name === 'git' ? ['/usr/bin/git', '/usr/local/bin/git'] :
      name === 'bun' ? ['/usr/local/bin/bun', path.join(home, '.bun/bin/bun')] :
      [path.join(home, '.local/bin/uv'), '/usr/local/bin/uv', '/usr/bin/uv'])];
  const stat = lookup.stat ?? (file => fs.stat(file));
  const realpath = lookup.realpath ?? (file => fs.realpath(file));
  const uid = lookup.uid ?? process.getuid?.() ?? -1;
  const gid = lookup.gid ?? process.getgid?.() ?? -1;
  const safe = (entry: Awaited<ReturnType<typeof stat>>): boolean => {
    if (entry.uid !== 0 && entry.uid !== uid) return false;
    if ((entry.mode & 0o002) !== 0) return false;
    if ((entry.mode & 0o020) !== 0 && !(uid === gid && entry.uid === uid && entry.gid === gid)) return false;
    return true;
  };
  for (const file of new Set(candidates)) {
    if (!path.isAbsolute(file)) continue;
    try {
      const target = await realpath(file);
      if (!path.isAbsolute(target)) continue;
      const [binary, directory, targetDirectory] = await Promise.all([
        stat(target), stat(path.dirname(file)), stat(path.dirname(target))
      ]);
      if (binary.isFile() && (binary.mode & 0o111) && safe(binary) &&
          directory.isDirectory() && safe(directory) &&
          targetDirectory.isDirectory() && safe(targetDirectory)) return file;
    } catch { /* Missing or unsafe candidate: try the next location. */ }
  }
  throw new Error(`${name} não encontrado em local seguro. Instale ${name} ou inclua um diretório confiável no PATH do Chat Marks.`);
}

function voiceEnv(): NodeJS.ProcessEnv {
  const home = process.env.HOME || os.homedir();
  return { ...process.env, PATH: [process.env.PATH || '', '/usr/local/bin', '/usr/bin',
    path.join(home, '.bun/bin'), path.join(home, '.local/bin')].join(path.delimiter), GIT_TERMINAL_PROMPT: '0' };
}

const actual: VoiceStudioDeps = {
  root: () => path.join(app.getPath('userData'), 'modules', 'voice-studio'),
  platform: () => process.platform,
  execute: async (binary, args, cwd) => (await exec(binary, args, {
    cwd, timeout: 25 * 60_000, maxBuffer: 1024 * 1024,
    env: voiceEnv()
  })).stdout.trim(),
  launch: (binary, args, cwd, env) => spawn(binary, args, {
    cwd, env, detached: process.platform !== 'win32', stdio: 'ignore'
  }),
  stop: child => {
    // Signal only the children created and retained by this module, never a port owner.
    if (!child.pid || child.exitCode !== null) return;
    try {
      if (process.platform === 'win32') child.kill('SIGTERM');
      else process.kill(-child.pid, 'SIGTERM');
    } catch { child.kill('SIGTERM'); }
  },
  fetch: (url, options) => fetch(url, { ...options, redirect: 'error' }),
  open: url => shell.openExternal(url)
};

const identifier = /^[a-zA-Z0-9][\w.:/@+-]{0,199}$/;
const voiceIdentifier = /^[a-zA-Z0-9][\w.:-]{0,127}$/;
function validateId(id: string, pattern: RegExp): string {
  if (!pattern.test(id)) throw new Error('Invalid VoiceStudio model or voice.');
  return id;
}
function versionOrder(a: string, b: string): number {
  const va = a.slice(1).split('.').map(Number), vb = b.slice(1).split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    const difference = (va[i] ?? 0) - (vb[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}
/** Refuse every path outside the module's own userData directory or a symlink. */
async function safeDirectory(folder: string): Promise<boolean> {
  const stat = await fs.lstat(folder).catch(() => null);
  return !!stat && stat.isDirectory() && !stat.isSymbolicLink();
}
async function jsonResponse(response: Response, max = 96_000): Promise<unknown> {
  if (!response.ok) throw new Error(`VoiceStudio HTTP ${response.status}.`);
  const raw = new TextDecoder().decode(await readBounded(response, max, 'VoiceStudio response is too large.'));
  try { return JSON.parse(raw) as unknown; } catch { throw new Error('Invalid VoiceStudio response.'); }
}

async function readBounded(response: Response, max: number, message: string): Promise<Uint8Array> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > max) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(message);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) throw new Error(message);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

export class VoiceStudioModule {
  private backend: Proc | null = null;
  private frontend: Proc | null = null;
  private busy = false;
  constructor(private readonly deps: VoiceStudioDeps = actual) {}
  private source(): string { return path.join(this.deps.root(), 'source'); }
  private async installed(): Promise<boolean> {
    return await safeDirectory(this.source()) &&
      (await fs.stat(path.join(this.source(), 'package.json')).catch(() => null))?.isFile() === true;
  }
  async healthy(): Promise<boolean> {
    try {
      const result = await this.deps.fetch(`${API}/.well-known/voicestudio-speech`, { signal: AbortSignal.timeout(2000) });
      const doc = await jsonResponse(result, 16_000);
      return !!doc && typeof doc === 'object' &&
        (doc as { protocol?: unknown }).protocol === 'voicestudio.speech.v1';
    } catch { return false; }
  }
  async status(): Promise<MarksModuleState> {
    const installed = await this.installed();
    const running = installed && await this.healthy();
    const owned = this.backend !== null;
    return {
      id: 'voice-studio', name: 'VoiceStudio', description: 'Estúdio local de clonagem de voz, TTS e transcrição',
      source: MARKS_MODULE_SOURCES['voice-studio'],
      installed, running, enabled: owned, supported: this.deps.platform() === 'linux',
      consoleAvailable: running && !!this.frontend, managementUrl: running && this.frontend ? UI : '',
      detail: this.busy ? 'Instalação ou atualização em andamento.'
        : !installed ? 'Instale a versão independente v0.5.7; requisitos: Git, Bun, Python/uv e cerca de 10 GB livres.'
          : running ? 'API local na porta 3900. Configure e autorize vozes clonadas no estúdio.'
            : 'Instalado, serviço parado. Os modelos são obtidos pelo próprio VoiceStudio, sob consentimento.'
    };
  }
  /** Source fetch is explicit; all work stays in userData, with no sudo or installer scripts. */
  private async acquire(update: boolean): Promise<void> {
    if (this.busy) throw new Error('VoiceStudio is busy.');
    if (this.backend || this.frontend) throw new Error('Stop VoiceStudio before updating.');
    if (this.deps.platform() !== 'linux') throw new Error('VoiceStudio module management is experimental on this platform.');
    this.busy = true;
    const root = this.deps.root();
    let step = 'preflight';
    const record = (next: string): void => { step = next; logInfo(`VoiceStudio ${update ? 'update' : 'install'}: ${next}`); };
    record(step);
    const staging = path.join(root, 'staging');
    const previous = path.join(root, 'previous');
    let createdStaging = false;
    try {
      const exists = await this.installed();
      if (update !== exists) throw new Error(update ? 'Install VoiceStudio first.' : 'VoiceStudio is already installed.');
      await fs.mkdir(root, { recursive: true, mode: 0o700 });
      if (!await safeDirectory(root)) throw new Error('Unsafe module directory.');
      if (await fs.lstat(staging).catch(() => null) || await fs.lstat(previous).catch(() => null)) {
        throw new Error('Previous VoiceStudio operation needs inspection.');
      }
      let tag = PINNED_TAG, expected = PINNED_SHA;
      if (update) {
        const list = await this.deps.execute('git', ['ls-remote', '--tags', '--refs', REPO]);
        const candidates = list.split('\n').map(line => {
          const match = /^([a-f0-9]{40})\s+refs\/tags\/(v[^\s]+)$/.exec(line);
          return match && isReleaseVersion(match[2]!.slice(1)) ? { sha: match[1]!, tag: match[2]! } : null;
        }).filter((value): value is { sha: string; tag: string } => value !== null)
          .sort((a, b) => versionOrder(b.tag, a.tag));
        if (candidates[0] && versionOrder(candidates[0].tag, PINNED_TAG) >= 0) {
          tag = candidates[0].tag; expected = candidates[0].sha;
        }
      }
      record('git clone');
      createdStaging = true;
      await this.deps.execute('git', ['clone', '--depth', '1', '--single-branch', '--branch', tag, REPO, staging]);
      record('verify SHA');
      const checkout = await this.deps.execute('git', ['rev-parse', 'HEAD'], staging);
      if (checkout !== expected) throw new Error('VoiceStudio tag identity changed during download.');
      record('bun install');
      const bun = this.deps === actual ? await resolveVoiceTool('bun') : 'bun';
      await this.deps.execute(bun, ['install', '--frozen-lockfile'], staging);
      record('setup:api');
      if (this.deps === actual) await resolveVoiceTool('uv');
      await this.deps.execute(bun, ['run', 'setup:api'], staging);
      record('completed');
      if (exists) await fs.rename(this.source(), previous);
      try { await fs.rename(staging, this.source()); }
      catch (error) {
        if (exists) await fs.rename(previous, this.source());
        throw error;
      }
      if (exists) await fs.rm(previous, { recursive: true, force: true });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logWarn(`VoiceStudio ${update ? 'update' : 'install'} failed at ${step}: ${reason.slice(0, 400)}`);
      // Delete only staging created by this operation, never user voice profiles/data.
      if (createdStaging && await safeDirectory(staging)) await fs.rm(staging, { recursive: true, force: true });
      throw new Error(`VoiceStudio: falha em ${step}: ${reason.slice(0, 240)}`);
    } finally { this.busy = false; }
  }
  async action(action: MarksModuleAction): Promise<void> {
    if (action === 'install' || action === 'update') return this.acquire(action === 'update');
    if (this.deps.platform() !== 'linux') throw new Error('VoiceStudio controls are experimental on this platform.');
    if (action === 'stop') {
      if (this.frontend) this.deps.stop(this.frontend);
      if (this.backend) this.deps.stop(this.backend);
      this.frontend = null; this.backend = null;
      return;
    }
    if (action === 'restart') { await this.action('stop'); return this.action('start'); }
    if (action === 'start') {
      if (!await this.installed()) throw new Error('Install VoiceStudio first.');
      if (this.backend) return;
      if (await this.healthy()) throw new Error('Port 3900 is already owned by another VoiceStudio process.');
      const env = {
        ...voiceEnv(), OMNIVOICE_BIND_HOST: '127.0.0.1', OMNIVOICE_PORT: '3900',
        OMNIVOICE_DATA_DIR: path.join(this.deps.root(), 'data'),
        OMNIVOICE_UI_PORT: '3902', VOICESTUDIO_UI_PORT: '3902',
        VOICESTUDIO_DISABLE_UPDATER: '1'
      };
      const bun = this.deps === actual ? await resolveVoiceTool('bun') : 'bun';
      const backend = this.deps.launch(bun, ['run', 'dev:api'], this.source(), env);
      this.backend = backend;
      backend.once('exit', () => { if (this.backend === backend) this.backend = null; });
      backend.once('error', () => { if (this.backend === backend) this.backend = null; });
      const frontend = this.deps.launch(bun, ['run', 'dev:frontend'], this.source(), env);
      this.frontend = frontend;
      frontend.once('exit', () => { if (this.frontend === frontend) this.frontend = null; });
      frontend.once('error', () => { if (this.frontend === frontend) this.frontend = null; });
      return;
    }
    if (action === 'open') {
      if (!await this.healthy() || !this.frontend) throw new Error('Start the VoiceStudio interface first.');
      await this.deps.open(UI);
      return;
    }
    if (action === 'disable') return this.action('stop');
    if (action === 'enable') return this.action('start');
    if (action === 'uninstall') {
      await this.action('stop');
      if (!await safeDirectory(this.deps.root())) return;
      if (await safeDirectory(this.source())) await fs.rm(this.source(), { recursive: true, force: true });
      // Keep data/models/voice profiles so removal cannot destroy recordings.
      return;
    }
    throw new Error('Unsupported VoiceStudio operation.');
  }
  async voices(): Promise<StudioVoice[]> {
    if (!await this.healthy()) return [];
    const value = await jsonResponse(await this.deps.fetch(`${API}/v1/audio/voices`, { signal: AbortSignal.timeout(3000) }));
    const rows = Array.isArray(value) ? value : (value as { voices?: unknown; data?: unknown })?.voices
      ?? (value as { data?: unknown })?.data;
    return Array.isArray(rows) ? rows.flatMap((row: unknown) => {
      if (!row || typeof row !== 'object') return [];
      const v = row as { id?: unknown; voice_id?: unknown; name?: unknown };
      const id = typeof v.voice_id === 'string' ? v.voice_id : v.id;
      return typeof id === 'string' && voiceIdentifier.test(id)
        ? [{ id, name: typeof v.name === 'string' ? v.name.slice(0, 120) : id }] : [];
    }).slice(0, 100) : [];
  }
  async speak(text: string, voice: string, signal: AbortSignal): Promise<{ mime: string; bytes: Uint8Array }> {
    if (!await this.healthy()) throw new Error('Start VoiceStudio first.');
    const response = await this.deps.fetch(`${API}/v1/audio/speech`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: validateId(voice, voiceIdentifier), input: text, response_format: 'mp3' }),
      signal
    });
    if (!response.ok) throw new Error(`VoiceStudio speech HTTP ${response.status}.`);
    const length = Number(response.headers.get('content-length') || 0);
    if (length > MAX_AUDIO) throw new Error('VoiceStudio audio too large.');
    const bytes = await readBounded(response, MAX_AUDIO, 'VoiceStudio audio too large.');
    if (!bytes.length || bytes.length > MAX_AUDIO) throw new Error('Invalid VoiceStudio audio.');
    return { mime: 'audio/mpeg', bytes };
  }
  async transcribe(bytes: Uint8Array, mime: string, language: string, signal: AbortSignal): Promise<string> {
    if (!await this.healthy()) throw new Error('Start VoiceStudio first.');
    const form = new FormData();
    form.append('model', validateId('gpt-4o-transcribe', identifier));
    form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), mime === 'audio/ogg' ? 'jarvis.ogg' : mime === 'audio/mp4' ? 'jarvis.m4a' : 'jarvis.webm');
    if (language) form.append('language', language.slice(0, 35));
    const result = await jsonResponse(await this.deps.fetch(`${API}/v1/audio/transcriptions`, {
      method: 'POST', body: form, signal
    }), 64_000);
    const text = (result as { text?: unknown })?.text;
    if (typeof text !== 'string') throw new Error('VoiceStudio did not return transcription text.');
    return text.trim().slice(0, 32_000);
  }
}

export const voiceStudio = new VoiceStudioModule();
