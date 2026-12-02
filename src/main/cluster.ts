import { randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { ClusterCapacityView, ClusterHostStatus, ClusterIdentityView } from '../shared/cluster.js';
import { markspanelBrainSession } from './markspanel-auth.js';

const FILE_VERSION = 2;
const MAX_FILE_BYTES = 16_384;
const MAX_NICKNAME = 80;
const ID_PATTERN = /^[a-f0-9]{32}$/;
const CAPACITY_URL = 'https://marks.ia.br/v1/cluster/capacity';
const MAX_CAPACITY_BYTES = 16_384;
const HOST_STATUSES = new Set<ClusterHostStatus>(['pending_enrollment', 'active', 'offline', 'revoked']);

type StoredIdentity = ClusterIdentityView;

let file = '';
let queue: Promise<unknown> = Promise.resolve();

const mutation = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = queue.then(fn);
  queue = next.catch(() => undefined);
  return next;
};

export function initCluster(dataDir: string): void {
  file = path.join(dataDir, 'cluster-identity.json');
  queue = Promise.resolve();
}

function validNickname(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_NICKNAME && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validStored(value: unknown): value is StoredIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = value as Partial<StoredIdentity>;
  return state.version === FILE_VERSION && typeof state.installationId === 'string' &&
    ID_PATTERN.test(state.installationId) && validNickname(state.nickname) &&
    typeof state.enabled === 'boolean' && typeof state.shareDefaultAccount === 'boolean';
}

async function readRaw(): Promise<unknown | null> {
  if (!file) throw new Error('Cluster identity is not initialized');
  let handle: import('node:fs/promises').FileHandle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('Invalid cluster identity file');
    return JSON.parse(await handle.readFile('utf8')) as unknown;
  } finally {
    await handle.close();
  }
}

async function write(state: StoredIdentity): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}

async function load(): Promise<StoredIdentity> {
  const raw = await readRaw();
  if (raw === null) {
    const fresh: StoredIdentity = {
      version: FILE_VERSION,
      installationId: randomBytes(16).toString('hex'),
      nickname: '', enabled: false, shareDefaultAccount: false
    };
    await write(fresh);
    return fresh;
  }

  // Migrate earlier local identity records without opting into Cluster or account sharing.
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const legacy = raw as { version?: unknown; installationId?: unknown; nickname?: unknown; enabled?: unknown; shareDefaultAccount?: unknown };
    if (legacy.version === 1 && typeof legacy.installationId === 'string' && ID_PATTERN.test(legacy.installationId)) {
      const migrated: StoredIdentity = { version: FILE_VERSION, installationId: legacy.installationId, nickname: validNickname(legacy.nickname) ? legacy.nickname : '', enabled: false, shareDefaultAccount: false };
      await write(migrated);
      return migrated;
    }
    if (legacy.version === undefined && typeof legacy.installationId === 'string' && ID_PATTERN.test(legacy.installationId)) {
      const migrated: StoredIdentity = { version: FILE_VERSION, installationId: legacy.installationId, nickname: validNickname(legacy.nickname) ? legacy.nickname : '', enabled: false, shareDefaultAccount: false };
      await write(migrated);
      return migrated;
    }
    if (typeof legacy.version === 'number' && legacy.version > FILE_VERSION) throw new Error('Future cluster identity version');
  }
  if (!validStored(raw)) throw new Error('Invalid cluster identity');
  return raw;
}

export function clusterIdentityView(): Promise<ClusterIdentityView> {
  return mutation(async () => ({ ...(await load()) }));
}

export function updateClusterIdentity(patch: { nickname?: string; enabled?: boolean; shareDefaultAccount?: boolean }): Promise<ClusterIdentityView> {
  return mutation(async () => {
    const state = await load();
    if (patch.nickname !== undefined) {
      if (!validNickname(patch.nickname) || patch.nickname.length > MAX_NICKNAME) throw new Error('Invalid cluster nickname');
      state.nickname = patch.nickname;
    }
    if (patch.enabled !== undefined) state.enabled = patch.enabled;
    if (patch.shareDefaultAccount !== undefined) state.shareDefaultAccount = patch.shareDefaultAccount;
    if (!state.enabled) state.shareDefaultAccount = false;
    await write(state);
    return { ...state };
  });
}

function boundedCapacity(value: unknown): ClusterCapacityView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid cluster capacity');
  const row = value as Record<string, unknown>;
  const host = row.host && typeof row.host === 'object' && !Array.isArray(row.host) ? row.host as Record<string, unknown> : null;
  const quota = row.quota && typeof row.quota === 'object' && !Array.isArray(row.quota) ? row.quota as Record<string, unknown> : null;
  if (!host || !quota || !HOST_STATUSES.has(host.status as ClusterHostStatus) ||
      (host.alias !== null && (typeof host.alias !== 'string' || host.alias.length > 100)) ||
      (host.last_seen_at !== null && (typeof host.last_seen_at !== 'string' || !Number.isFinite(Date.parse(host.last_seen_at)))) ||
      typeof quota.used !== 'number' || !Number.isSafeInteger(quota.used) || quota.used < 0 ||
      typeof quota.limit !== 'number' || !Number.isSafeInteger(quota.limit) || quota.limit < 0 ||
      typeof quota.unit !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/i.test(quota.unit) ||
      (quota.resets_at !== null && (typeof quota.resets_at !== 'string' || !Number.isFinite(Date.parse(quota.resets_at)))) || quota.used > quota.limit)
    throw new Error('Invalid cluster capacity');
  return {
    host: { status: host.status as ClusterHostStatus, alias: host.alias as string | null, lastSeenAt: host.last_seen_at as string | null },
    quota: { used: quota.used, limit: quota.limit, unit: quota.unit, resetsAt: quota.resets_at as string | null }
  };
}

/** Read-only capacity request. Tests pass a local mock; production is called only after explicit UI consent. */
export async function requestClusterCapacity(token: string, fetcher: typeof fetch = fetch): Promise<ClusterCapacityView> {
  if (typeof token !== 'string' || !token || token.length > 16_384) throw new Error('Cluster account unavailable');
  const response = await fetcher(CAPACITY_URL, { method: 'GET', redirect: 'error', cache: 'no-store',
    headers: { accept: 'application/json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8_000) });
  if (!response.ok || !response.body) throw new Error('Cluster capacity unavailable');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_CAPACITY_BYTES) throw new Error('Cluster capacity unavailable');
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks.map(chunk => Buffer.from(chunk))))); }
  catch { throw new Error('Cluster capacity unavailable'); }
  return boundedCapacity(data);
}

export async function clusterCapacity(): Promise<ClusterCapacityView> {
  const settings = await clusterIdentityView();
  if (!settings.enabled || !settings.shareDefaultAccount) throw new Error('Cluster sharing is disabled');
  const session = await markspanelBrainSession();
  if (!session) throw new Error('Default Marks account is unavailable');
  return requestClusterCapacity(session.access);
}

export function clusterIdentityForTests(): { maxNickname: number; file: () => string } {
  return { maxNickname: MAX_NICKNAME, file: () => file };
}
