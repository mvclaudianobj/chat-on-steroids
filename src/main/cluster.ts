import { randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { ClusterIdentityView } from '../shared/cluster.js';

const FILE_VERSION = 1;
const MAX_FILE_BYTES = 16_384;
const MAX_NICKNAME = 80;
const ID_PATTERN = /^[a-f0-9]{32}$/;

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
    ID_PATTERN.test(state.installationId) && validNickname(state.nickname);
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
      nickname: ''
    };
    await write(fresh);
    return fresh;
  }

  // v0 migration: an earlier identity file had only the durable installation id.
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const legacy = raw as { version?: unknown; installationId?: unknown; nickname?: unknown };
    if (legacy.version === undefined && typeof legacy.installationId === 'string' && ID_PATTERN.test(legacy.installationId)) {
      const migrated: StoredIdentity = { version: FILE_VERSION, installationId: legacy.installationId, nickname: validNickname(legacy.nickname) ? legacy.nickname : '' };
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

export function updateClusterIdentity(patch: { nickname?: string }): Promise<ClusterIdentityView> {
  return mutation(async () => {
    const state = await load();
    if (patch.nickname !== undefined) {
      if (!validNickname(patch.nickname) || patch.nickname.length > MAX_NICKNAME) throw new Error('Invalid cluster nickname');
      state.nickname = patch.nickname;
    }
    // C1 records the switch but does not activate pairing/network functionality.
    await write(state);
    return { ...state };
  });
}

export function clusterIdentityForTests(): { maxNickname: number; file: () => string } {
  return { maxNickname: MAX_NICKNAME, file: () => file };
}
