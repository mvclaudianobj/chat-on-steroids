/**
 * Explicitly activated local OpenAI-compatible adapter for claude-mem v16.1.3.
 * A single low-priority ChatGPT helper is permitted only while the existing
 * interactive outbox is idle. Never exposes this server outside loopback.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { redactSecretText } from '../redaction.js';
import { redactVaultText } from '../marks-vault-redaction.js';
import { stripClaudeMemPrivateBlocks } from './claude-mem-privacy.js';
import type { ClaudeMemObserverSettings } from '../../shared/brain.js';
import { assertClaudeMemObserverAllowed } from './claude-mem-provider.js';
import { externalObserverDecision, type ExternalObserverRequestOptions } from './claude-mem-external-observer.js';
import { isChatGptBrowserConversationId } from './claude-mem-identity.js';

type ObserverOwner = { sessionId: string; conversationId: string; slotAuthorityEpoch?: string; activeTurnId: string | null };

const BODY_LIMIT = 65_536;
const REQUEST_LIMIT = 40_000;
const RESPONSE_LIMIT = 8_000;
const TIMEOUT_MS = 75_000;
const MAX_PENDING_REQUESTS = 4;
const clean = (value: string) => redactVaultText(redactSecretText(stripClaudeMemPrivateBlocks(value).text));

export interface ChatmarksObserver {
  port: number;
  token: string;
  stop(): Promise<void>;
}
export interface ObserverHooks {
  /** Existing pending user sends always take priority over memory compression. */
  busy(owner?: ObserverOwner): Promise<boolean>;
  decide(prompt: string, signal: AbortSignal, owner?: ObserverOwner): Promise<string>;
  /** Exact active Chat Marks session used as the source of this low-priority decision. */
  owner?(): Promise<ObserverOwner | null>;
  /** Wake queued work when the owning outbox changes; production subscribes to onInputChange. */
  subscribe?(listener: () => void): Promise<() => void> | (() => void);
}
const defaultHooks: ObserverHooks = {
  async owner() {
    const [{ activeSessionId }, { getSession }] = await Promise.all([import('../session/recorder.js'), import('../session/store.js')]);
    const sessionId = activeSessionId();
    if (!sessionId) return null;
    const session = await getSession(sessionId).catch(() => null);
    if (!session || session.id !== sessionId || !isChatGptBrowserConversationId(session.conversationId)) return null;
    return { sessionId, conversationId: session.conversationId,
      ...(session.slotAuthorityEpoch ? { slotAuthorityEpoch: session.slotAuthorityEpoch } : {}), activeTurnId: session.activeTurnId ?? null };
  },
  async busy(owner) {
    if (!owner || owner.activeTurnId) return true;
    const [{ listInputs }, { getSession, listSessions }] = await Promise.all([import('../session/input.js'), import('../session/store.js')]);
    const [inputs, current, sessions] = await Promise.all([
      listInputs(), getSession(owner.sessionId).catch(() => null), listSessions().catch(() => [])
    ]);
    if (!current || current.id !== owner.sessionId || current.conversationId !== owner.conversationId ||
        (current.slotAuthorityEpoch ?? undefined) !== owner.slotAuthorityEpoch || current.activeTurnId || sessions.some(session => session.activeTurnId)) return true;
    return inputs.some(row => ['queued', 'browser', 'decision'].includes(row.state));
  },
  async decide(prompt, signal, owner) {
    const { requestBrowserDecision } = await import('../session/input.js');
    const currentOwner = await defaultHooks.owner?.();
    if (!owner || !currentOwner || owner.sessionId !== currentOwner.sessionId || owner.conversationId !== currentOwner.conversationId ||
        owner.slotAuthorityEpoch !== currentOwner.slotAuthorityEpoch || currentOwner.activeTurnId) throw new Error('observer source chat changed or became busy');
    return requestBrowserDecision(prompt, signal, { lifetime: 'temporary-planner', sourceSessionId: owner.sessionId,
      conversationId: owner.conversationId, model: null, reasoningEffort: 'low' });
  },
  async subscribe(listener) {
    const [{ onInputChange }, { onSessionChange }] = await Promise.all([
      import('../session/input.js'), import('../session/recorder.js')
    ]);
    const unsubscribeInput = onInputChange(listener);
    const unsubscribeSession = onSessionChange(listener);
    return () => { unsubscribeInput(); unsubscribeSession(); };
  }
};

function deny(res: ServerResponse, code: number, message: string): void {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: { message, type: code === 503 ? 'server_busy' : 'invalid_request_error' } }));
}
function authorized(req: IncomingMessage, token: Buffer): boolean {
  const authorization = req.headers.authorization;
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) return false;
  const candidate = Buffer.from(authorization.slice(7), 'utf8');
  return candidate.length === token.length && timingSafeEqual(candidate, token);
}
async function receive(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > BODY_LIMIT) throw new Error('too_large');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
}
function promptFrom(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const doc = body as Record<string, unknown>;
  if ((doc.stream !== undefined && typeof doc.stream !== 'boolean') || doc.tools !== undefined || doc.tool_choice !== undefined) return null;
  if (doc.model !== 'chatmarks' || !Array.isArray(doc.messages) || doc.messages.length < 1 || doc.messages.length > 32) return null;
  const messages = doc.messages as unknown[];
  const lines: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
    const row = message as Record<string, unknown>;
    if (!['system', 'developer', 'user', 'assistant'].includes(String(row.role)) || typeof row.content !== 'string') return null;
    lines.push(`${String(row.role)}: ${clean(row.content).slice(0, 12_000)}`);
  }
  const prompt = lines.join('\n\n');
  return prompt.length > 0 && prompt.length <= REQUEST_LIMIT ? prompt : null;
}

/** Test hooks never access the real outbox; production leaves hooks omitted. */
export async function startChatmarksObserver(hooks: ObserverHooks = defaultHooks): Promise<ChatmarksObserver> {
  const token = randomBytes(32).toString('hex');
  const expectedToken = Buffer.from(token);
  type QueuedRequest = {
    req: IncomingMessage; res: ServerResponse; body: Record<string, unknown>;
    prompt: string; controller: AbortController; timeout: NodeJS.Timeout;
    disconnected: () => void; settled: boolean;
  };
  const queue: QueuedRequest[] = [];
  const pending = new Set<QueuedRequest>();
  let draining = false;
  let drainRequested = false;
  let stopped = false;
  let unsubscribe: () => void = () => {};
  const cleanup = (item: QueuedRequest) => {
    if (item.settled) return;
    item.settled = true;
    clearTimeout(item.timeout);
    item.req.off('aborted', item.disconnected);
    item.res.off('close', item.disconnected);
    pending.delete(item);
  };
  const fail = (item: QueuedRequest, status: number, message: string) => {
    if (item.settled) return;
    cleanup(item);
    if (!item.res.destroyed && !item.res.writableEnded) deny(item.res, status, message);
  };
  const send = (item: QueuedRequest, rawOutput: string) => {
    if (item.settled) return;
    const text = clean(rawOutput).slice(0, RESPONSE_LIMIT);
    if (!text) { fail(item, 502, 'Empty observation'); return; }
    cleanup(item);
    if (item.res.destroyed || item.res.writableEnded) return;
    const id = `chatmarks-${randomBytes(8).toString('hex')}`;
    const created = Math.floor(Date.now() / 1000);
    if (item.body.stream === true) {
      item.res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'close' });
      item.res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'chatmarks', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
      item.res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'chatmarks', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
      item.res.end('data: [DONE]\n\n');
    } else {
      item.res.writeHead(200, { 'content-type': 'application/json' });
      item.res.end(JSON.stringify({ id, object: 'chat.completion', created, model: 'chatmarks',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }));
    }
  };
  let drain: () => Promise<void>;
  drain = async () => {
    if (draining || stopped) { drainRequested = true; return; }
    draining = true;
    try {
      while (!stopped && queue.length) {
        drainRequested = false;
        const item = queue[0]!;
        if (item.settled || item.controller.signal.aborted) {
          queue.shift();
          continue;
        }
        let owner: ObserverOwner | undefined;
        try {
          const currentOwner = await hooks.owner?.();
          if (hooks.owner && !currentOwner) { queue.shift(); fail(item, 503, 'No attributed Chat Marks source chat'); continue; }
          owner = currentOwner ?? undefined;
        } catch { queue.shift(); fail(item, 503, 'Observer identity check failed'); continue; }
        let isBusy: boolean;
        try { isBusy = await hooks.busy(owner); }
        catch { queue.shift(); fail(item, 503, 'Observer availability check failed'); continue; }
        // The outbox can become busy while busy() is awaiting its read. Always
        // re-read after a wake before allowing this lower-priority request to run.
        if (drainRequested) continue;
        // An outbox transition racing the check must be observed before we park the queue.
        if (isBusy) {
          return;
        }
        if (hooks.owner) {
          let latest: ObserverOwner | null;
          try { latest = await hooks.owner(); }
          catch { queue.shift(); fail(item, 503, 'Observer identity check failed'); continue; }
          if (!latest) { queue.shift(); fail(item, 503, 'No attributed Chat Marks source chat'); continue; }
          if (latest.sessionId !== owner?.sessionId || latest.conversationId !== owner?.conversationId || latest.slotAuthorityEpoch !== owner?.slotAuthorityEpoch) {
            drainRequested = true;
            continue;
          }
          owner = latest;
        }
        queue.shift();
        try {
          const output = await hooks.decide(item.prompt, item.controller.signal, owner);
          if (!item.controller.signal.aborted && !item.res.destroyed) send(item, output);
        } catch {
          if (!item.controller.signal.aborted) fail(item, 502, 'Observer unavailable');
        }
      }
    } finally {
      draining = false;
      if (!stopped && drainRequested && queue.length) void drain();
    }
  };
  const wake = () => { drainRequested = true; void drain(); };
  const server = createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    if (req.socket.remoteAddress !== '127.0.0.1' && req.socket.remoteAddress !== '::ffff:127.0.0.1') {
      deny(res, 403, 'Loopback required'); return;
    }
    if (!authorized(req, expectedToken)) { deny(res, 401, 'Unauthorized'); return; }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'chatmarks', object: 'model', owned_by: 'chatmarks' }] })); return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { deny(res, 404, 'Not found'); return; }
    let body: unknown;
    let prompt: string | null = null;
    try {
      body = await receive(req);
      prompt = promptFrom(body);
      if (!prompt) { deny(res, 400, 'Unsupported request'); return; }
    } catch { if (!res.destroyed) deny(res, 400, 'Invalid request body'); return; }
    if (pending.size >= MAX_PENDING_REQUESTS) { deny(res, 503, 'Observer queue is full'); return; }
    const controller = new AbortController();
    let item!: QueuedRequest;
    const disconnected = () => {
      if (item.settled || res.writableEnded) return;
      controller.abort();
      const index = queue.indexOf(item);
      if (index >= 0) queue.splice(index, 1);
      cleanup(item);
      wake();
    };
    const timeout = setTimeout(() => {
      controller.abort();
      const index = queue.indexOf(item);
      if (index >= 0) queue.splice(index, 1);
      fail(item, 504, 'Observer timed out');
      wake();
    }, TIMEOUT_MS);
    item = { req, res, body: body as Record<string, unknown>, prompt: prompt!, controller, timeout, disconnected, settled: false };
    pending.add(item);
    req.once('aborted', disconnected);
    res.once('close', disconnected);
    queue.push(item);
    wake();
  });
  unsubscribe = await hooks.subscribe?.(wake) ?? unsubscribe;
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => { server.off('error', fail); done(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('Observer port unavailable'); }
  return { port: address.port, token, async stop() {
    stopped = true;
    unsubscribe();
    for (const item of pending) {
      item.controller.abort();
      cleanup(item);
      if (!item.res.destroyed && !item.res.writableEnded) deny(item.res, 503, 'Observer stopped');
    }
    queue.length = 0;
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  } };
}

/** Starts the same bounded local protocol with one explicitly configured observer destination. */
export async function startClaudeMemObserver(settings: ClaudeMemObserverSettings, apiKey: string | null,
  hooks: ObserverHooks = defaultHooks, externalOptions: ExternalObserverRequestOptions = {}): Promise<ChatmarksObserver> {
  assertClaudeMemObserverAllowed(settings);
  if (settings.provider === 'chatmarks') {
    if (apiKey !== null) throw new Error('Chat Marks observer cannot receive an external key');
    return startChatmarksObserver(hooks);
  }
  if (!apiKey) throw new Error('Selected observer key is unavailable; no provider request was made');
  const decide = externalObserverDecision(settings, apiKey, externalOptions);
  return startChatmarksObserver({ ...hooks, decide });
}
