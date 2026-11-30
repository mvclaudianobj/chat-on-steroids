/** Bounded, consent-gated calls from the local observer adapter to an explicit provider. */
import type { ClaudeMemObserverProvider, ClaudeMemObserverSettings } from '../../shared/brain.js';
import { redactSecretText } from '../redaction.js';
import { redactVaultText } from '../marks-vault-redaction.js';
import { stripClaudeMemPrivateBlocks } from './claude-mem-privacy.js';
import { assertClaudeMemObserverAllowed, isExternalClaudeMemObserver } from './claude-mem-provider.js';

const TIMEOUT_MS = 45_000;
const REQUEST_LIMIT = 40_000;
const RESPONSE_LIMIT = 128_000;
const SENSITIVE = /(?:bearer\s+\S+|(?:api[_-]?key|password|secret|token|private[_ -]?key)\s*[:=]\s*\S+)/i;
const clean = (raw: string): string => {
  const privateSafe = stripClaudeMemPrivateBlocks(raw);
  if (privateSafe.malformed || SENSITIVE.test(privateSafe.text)) return '';
  return redactVaultText(redactSecretText(privateSafe.text)).slice(0, REQUEST_LIMIT);
};
const origin: Record<Exclude<ClaudeMemObserverProvider, 'chatmarks'>, string> = {
  gemini: 'https://generativelanguage.googleapis.com', openrouter: 'https://openrouter.ai', anthropic: 'https://api.anthropic.com'
};

export interface ExternalObserverRequestOptions {
  /** Test-only local fixture override. Production does not supply this field. */
  testEndpoint?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  responseLimit?: number;
}

async function readBounded(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); throw new Error('Observer provider response is too large'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
}

function endpointFor(provider: Exclude<ClaudeMemObserverProvider, 'chatmarks'>, testEndpoint?: string): URL {
  const url = new URL(testEndpoint ?? origin[provider]);
  const localFixture = testEndpoint !== undefined && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !(localFixture && url.protocol === 'http:')))
    throw new Error('Observer provider transport is not secure');
  const expected = origin[provider];
  if (!localFixture && url.origin !== expected) throw new Error('Observer provider origin is not allowed');
  return url;
}

/** Provider response content is capped, redirects are rejected, and errors never include key/body. */
export async function requestExternalObserver(provider: Exclude<ClaudeMemObserverProvider, 'chatmarks'>,
  apiKey: string, model: string, rawPrompt: string, signal?: AbortSignal,
  options: ExternalObserverRequestOptions = {}): Promise<string> {
  if (!apiKey || apiKey.length > 16384 || /\s/.test(apiKey)) throw new Error('Observer provider key is unavailable');
  const prompt = clean(rawPrompt);
  if (!prompt) throw new Error('No safe observer text remains after privacy filtering');
  const url = endpointFor(provider, options.testEndpoint);
  let headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
  let body: Record<string, unknown>;
  if (provider === 'gemini') {
    url.pathname = `/v1beta/models/${encodeURIComponent(model || 'gemini-flash-latest')}:generateContent`;
    headers['x-goog-api-key'] = apiKey;
    body = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 2048 } };
  } else if (provider === 'openrouter') {
    url.pathname = '/api/v1/chat/completions';
    headers.authorization = `Bearer ${apiKey}`;
    headers['http-referer'] = 'https://chatmarks.local';
    headers['x-title'] = 'Chat Marks Brain';
    body = { model: model || 'openai/gpt-4o-mini', messages: [{ role: 'user', content: prompt }], max_tokens: 2048, stream: false };
  } else {
    url.pathname = '/v1/messages';
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = { model: model || 'claude-3-5-haiku-latest', max_tokens: 2048, messages: [{ role: 'user', content: prompt }] };
  }
  const timeout = Math.max(1000, Math.min(60_000, options.timeoutMs ?? TIMEOUT_MS));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeout);
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await (options.fetchImpl ?? fetch)(url, { method: 'POST', headers, body: JSON.stringify(body),
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal });
    const raw = await readBounded(response, options.responseLimit ?? RESPONSE_LIMIT);
    if (!response.ok) throw new Error('Observer provider request failed');
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error('Observer provider returned invalid data'); }
    let answer = '';
    if (provider === 'gemini') {
      const content = (parsed as any)?.candidates?.[0]?.content?.parts;
      if (Array.isArray(content)) answer = content.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('');
    } else if (provider === 'openrouter') answer = (parsed as any)?.choices?.[0]?.message?.content ?? '';
    else answer = (parsed as any)?.content?.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('') ?? '';
    if (typeof answer !== 'string' || !answer.trim() || answer.length > RESPONSE_LIMIT) throw new Error('Observer provider returned no usable text');
    const safe = clean(answer).slice(0, 8000);
    if (!safe) throw new Error('Observer provider returned no safe text');
    return safe;
  } catch (error) {
    const name = (error as Error)?.name;
    if (controller.signal.aborted || name === 'TimeoutError' || name === 'AbortError') throw new Error('Observer provider timed out');
    if (error instanceof Error && ['Observer provider request failed', 'Observer provider returned invalid data', 'Observer provider returned no usable text', 'Observer provider returned no safe text', 'Observer provider transport is not secure', 'Observer provider origin is not allowed', 'Observer provider response is too large', 'No safe observer text remains after privacy filtering'].includes(error.message)) throw error;
    throw new Error('Observer provider request failed');
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

export function externalObserverDecision(settings: ClaudeMemObserverSettings, key: string,
  options: ExternalObserverRequestOptions = {}): (prompt: string, signal: AbortSignal) => Promise<string> {
  assertClaudeMemObserverAllowed(settings);
  const provider = settings.provider;
  if (!isExternalClaudeMemObserver(provider) || !key) throw new Error('Explicit observer provider and key are required');
  return (prompt, signal) => requestExternalObserver(provider, key, settings.model, prompt, signal, options);
}
