import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { access, constants, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';

export const MESH_PROXY_PORT = 9337;
export const MESH_MAX_REQUEST_BYTES = 2 * 1024 * 1024;
export const MESH_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const MESH_MAX_RESPONSE_CHUNK = 64 * 1024;
export const MESH_REQUEST_TIMEOUT_MS = 10 * 60_000;
export const MESH_MAX_SSE_LINE_CHARS = 1024 * 1024;
export const MESH_RESOURCE_LIMITS = Object.freeze({
  memoryBytes: 12 * 1024 * 1024 * 1024,
  cpuQuotaPercent: 200,
  processAndThreadLimit: 16,
  inferenceConcurrency: 1,
  threadsPerInference: 2,
  gpuAccess: false
});
const START_TIMEOUT_MS = 20_000;
const MAX_RUNNER_LINE_CHARS = 3 * 1024 * 1024;

type RunnerCommand =
  | { type: 'request'; id: number; method: 'GET' | 'POST'; path: '/v1/models' | '/v1/chat/completions'; headers: Record<string, string>; body: string }
  | { type: 'ack' | 'cancel'; id: number }
  | { type: 'stop' };

interface RunnerEvent {
  type: 'ready' | 'fatal' | 'headers' | 'chunk' | 'end' | 'error';
  id?: number;
  status?: number;
  contentType?: string;
  data?: string;
  error?: string;
}

interface RunnerTransport {
  readonly child: ChildProcess;
  send(command: RunnerCommand): boolean;
  onEvent(listener: (event: RunnerEvent) => void): () => void;
  stopScope(): Promise<void>;
  alive(): boolean;
}

export interface MeshBridgeHandle {
  readonly child: ChildProcess;
  readonly token: string;
  readonly port: number;
  readonly scopeUnit: string;
  probe(): Promise<boolean>;
  stop(): Promise<void>;
}

/** Only systemctl's explicit inactive status is sufficient to release a run snapshot. */
export function verifyMeshScopeInactive(systemctl: string, scopeUnit: string, spawnImpl: typeof spawn = spawn,
  timeoutMs = 3_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let check: ChildProcess;
    try { check = spawnImpl(systemctl, ['--user', 'is-active', '--quiet', scopeUnit], { stdio: 'ignore' }); }
    catch { reject(new Error('Mesh systemd scope verification failed; snapshot retained.')); return; }
    let settled = false;
    const finish = (message?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (message) reject(new Error(message));
      else resolve();
    };
    const timer = setTimeout(() => {
      try { check.kill(); } catch { /* cleanup cannot prove inactivity */ }
      finish('Mesh systemd scope verification timed out; snapshot retained.');
    }, timeoutMs);
    check.once('error', () => finish('Mesh systemd scope verification failed; snapshot retained.'));
    check.once('close', (code, signal) => finish(code === 3 && signal === null ? undefined
      : 'Mesh systemd scope inactivity is unverified; snapshot retained.'));
  });
}

interface ActiveRequest {
  id: number;
  request: IncomingMessage;
  response: ServerResponse;
  timer: NodeJS.Timeout;
  headersSent: boolean;
  responseBytes: number;
  dispatched: boolean;
  cancelled: boolean;
  waitingDrain: boolean;
}

function sendJson(response: ServerResponse, status: number, message: string): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  response.end(JSON.stringify({ error: message }));
}

function tokenMatches(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function isLoopbackPeer(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' ||
    address === '::ffff:7f00:1' || address === '0:0:0:0:0:ffff:7f00:1';
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const contentEncoding = request.headers['content-encoding'];
  if (contentEncoding && contentEncoding !== 'identity') throw new Error('unsupported-encoding');
  const rawLength = request.headers['content-length'];
  if (rawLength !== undefined) {
    if (typeof rawLength !== 'string' || !/^\d{1,10}$/.test(rawLength)) throw new Error('bad-length');
    if (Number(rawLength) > MESH_MAX_REQUEST_BYTES) throw new Error('too-large');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const value of request) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    total += chunk.length;
    if (total > MESH_MAX_REQUEST_BYTES) throw new Error('too-large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function validContentType(value: string | undefined): boolean {
  return value === 'application/json' || value?.startsWith('application/json;') === true;
}

export function waitForClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || (child.signalCode ?? null) !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('close', onClose);
      child.removeListener('exit', onExit);
      resolve(value);
    };
    const onClose = () => finish(true);
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(child.exitCode !== null || (child.signalCode ?? null) !== null), timeoutMs);
    child.once('close', onClose);
    child.once('exit', onExit);
  });
}

async function findExecutable(candidates: string[]): Promise<string> {
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* fixed candidate list */ }
  }
  throw new Error('Mesh requires unshare, ip, prlimit, systemd-run and systemctl.');
}

function sendRunner(transport: RunnerTransport, command: RunnerCommand): void {
  if (!transport.send(command)) throw new Error('Private Mesh runner is not writable.');
}

/**
 * Host-side authenticated API proxy. The upstream is only reachable inside the
 * private network namespace. One request is admitted before body reads, and each
 * SSE chunk is acknowledged only after the HTTP client has drained it.
 */
export async function createMeshProxy(
  transport: RunnerTransport,
  token: string,
  listenPort = MESH_PROXY_PORT,
  scopeUnit = 'chat-marks-mesh-test.scope'
): Promise<MeshBridgeHandle> {
  const server: Server = createServer({ maxHeaderSize: 8 * 1024 });
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 32;
  let active: ActiveRequest | null = null;
  let nextId = 1;
  let stopped = false;
  let actualPort = listenPort;

  const clearActive = (entry: ActiveRequest): void => {
    clearTimeout(entry.timer);
    if (active === entry) active = null;
  };
  const cancelActive = (entry: ActiveRequest, message: string, status: number): void => {
    if (entry.cancelled) return;
    entry.cancelled = true;
    clearTimeout(entry.timer);
    if (!entry.dispatched && !entry.request.destroyed) entry.request.destroy();
    if (entry.dispatched) {
      try { sendRunner(transport, { type: 'cancel', id: entry.id }); } catch { /* child exit handles cleanup */ }
    }
    if (!entry.response.destroyed && !entry.response.writableEnded) {
      if (!entry.headersSent) sendJson(entry.response, status, message);
      else entry.response.end();
    }
  };
  const onRunnerEvent = (event: RunnerEvent): void => {
    if (event.type === 'fatal') {
      if (active) {
        const entry = active;
        cancelActive(entry, 'Mesh service unavailable.', 503);
        clearActive(entry);
      }
      return;
    }
    const entry = active;
    if (!entry || event.id !== entry.id) return;
    if (event.type === 'headers') {
      const status = Number.isInteger(event.status) && (event.status ?? 0) >= 200 && (event.status ?? 0) <= 599
        ? event.status! : 502;
      const contentType = event.contentType === 'text/event-stream' ? 'text/event-stream' : 'application/json';
      entry.headersSent = true;
      if (!entry.cancelled && !entry.response.destroyed) {
        entry.response.writeHead(status, {
          'content-type': contentType,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-accel-buffering': 'no'
        });
      }
    } else if (event.type === 'chunk') {
      if (entry.waitingDrain) {
        cancelActive(entry, 'Mesh runner violated response backpressure.', 502);
        clearActive(entry);
        return;
      }
      if (typeof event.data !== 'string' || event.data.length > Math.ceil(MESH_MAX_RESPONSE_CHUNK * 4 / 3) + 8) {
        cancelActive(entry, 'Mesh response chunk is invalid.', 502);
        clearActive(entry);
        return;
      }
      const chunk = Buffer.from(event.data, 'base64');
      if (!chunk.length || chunk.length > MESH_MAX_RESPONSE_CHUNK || chunk.toString('base64') !== event.data) {
        cancelActive(entry, 'Mesh response chunk is invalid.', 502);
        clearActive(entry);
        return;
      }
      entry.responseBytes += chunk.length;
      if (entry.responseBytes > MESH_MAX_RESPONSE_BYTES) {
        cancelActive(entry, 'Mesh response exceeds the configured limit.', 502);
        clearActive(entry);
        return;
      }
      if (entry.cancelled || entry.response.destroyed || entry.response.writableEnded) {
        try { sendRunner(transport, { type: 'cancel', id: entry.id }); } catch { /* child exit */ }
        return;
      }
      // ACK is delayed until drain, so the runner cannot read another upstream chunk.
      const accepted = entry.response.write(chunk);
      if (accepted) {
        try { sendRunner(transport, { type: 'ack', id: entry.id }); } catch { cancelActive(entry, 'Mesh service unavailable.', 503); }
      } else {
        entry.waitingDrain = true;
        entry.response.once('drain', () => {
          if (active === entry && !entry.cancelled) {
            entry.waitingDrain = false;
            try { sendRunner(transport, { type: 'ack', id: entry.id }); }
            catch { cancelActive(entry, 'Mesh service unavailable.', 503); }
          }
        });
      }
    } else if (event.type === 'end' || event.type === 'error') {
      if (!entry.cancelled && !entry.response.destroyed && !entry.response.writableEnded) {
        if (event.type === 'error' && !entry.headersSent) sendJson(entry.response, 502, 'Mesh upstream request failed.');
        else entry.response.end();
      }
      clearActive(entry);
    }
  };
  const removeListener = (() => {
    // RunnerTransport implementations are EventEmitter-backed; keep the contract explicit.
    return transport.onEvent(onRunnerEvent);
  })();

  const dispatch = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (stopped || !transport.alive()) { sendJson(response, 503, 'Mesh service unavailable.'); return; }
    const host = request.headers.host?.toLowerCase();
    if (!isLoopbackPeer(request.socket.remoteAddress) ||
        (host !== `127.0.0.1:${actualPort}` && host !== `localhost:${actualPort}`)) {
      sendJson(response, 403, 'Forbidden.'); return;
    }
    if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] !== undefined ||
        request.headers['sec-fetch-mode'] !== undefined || request.headers['sec-fetch-dest'] !== undefined) {
      sendJson(response, 403, 'Browser-origin requests are not accepted.'); return;
    }
    if (!tokenMatches(request.headers.authorization, token)) {
      response.setHeader('www-authenticate', 'Bearer');
      sendJson(response, 401, 'Authentication required.'); return;
    }
    const method = request.method ?? '';
    const route = request.url ?? '';
    if (!((method === 'GET' && route === '/v1/models') || (method === 'POST' && route === '/v1/chat/completions'))) {
      sendJson(response, 404, 'Not found.'); return;
    }
    if (method === 'POST' && !validContentType(request.headers['content-type'])) {
      sendJson(response, 415, 'JSON requests are required.'); return;
    }
    if (active) { response.setHeader('retry-after', '1'); sendJson(response, 429, 'Mesh inference is busy.'); return; }

    // Reserve before the first await: slow/chunked bodies cannot race another request in.
    const id = nextId++;
    const entry: ActiveRequest = {
      id, request, response, timer: setTimeout(() => cancelActive(entry, 'Mesh request timed out.', 504), MESH_REQUEST_TIMEOUT_MS),
      headersSent: false, responseBytes: 0, dispatched: false, cancelled: false, waitingDrain: false
    };
    entry.timer.unref?.();
    active = entry;
    request.once('aborted', () => cancelActive(entry, 'Mesh client disconnected.', 499));
    response.once('close', () => {
      if (!response.writableEnded) cancelActive(entry, 'Mesh client disconnected.', 499);
    });
    try {
      const body = method === 'POST' ? await readRequestBody(request) : Buffer.alloc(0);
      if (active !== entry || entry.cancelled || response.destroyed || response.writableEnded) {
        clearActive(entry);
        return;
      }
      if (stopped || !transport.alive()) { sendJson(response, 503, 'Mesh service unavailable.'); clearActive(entry); return; }
      const headers: Record<string, string> = {};
      if (typeof request.headers['content-type'] === 'string') headers['content-type'] = request.headers['content-type'];
      if (typeof request.headers.accept === 'string') headers.accept = request.headers.accept.slice(0, 128);
      entry.dispatched = true;
      sendRunner(transport, {
        type: 'request', id, method: method as 'GET' | 'POST',
        path: route as '/v1/models' | '/v1/chat/completions', headers, body: body.toString('base64')
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (!entry.cancelled && !response.destroyed && !response.writableEnded) {
        const status = code === 'Mesh runner is not writable.' ? 503
          : code === 'too-large' ? 413 : code === 'unsupported-encoding' ? 415 : 400;
        sendJson(response, status, status === 503 ? 'Mesh service unavailable.' : 'Invalid request body.');
        response.once('finish', () => { if (!request.destroyed) request.destroy(); });
      } else if (!request.destroyed) {
        request.destroy();
      }
      clearActive(entry);
    }
  };

  server.on('request', (request, response) => { void dispatch(request, response).catch(() => sendJson(response, 500, 'Mesh proxy error.')); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') { reject(new Error('Mesh proxy did not bind a TCP port.')); return; }
      actualPort = address.port;
      resolve();
    });
  }).catch(error => { removeListener(); throw error; });

  const probe = async (): Promise<boolean> => {
    if (stopped || !transport.alive()) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    try {
      const response = await fetch(`http://127.0.0.1:${actualPort}/v1/models`, {
        redirect: 'error', headers: { authorization: `Bearer ${token}` }, signal: controller.signal
      });
      if (!response.ok) { await response.body?.cancel(); return false; }
      const text = await response.text();
      if (text.length > 1024 * 1024) return false;
      const body: unknown = JSON.parse(text);
      return !!body && typeof body === 'object' && Array.isArray((body as { data?: unknown }).data);
    } catch { return false; }
    finally { clearTimeout(timer); }
  };
  return {
    child: transport.child, token, port: actualPort, scopeUnit,
    probe,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (active) {
        const entry = active;
        cancelActive(entry, 'Mesh service stopping.', 503);
        clearActive(entry);
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
      removeListener();
      await transport.stopScope();
      if (active) clearActive(active);
    }
  };
}

/** Runner source executes only inside a private network namespace and cgroup scope. */
export const RUNNER_SOURCE = String.raw`
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const [binary, model, cwd, argsJson, ipPath, prlimitPath] = process.argv.slice(1);
const memoryLimit = ${MESH_RESOURCE_LIMITS.memoryBytes};
const maxRequestBytes = ${MESH_MAX_REQUEST_BYTES};
const maxResponseBytes = ${MESH_MAX_RESPONSE_BYTES};
const maxResponseChunk = ${MESH_MAX_RESPONSE_CHUNK};
const maxSseLine = ${MESH_MAX_SSE_LINE_CHARS};
const emit = async value => {
  if (!process.stdout.write(JSON.stringify(value) + '\n')) await new Promise(resolve => process.stdout.once('drain', resolve));
};
const ip = spawnSync(ipPath, ['link', 'set', 'lo', 'up'], { stdio: 'ignore' });
if (ip.error || ip.status !== 0) { void emit({ type: 'fatal', error: 'Private loopback namespace unavailable.' }); process.exit(1); }
const threads = String(${MESH_RESOURCE_LIMITS.threadsPerInference});
const env = { HOME: cwd, XDG_CONFIG_HOME: cwd + '/config', MESH_LLM_CONFIG: cwd + '/config/mesh.toml',
  PATH: '/usr/bin:/bin', LANG: 'C', OMP_NUM_THREADS: threads, OPENBLAS_NUM_THREADS: threads,
  MKL_NUM_THREADS: threads, NUMEXPR_NUM_THREADS: threads, RAYON_NUM_THREADS: threads, TOKIO_WORKER_THREADS: threads,
  CUDA_VISIBLE_DEVICES: '', HIP_VISIBLE_DEVICES: '', ROCR_VISIBLE_DEVICES: '' };
const child = spawn(prlimitPath, ['--as=' + String(memoryLimit), '--nofile=256', '--', binary, ...JSON.parse(argsJson)],
  { cwd, env, stdio: 'ignore' });
let ready = false, stopping = false, activeId = null, activeController = null, ackResolve = null;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitExit = async ms => {
  if (child.exitCode !== null || (child.signalCode ?? null) !== null) return true;
  return await Promise.race([new Promise(resolve => child.once('exit', () => resolve(true))), delay(ms).then(() => false)]);
};
const ack = () => { const resolve = ackResolve; ackResolve = null; resolve?.(); };
const waitAck = id => new Promise(resolve => { ackResolve = resolve; if (activeId !== id) ack(); });
const stop = async () => {
  if (stopping) return;
  stopping = true; activeController?.abort(); ack();
  if (child.exitCode === null && (child.signalCode ?? null) === null) {
    try { child.kill('SIGTERM'); } catch {}
    if (!(await waitExit(5000))) { try { child.kill('SIGKILL'); } catch {} await waitExit(2000); }
  }
  process.exit(child.exitCode === null ? 1 : 0);
};
child.once('error', () => { void emit({ type: 'fatal', error: 'Mesh process could not start.' }); void stop(); });
child.once('exit', (code, signal) => {
  if (!stopping) void emit({ type: 'fatal', error: 'Mesh process exited.' });
  if (code !== 0 && code !== null) process.exitCode = code;
  else if (signal && !stopping) process.exitCode = 1;
});
const health = async () => {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (child.exitCode !== null || (child.signalCode ?? null) !== null) throw new Error('Mesh process exited before health check.');
    try {
      const response = await fetch('http://127.0.0.1:9337/v1/models', { redirect: 'error', signal: AbortSignal.timeout(1000) });
      const reader = response.body?.getReader(); let bytes = 0, text = '';
      if (reader) for (;;) {
        const {done,value}=await reader.read(); if(done)break;
        bytes += value.byteLength; if(bytes > 1024*1024) throw new Error('health response too large');
        text += Buffer.from(value).toString('utf8');
      }
      const body=JSON.parse(text);
      if (response.ok && body && Array.isArray(body.data)) { ready = true; await emit({ type: 'ready' }); return; }
    } catch {}
    await delay(350);
  }
  throw new Error('Mesh health check timed out.');
};
const runRequest = async request => {
  if (!ready || activeId !== null || !Number.isSafeInteger(request.id) || request.id < 1 ||
      !((request.method === 'GET' && request.path === '/v1/models') ||
        (request.method === 'POST' && request.path === '/v1/chat/completions')) ||
      typeof request.body !== 'string' || request.body.length > Math.ceil(maxRequestBytes*4/3)+8 ||
      !request.headers || typeof request.headers !== 'object' || Array.isArray(request.headers)) {
    await emit({ type: 'error', id: request.id, error: 'Invalid or busy Mesh request.' }); return;
  }
  activeId = request.id; activeController = new AbortController();
  try {
    const body = request.body ? Buffer.from(request.body, 'base64') : Buffer.alloc(0);
    if (body.length > maxRequestBytes || (body.length && body.toString('base64') !== request.body) ||
        Object.keys(request.headers).some(key => !['content-type','accept'].includes(key)) ||
        (request.method === 'POST' && !request.headers['content-type']?.startsWith('application/json'))) {
      throw new Error('invalid request');
    }
    if (request.method === 'POST') {
      const parsed = JSON.parse(body.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          typeof parsed.model !== 'string' || parsed.model.length < 1 || parsed.model.length > 200 ||
          !Array.isArray(parsed.messages) || parsed.messages.length > 256) throw new Error('invalid request schema');
    }
    const response = await fetch('http://127.0.0.1:9337' + request.path, {
      method: request.method,
      headers: { 'content-type': request.headers['content-type'] || 'application/json', accept: request.headers.accept || 'application/json' },
      body: body.length ? body : undefined,
      redirect: 'error', signal: AbortSignal.any([activeController.signal, AbortSignal.timeout(600000)])
    });
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim();
    if (!['application/json','text/event-stream'].includes(contentType || '')) throw new Error('unsupported upstream content type');
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > maxResponseBytes) throw new Error('upstream response too large');
    await emit({ type: 'headers', id: request.id, status: response.status, contentType });
    const reader = response.body?.getReader(); let total = 0;
    const sse = contentType === 'text/event-stream';
    const sseDecoder = new TextDecoder();
    let ssePending = '';
    if (reader) for (;;) {
      const {done,value}=await reader.read(); if(done)break;
      total += value.byteLength; if(total > maxResponseBytes) throw new Error('upstream response too large');
      if (sse) {
        ssePending += sseDecoder.decode(value, { stream: true });
        let newline = ssePending.indexOf('\n');
        while (newline >= 0) {
          if (Buffer.byteLength(ssePending.slice(0, newline), 'utf8') > maxSseLine) throw new Error('upstream SSE record too large');
          ssePending = ssePending.slice(newline + 1);
          newline = ssePending.indexOf('\n');
        }
        if (Buffer.byteLength(ssePending, 'utf8') > maxSseLine) throw new Error('upstream SSE record too large');
      }
      for(let offset=0;offset<value.byteLength;offset+=maxResponseChunk){
        const chunk=value.subarray(offset,Math.min(offset+maxResponseChunk,value.byteLength));
        await emit({type:'chunk',id:request.id,data:Buffer.from(chunk).toString('base64')});
        await waitAck(request.id);
        if(activeController.signal.aborted) throw new Error('request cancelled');
      }
    }
    if (sse && Buffer.byteLength(ssePending + sseDecoder.decode(), 'utf8') > maxSseLine) {
      throw new Error('upstream SSE record too large');
    }
    await emit({ type: 'end', id: request.id });
  } catch {
    await emit({ type: 'error', id: request.id, error: 'Mesh upstream request failed.' });
  } finally { activeId = null; activeController = null; ack(); }
};
void health().catch(() => { void emit({ type: 'fatal', error: 'Mesh did not become healthy.' }); void stop(); });
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  if(line.length > 3*1024*1024){ void emit({type:'fatal',error:'Invalid bridge command.'});void stop();return; }
  let message; try { message = JSON.parse(line); } catch { void emit({ type: 'fatal', error: 'Invalid bridge message.' }); void stop(); return; }
  if (message.type === 'stop') { void stop(); return; }
  if (message.type === 'ack' && message.id === activeId) { ack(); return; }
  if (message.type === 'cancel' && message.id === activeId) { activeController?.abort(); ack(); return; }
  if (message.type === 'request') void runRequest(message);
});
input.on('close', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });
process.on('SIGINT', () => { void stop(); });
`;

/** Linux x64 only; require cgroup-v2 resource enforcement and a private network namespace. */
export async function startMeshBridge(binary: string, args: string[], cwd: string, listenPort = MESH_PROXY_PORT,
  scopeUnit = `chat-marks-mesh-${randomUUID()}.scope`): Promise<MeshBridgeHandle> {
  const controllers = await readFile('/sys/fs/cgroup/cgroup.controllers', 'utf8').catch(() => '');
  if (!['cpu', 'memory', 'pids'].every(controller => controllers.split(/\s+/).includes(controller))) {
    throw new Error('Mesh requires delegated cgroup v2 CPU, memory and process limits; startup is disabled on this host.');
  }
  const unshare = await findExecutable(['/usr/bin/unshare', '/usr/sbin/unshare', '/bin/unshare', '/sbin/unshare']);
  const ip = await findExecutable(['/usr/sbin/ip', '/sbin/ip', '/usr/bin/ip']);
  const prlimit = await findExecutable(['/usr/bin/prlimit', '/usr/sbin/prlimit', '/bin/prlimit']);
  const systemdRun = await findExecutable(['/usr/bin/systemd-run', '/bin/systemd-run']);
  const systemctl = await findExecutable(['/usr/bin/systemctl', '/bin/systemctl']);
  const token = randomBytes(32).toString('base64url');
  const command = [
    '--user', '--scope', `--unit=${scopeUnit}`, '--quiet', '--pipe', '--wait',
    `--property=MemoryMax=${MESH_RESOURCE_LIMITS.memoryBytes}`, '--property=MemorySwapMax=0',
    `--property=CPUQuota=${MESH_RESOURCE_LIMITS.cpuQuotaPercent}%`,
    `--property=TasksMax=${MESH_RESOURCE_LIMITS.processAndThreadLimit}`, '--property=DevicePolicy=closed',
    '--property=DeviceAllow=/dev/null rw', '--property=DeviceAllow=/dev/zero rw',
    '--property=DeviceAllow=/dev/random r', '--property=DeviceAllow=/dev/urandom r', '--',
    unshare, '--user', '--map-current-user', '--net', '--',
    process.execPath, '-e', RUNNER_SOURCE,
    binary, path.join(cwd, 'model.gguf'), cwd, JSON.stringify(args), ip, prlimit
  ];
  const child = spawn(systemdRun, command, {
    cwd, env: {
      PATH: '/usr/bin:/bin', LANG: 'C', HOME: process.env.HOME || cwd,
      ...(process.env.XDG_RUNTIME_DIR?.startsWith('/run/user/') ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
      ...(process.env.DBUS_SESSION_BUS_ADDRESS?.startsWith('unix:path=/run/user/') ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {})
    },
    detached: true, stdio: ['pipe', 'pipe', 'ignore']
  });
  let ready = false;
  let rejectReady: ((error: Error) => void) | null = null;
  let resolveReady: (() => void) | null = null;
  const readyPromise = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const listeners = new Set<(event: RunnerEvent) => void>();
  const emitEvent = (event: RunnerEvent) => { for (const listener of listeners) listener(event); };
  const lines = createInterface({ input: child.stdout! });
  lines.on('line', line => {
    if (line.length > MAX_RUNNER_LINE_CHARS) {
      const error = new Error('Private Mesh runner emitted an oversized event.');
      rejectReady?.(error); rejectReady = null; emitEvent({ type: 'fatal', error: error.message }); return;
    }
    try {
      const event = JSON.parse(line) as RunnerEvent;
      if (!event || typeof event !== 'object' || !['ready','fatal','headers','chunk','end','error'].includes(event.type)) throw new Error('invalid event');
      if (event.type === 'ready') { ready = true; resolveReady?.(); resolveReady = null; rejectReady = null; }
      emitEvent(event);
    } catch {
      rejectReady?.(new Error('Private Mesh runner emitted invalid JSON.'));
      rejectReady = null;
      emitEvent({ type: 'fatal', error: 'Invalid private Mesh bridge response.' });
    }
  });
  child.once('error', () => rejectReady?.(new Error('Could not start private Mesh resource scope.')));
  child.once('close', () => {
    ready = false;
    if (!ready) rejectReady?.(new Error('Private Mesh resource scope exited before health check.'));
    emitEvent({ type: 'fatal', error: 'Private Mesh resource scope exited.' });
  });
  const transport: RunnerTransport = {
    child,
    send: command => {
      if (!child.stdin?.writable) return false;
      const frame = JSON.stringify(command) + '\n';
      // One bounded request frame is at most ~2.7 MiB after base64 encoding.
      // Refuse further queued frames instead of allowing Writable to grow unbounded.
      if (child.stdin.writableLength + Buffer.byteLength(frame) > 4 * 1024 * 1024) return false;
      child.stdin.write(frame);
      return true;
    },
    onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    alive: () => child.exitCode === null && (child.signalCode ?? null) === null,
    stopScope: async () => {
      if (child.exitCode !== null || (child.signalCode ?? null) !== null) return;
      child.stdin?.end(JSON.stringify({ type: 'stop' }) + '\n');
      if (await waitForClose(child, 7_000)) return;
      const stopped = await new Promise<boolean>(resolve => {
        const killer = spawn(systemctl, ['--user', 'stop', scopeUnit], { stdio: 'ignore' });
        killer.once('error', () => resolve(false));
        killer.once('close', code => resolve(code === 0));
      });
      if (!stopped || !(await waitForClose(child, 5_000))) {
        try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* process group may already be gone */ }
        if (!(await waitForClose(child, 2_000))) throw new Error('Mesh resource scope did not stop; its snapshot must be retained.');
      }
    }
  };
  try {
    const timer = setTimeout(() => rejectReady?.(new Error('Mesh bridge startup timed out.')), START_TIMEOUT_MS);
    try { await readyPromise; } finally { clearTimeout(timer); }
    const bridge = await createMeshProxy(transport, token, listenPort, scopeUnit);
    const originalStop = bridge.stop;
    return { ...bridge, stop: async () => {
      await originalStop();
      await verifyMeshScopeInactive(systemctl, scopeUnit);
    } };
  } catch (error) {
    try {
      child.stdin?.end(JSON.stringify({ type: 'stop' }) + '\n');
      await waitForClose(child, 2_000);
      if (child.exitCode === null && (child.signalCode ?? null) === null) {
        const killer = spawn(systemctl, ['--user', 'stop', scopeUnit], { stdio: 'ignore' });
        await once(killer, 'close').catch(() => undefined);
        if (!(await waitForClose(child, 3_000))) throw new Error('Mesh resource scope survived failed startup.');
      }
    } catch (cleanupError) {
      throw new Error('Mesh startup failed and scope cleanup could not be verified; snapshot must be retained.', { cause: cleanupError });
    }
    throw error;
  }
}
