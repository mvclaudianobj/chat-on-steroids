import { randomUUID } from 'node:crypto';
import { logWarn } from '../logger.js';
import { readDurable, writeDurableNow } from '../durable.js';
import { getSecret, hasSecret, secureStorageStatus, setSecret, storedSecretsUnreadable } from '../secrets.js';
import { markspanelBrainSession } from '../markspanel-auth.js';

export const MARKSAI_INSTALL_ID_STATE = 'marksai-install-id';
export const MARKSAI_CREDENTIAL_META_STATE = 'marksai-credential-meta';
export const MARKSAI_API_BASE = 'https://api.marks.ia.br/v1';
const DEFAULT_PORTAL_BASE = 'https://novo.marks.ia.br';
const TRUSTED_PORTAL_HOSTS = new Set(['novo.marks.ia.br', 'marks.ia.br', 'dev.marks.ia.br']);
const SECRET = 'marks:chatMarksAiApiKey' as const;
const INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface MarksAiCredentialMeta {
  hostId: string;
  plan: 'default' | 'full';
  quotaScope: 'per_installation';
  dailyLimitUsd: number | null;
}

export interface MarksAiStatus {
  connected: boolean;
  hostId: string | null;
  plan: 'default' | 'full' | null;
  quotaScope: 'per_installation' | null;
  dailyLimitUsd: number | null;
}

let installIdPromise: Promise<string> | null = null;
let metaPromise: Promise<MarksAiCredentialMeta | null> | null = null;
let lastRotationAttemptAt = 0;
let rotationInFlight: Promise<string> | null = null;
let credentialEpoch = 0;
let credentialWriteQueue: Promise<void> = Promise.resolve();

function serializeCredentialWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = credentialWriteQueue.then(write);
  credentialWriteQueue = result.then(() => undefined, () => undefined);
  return result;
}

async function installId(): Promise<string> {
  return installIdPromise ??= (async () => {
    const existing = await readDurable<unknown>(MARKSAI_INSTALL_ID_STATE);
    if (typeof existing === 'string' && INSTALL_ID.test(existing)) return existing;
    const created = randomUUID();
    await writeDurableNow(MARKSAI_INSTALL_ID_STATE, created);
    return created;
  })();
}

/** Full may be unlimited; a missing or invalid default limit is never unlimited. */
function validDailyLimit(plan: unknown, limit: unknown): limit is number | null {
  return (plan === 'full' && limit === null) ||
    ((plan === 'default' || plan === 'full') && typeof limit === 'number' && Number.isFinite(limit) && limit >= 0 && limit <= 10_000);
}

async function credentialMeta(): Promise<MarksAiCredentialMeta | null> {
  if (metaPromise) return metaPromise;
  metaPromise = (async () => {
    const value = await readDurable<unknown>(MARKSAI_CREDENTIAL_META_STATE);
    if (!value || typeof value !== 'object') return null;
    const row = value as Partial<MarksAiCredentialMeta>;
    if (typeof row.hostId !== 'string' || !/^chatmarks:[0-9a-f-]{36}$/i.test(row.hostId) ||
        (row.plan !== 'default' && row.plan !== 'full') || row.quotaScope !== 'per_installation' ||
        !validDailyLimit(row.plan, row.dailyLimitUsd)) return null;
    return { hostId: row.hostId, plan: row.plan, quotaScope: 'per_installation', dailyLimitUsd: row.dailyLimitUsd };
  })();
  return metaPromise;
}

function portalUrl(path: 'credential' | 'credential/rotate'): string {
  const configured = process.env.MARKSAI_PORTAL_BASE_URL?.trim() || DEFAULT_PORTAL_BASE;
  let base: URL;
  try { base = new URL(configured); } catch { throw new Error('MarksAI Portal host configuration is invalid.'); }
  if (base.protocol !== 'https:' || !TRUSTED_PORTAL_HOSTS.has(base.hostname) || base.username || base.password || base.port || base.search || base.hash || (base.pathname !== '/' && base.pathname !== '')) {
    throw new Error('MarksAI Portal host configuration is invalid.');
  }
  return `${base.origin}/api/v1/chatmarks/${path}`;
}

async function readJson(response: Response): Promise<unknown> {
  const contentTypeHeader = response.headers.get('content-type')?.slice(0, 160) ?? '(missing)';
  const unavailable = (detail: string): never => {
    logWarn(`MarksAI Portal response unavailable: HTTP ${response.status}; ${detail}; content-type=${contentTypeHeader}`);
    throw new Error(`MarksAI Portal is not available (HTTP ${response.status}).`);
  };
  if (response.status === 204 || response.status === 205) return null;
  const contentType = contentTypeHeader.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (contentType !== 'application/json' && !contentType.endsWith('+json')) {
    await response.body?.cancel().catch(() => undefined);
    return unavailable('response is not JSON');
  }
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > 32_768) {
    await response.body?.cancel().catch(() => undefined);
    return unavailable('JSON response exceeds 32768 bytes');
  }
  let text = '';
  if (!response.body) text = await response.text();
  else {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 32_768) return unavailable('JSON response exceeds 32768 bytes');
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      throw error;
    }
  }
  if (Buffer.byteLength(text, 'utf8') > 32_768) return unavailable('JSON response exceeds 32768 bytes');
  try { return JSON.parse(text); } catch { return unavailable('invalid JSON response'); }
}

function apiError(response: Response, body: unknown): Error {
  const code = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : '';
  if (response.status === 401) return new Error(code === 'AUTH_REQUIRED' ? 'Sign in to MarksPanel again to use MarksAI.' : 'MarksPanel did not authorize MarksAI. Sign in again.');
  if (response.status === 404) return new Error('This MarksAI installation belongs to another account or no longer exists.');
  if (response.status === 422) return new Error('MarksAI rejected this installation identity. Contact support.');
  if (response.status === 429) {
    const seconds = Math.max(0, Number(response.headers.get('retry-after')) || 0);
    return new Error(`MarksAI asked the app to wait ${seconds} seconds before trying again.`);
  }
  if (response.status === 503) return new Error(code === 'IDENTITY_REVALIDATION_FAILED'
    ? 'MarksPanel could not verify your account. MarksAI will retry when it is available.'
    : 'MarksAI is temporarily unavailable. Try again later.');
  return new Error(`MarksAI credential request failed (HTTP ${response.status}).`);
}

function parseCredential(value: unknown, id: string): { key: string; meta: MarksAiCredentialMeta } {
  if (!value || typeof value !== 'object') throw new Error('MarksAI returned an unreadable credential.');
  const row = value as Record<string, unknown>;
  if (typeof row.api_key !== 'string' || !row.api_key || row.api_key.length > 4096 ||
      row.host_id !== `chatmarks:${id}` || (row.plan !== 'default' && row.plan !== 'full') ||
      row.quota_scope !== 'per_installation' || !validDailyLimit(row.plan, row.daily_limit_usd)) throw new Error('MarksAI returned invalid credential metadata.');
  return { key: row.api_key, meta: { hostId: row.host_id, plan: row.plan, quotaScope: 'per_installation', dailyLimitUsd: row.daily_limit_usd } };
}

async function portalRequest(path: string, method: 'POST' | 'DELETE', fetchImpl: typeof fetch): Promise<Response> {
  const session = await markspanelBrainSession();
  if (!session) throw new Error('Sign in to MarksPanel to use MarksAI.');
  const id = await installId();
  const response = await fetchImpl(path, {
    method, redirect: 'error',
    headers: { authorization: `Bearer ${session.access}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ install_id: id }),
    signal: AbortSignal.timeout(15_000)
  });
  return response;
}

async function issue(fetchImpl: typeof fetch, rotate: boolean, admittedEpoch = credentialEpoch): Promise<string> {
  const url = portalUrl(rotate ? 'credential/rotate' : 'credential');
  const response = await portalRequest(url, 'POST', fetchImpl);
  const body = await readJson(response);
  if (!response.ok) throw apiError(response, body);
  const result = parseCredential(body, await installId());
  await serializeCredentialWrite(async () => {
    if (admittedEpoch !== credentialEpoch) throw new Error('MarksAI credential change was cancelled.');
    // Publish metadata only after the encrypted secret has been stored successfully.
    await setSecret(SECRET, result.key);
    await writeDurableNow(MARKSAI_CREDENTIAL_META_STATE, result.meta);
    metaPromise = Promise.resolve(result.meta);
  });
  return result.key;
}

export async function marksAiCredential(fetchImpl: typeof fetch = fetch): Promise<string> {
  const storage = await secureStorageStatus();
  if (!storage.available || storedSecretsUnreadable()) throw new Error('Secure credential storage is unavailable.');
  const key = await getSecret(SECRET);
  return key ?? issue(fetchImpl, false, credentialEpoch);
}

export async function rotateMarksAiCredential(fetchImpl: typeof fetch = fetch, rejectedKey?: string | null): Promise<string> {
  const storage = await secureStorageStatus();
  if (!storage.available || storedSecretsUnreadable()) throw new Error('Secure credential storage is unavailable.');
  const saved = await getSecret(SECRET);
  if (rejectedKey && saved && saved !== rejectedKey) return saved;
  if (rotationInFlight) return rotationInFlight;
  if (Date.now() - lastRotationAttemptAt < 60_000) throw new Error('MarksAI key rotation is limited to once per minute. Try again shortly.');
  lastRotationAttemptAt = Date.now();
  rotationInFlight = issue(fetchImpl, true, credentialEpoch);
  try { return await rotationInFlight; }
  finally { rotationInFlight = null; }
}

export async function connectMarksAi(fetchImpl: typeof fetch = fetch): Promise<MarksAiStatus> {
  await marksAiCredential(fetchImpl);
  return marksAiStatus();
}

export async function marksAiStatus(): Promise<MarksAiStatus> {
  const storage = await secureStorageStatus();
  const connected = storage.available && !storedSecretsUnreadable() && await hasSecret(SECRET);
  const meta = connected ? await credentialMeta() : null;
  return { connected, hostId: meta?.hostId ?? null, plan: meta?.plan ?? null, quotaScope: meta?.quotaScope ?? null, dailyLimitUsd: meta?.dailyLimitUsd ?? null };
}

/** Removes the local key first; remote revoke is best-effort and never retains the secret. */
export async function revokeMarksAi(fetchImpl: typeof fetch = fetch): Promise<{ queued: boolean }> {
  credentialEpoch++;
  await installId();
  await serializeCredentialWrite(async () => {
    await setSecret(SECRET, '');
    await writeDurableNow(MARKSAI_CREDENTIAL_META_STATE, null);
    metaPromise = Promise.resolve(null);
  });
  const response = await portalRequest(portalUrl('credential'), 'DELETE', fetchImpl);
  const body = await readJson(response);
  if (response.status === 202 && body && typeof body === 'object' && (body as { queued?: unknown }).queued === true) return { queued: true };
  if (!response.ok) throw apiError(response, body);
  return { queued: false };
}

export function resetMarksAiCredentialsForTests(): void {
  installIdPromise = null;
  metaPromise = null;
  lastRotationAttemptAt = 0;
  rotationInFlight = null;
  credentialEpoch = 0;
  credentialWriteQueue = Promise.resolve();
}
