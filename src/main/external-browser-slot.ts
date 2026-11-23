import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ChatSlot, SlotConnection } from '../shared/slots.js';
import { getSecret, setSecrets, setSecret } from './secrets.js';

const PROFILE = 'external-browser';
const bindingKey = (slot: ChatSlot): `slots/${number}/profiles/${string}/${string}` =>
  `slots/${slot}/profiles/${PROFILE}/browser-binding`;
const tokenKey = (slot: ChatSlot): `slots/${number}/profiles/${string}/${string}` =>
  `slots/${slot}/profiles/${PROFILE}/credential`;
const validBrowserId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9]{16,64}$/.test(value);
const approvedIds = new Map<ChatSlot, string>();
const activeBindings = new Map<ChatSlot, { browserId: string; bindingId: string; bindingEpoch: number; generation: number }>();
let mutationQueue: Promise<void> = Promise.resolve();
const authorizationGenerations = new Map<ChatSlot, number>();
const authorizationBlocked = new Set<ChatSlot>();
const seen = new Map<string, number>();

/** A narrow fence for requests authenticated with a slot profile before it was revoked. */
export function externalBrowserAuthorizationGeneration(slot: ChatSlot): number {
  return authorizationGenerations.get(slot) ?? 0;
}

export function externalBrowserAuthorizationIsCurrent(slot: ChatSlot, generation: number): boolean {
  return externalBrowserAuthorizationGeneration(slot) === generation;
}

function invalidateExternalBrowserAuthorization(slot: ChatSlot): void {
  authorizationGenerations.set(slot, externalBrowserAuthorizationGeneration(slot) + 1);
  authorizationBlocked.add(slot);
  activeBindings.delete(slot);
  for (const key of seen.keys()) if (key.startsWith(`${slot}:`)) seen.delete(key);
}

function credentialBinding(slot: ChatSlot, browserId: string, credential: string, generation: number): void {
  if (!externalBrowserAuthorizationIsCurrent(slot, generation)) return;
  const bytes = createHash('sha256').update('chat-marks-external-slot-binding-v1\0').update(credential).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  activeBindings.set(slot, {
    browserId,
    bindingId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    bindingEpoch: generation + 1,
    generation
  });
}

/** Slot-scoped browser identity for MCP execution. It is derived from the
 * credential accepted by the dedicated listener, never from the model payload. */
export function externalBrowserSlotBinding(slot: ChatSlot, browserId: string | null): Readonly<{
  slot: ChatSlot; browserId: string; bindingId: string; bindingEpoch: number
}> | null {
  if (!browserId) return null;
  const binding = activeBindings.get(slot);
  if (!binding || binding.browserId !== browserId || binding.generation !== externalBrowserAuthorizationGeneration(slot)) return null;
  return Object.freeze({ slot, browserId, bindingId: binding.bindingId, bindingEpoch: binding.bindingEpoch });
}

export function externalBrowserSlotBindingMatches(slot: ChatSlot, browserId: string | null,
  bindingId: string | null, bindingEpoch: number | null): boolean {
  const binding = externalBrowserSlotBinding(slot, browserId);
  return !!binding && binding.bindingId === bindingId && binding.bindingEpoch === bindingEpoch;
}

/** Serialize the uniqueness check and encrypted publication as one slot-binding transaction. */
function serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
  const run = mutationQueue.then(operation, operation);
  mutationQueue = run.then(() => undefined, () => undefined);
  return run;
}

/** The external companion grant is encrypted with the other slot credentials. */
export async function externalBrowserId(slot: ChatSlot): Promise<string | null> {
  const value = await getSecret(bindingKey(slot));
  if (!value) { approvedIds.delete(slot); activeBindings.delete(slot); return null; }
  try {
    const parsed: unknown = JSON.parse(value);
    const id = parsed && typeof parsed === 'object' && validBrowserId((parsed as { browserId?: unknown }).browserId)
      ? (parsed as { browserId: string }).browserId : null;
    if (id) approvedIds.set(slot, id); else { approvedIds.delete(slot); activeBindings.delete(slot); }
    if (id && activeBindings.get(slot)?.browserId !== id) activeBindings.delete(slot);
    return id;
  } catch { approvedIds.delete(slot); activeBindings.delete(slot); return null; }
}

export async function externalBrowserCredential(slot: ChatSlot, browserId: string): Promise<string | null> {
  if (authorizationBlocked.has(slot)) return null;
  const generation = externalBrowserAuthorizationGeneration(slot);
  if (!validBrowserId(browserId) || await externalBrowserId(slot) !== browserId || authorizationBlocked.has(slot)) return null;
  const token = await getSecret(tokenKey(slot));
  if (!token || authorizationBlocked.has(slot) || !externalBrowserAuthorizationIsCurrent(slot, generation)) return null;
  if (await externalBrowserId(slot) !== browserId || authorizationBlocked.has(slot) ||
      !externalBrowserAuthorizationIsCurrent(slot, generation)) return null;
  credentialBinding(slot, browserId, token, generation);
  return token;
}

export async function externalBrowserAuthorized(slot: ChatSlot, browserId: string, candidate: string): Promise<boolean> {
  const token = await externalBrowserCredential(slot, browserId);
  if (!token || typeof candidate !== 'string') return false;
  const left = Buffer.from(token);
  const right = Buffer.from(candidate);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function cachedExternalBrowserId(slot: ChatSlot): string | null { return approvedIds.get(slot) ?? null; }

/** Issue one independent credential after the caller has obtained native consent. */
export async function approveExternalBrowser(slot: ChatSlot, browserId: string): Promise<{ credential: string; generation: number }> {
  if (!validBrowserId(browserId)) throw new Error('Invalid browser identity');
  return serializeMutation(async () => {
    for (const other of [1, 2, 3] as const) {
      if (other !== slot && await externalBrowserId(other) === browserId)
        throw new Error('Browser profile is already assigned to another slot');
    }
    const token = randomBytes(32).toString('base64url');
    // Approval rotates authority too: fence any authentication that started
    // with the previous credential before publishing the replacement.
    invalidateExternalBrowserAuthorization(slot);
    const generation = externalBrowserAuthorizationGeneration(slot);
    await setSecrets({
      [bindingKey(slot)]: JSON.stringify({ browserId, approvedAt: Date.now() }),
      [tokenKey(slot)]: token
    });
    if (!externalBrowserAuthorizationIsCurrent(slot, generation))
      throw new Error('Browser approval was superseded');
    authorizationBlocked.delete(slot);
    approvedIds.set(slot, browserId);
    credentialBinding(slot, browserId, token, generation);
    return { credential: token, generation };
  });
}

export async function revokeExternalBrowser(slot: ChatSlot): Promise<void> {
  // Invalidate already-authenticated requests synchronously, before waiting for
  // encrypted storage or the serialized credential mutation to finish.
  invalidateExternalBrowserAuthorization(slot);
  await serializeMutation(async () => {
    await setSecret(bindingKey(slot), '');
    await setSecret(tokenKey(slot), '');
    approvedIds.delete(slot);
  });
}

export function noteExternalBrowserSeen(slot: ChatSlot, browserId: string): void {
  if (validBrowserId(browserId)) seen.set(`${slot}:${browserId}`, Date.now());
}
export function authenticatedExternalBrowserSeenAt(slot: ChatSlot, browserId: string): number | null {
  return seen.get(`${slot}:${browserId}`) ?? null;
}
/** Recent authenticated presence plus the exact encrypted profile binding. */
export function externalBrowserSlotConnected(slot: ChatSlot, browserId: string): boolean {
  const seenAt = authenticatedExternalBrowserSeenAt(slot, browserId);
  const binding = activeBindings.get(slot);
  return !!binding && binding.browserId === browserId && binding.generation === externalBrowserAuthorizationGeneration(slot) &&
    seenAt !== null && Date.now() - seenAt >= 0 && Date.now() - seenAt < 30_000;
}
export async function externalBrowserConnection(slot: ChatSlot): Promise<SlotConnection> {
  const browserId = await externalBrowserId(slot);
  const seenAt = browserId ? seen.get(`${slot}:${browserId}`) ?? null : null;
  const connected = seenAt !== null && Date.now() - seenAt >= 0 && Date.now() - seenAt < 30_000;
  return { slot, state: connected ? 'connected' : 'disconnected', browserId: connected ? browserId : null, seenAt: connected ? seenAt : null };
}
