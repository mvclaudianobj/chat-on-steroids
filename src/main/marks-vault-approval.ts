/** Ephemeral, exact-chat authorization. Never stored in history or log. */
import { randomUUID } from 'node:crypto';
import { logInfo } from './logger.js';
import { isSlotSecretRef, slotVaultGrantKey, validSlotVaultIdentity, type SlotVaultGrantIdentity } from './slot-vault-identity.js';
interface Request { id: string; chat: string; name: string; operation: string; resolve: (ok: boolean) => void; timeout: NodeJS.Timeout;
  scoped?: { identity: SlotVaultGrantIdentity; generation: number; assertCurrent: () => boolean } }
const waiting = new Map<string, Request>();
const sessionGrants = new Set<string>();
const scopedGrants = new Map<string, { identity: SlotVaultGrantIdentity; generation: number; assertCurrent: () => boolean }>();
/** In-memory, monotonic revocation fence. An old binding cannot survive A→B→A. */
const slotGenerations = new Map<number, number>();
const slotRevocationListeners = new Set<(slot: number) => void>();
/** Synchronous lifecycle fence for in-flight slot-owned work. Subscribers
 * must stop accepting new effects immediately; they must not await cleanup. */
export function onSlotVaultRevoked(listener: (slot: number) => void): () => void {
  slotRevocationListeners.add(listener);
  return () => { slotRevocationListeners.delete(listener); };
}
const chatGenerations = new Map<string, number>();
let approvalLifecycleGeneration = 0;
/** The pending list changed: the window's banner reads it again instead of polling it. */
const changeListeners = new Set<() => void>();
export function onVaultApprovalsChanged(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}
function changed(): void { for (const listener of changeListeners) listener(); }
function key(chat: string, name: string): string { return `${chat}\u0000${name}`; }
/** Captures all three revocation boundaries, including a previously granted 'once'. */
export function slotVaultRevocationFence(identity: SlotVaultGrantIdentity): () => boolean {
  const slotGeneration = slotGenerations.get(identity.slot) ?? 0;
  const chatGeneration = chatGenerations.get(identity.conversationId) ?? 0;
  const lifecycle = approvalLifecycleGeneration;
  return () => slotGeneration === (slotGenerations.get(identity.slot) ?? 0) &&
    chatGeneration === (chatGenerations.get(identity.conversationId) ?? 0) &&
    lifecycle === approvalLifecycleGeneration;
}
export function vaultApprovals(): Array<{ id: string; chat: string; name: string; operation: string }> {
  return [...waiting.values()].map(({ id, chat, name, operation }) => ({ id, chat, name, operation }));
}
export function requestVaultApproval(chat: string, name: string, operation: string): Promise<boolean> {
  // Legacy chat-scoped approval must never admit a new slot namespace without proof.
  if (!chat || !name || isSlotSecretRef(name)) { logInfo('vault approval refused: missing or unscoped authority'); return Promise.resolve(false); }
  if (sessionGrants.has(key(chat, name))) { logInfo('vault operation admitted: active chat-scoped grant'); return Promise.resolve(true); }
  logInfo('vault operation held: awaiting user approval');
  return new Promise(resolve => {
    const id = randomUUID();
    const timeout = setTimeout(() => { waiting.delete(id); logInfo('vault operation refused: approval timed out'); resolve(false); changed(); }, 120_000);
    timeout.unref?.();
    waiting.set(id, { id, chat, name, operation, resolve, timeout });
    changed();
  });
}

/** Called only from a main-owned attested MCP caller, not from model-supplied params.arguments. */
export async function requestSlotVaultApproval(identity: SlotVaultGrantIdentity | null,
  assertCurrent: () => boolean): Promise<boolean> {
  if (!validSlotVaultIdentity(identity) || !assertCurrent()) {
    logInfo('slot vault request refused: verified authority unavailable'); return false;
  }
  const fixed = Object.freeze({ ...identity });
  const grantKey = slotVaultGrantKey(fixed);
  const generation = slotGenerations.get(fixed.slot) ?? 0;
  const stillAuthorized = slotVaultRevocationFence(fixed);
  const active = () => stillAuthorized() && assertCurrent();
  const existing = scopedGrants.get(grantKey);
  if (existing) {
    if (existing.generation === generation && active()) return true;
    scopedGrants.delete(grantKey);
  }
  const approved = await new Promise<boolean>(resolve => {
    const id = randomUUID();
    const timeout = setTimeout(() => { waiting.delete(id); resolve(false); changed(); }, 120_000);
    timeout.unref?.();
    waiting.set(id, { id, chat: fixed.conversationId, name: fixed.secretRef,
      operation: fixed.operation, resolve, timeout,
      scoped: { identity: fixed, generation, assertCurrent: active } });
    changed();
  });
  return approved && active(); // Re-check after the native/user approval await.
}

/** Must also be checked immediately before the first external effect, not just after approval. */
export function slotVaultGrantCurrent(identity: SlotVaultGrantIdentity | null, assertCurrent: () => boolean): boolean {
  if (!validSlotVaultIdentity(identity) || !assertCurrent()) return false;
  const stored = scopedGrants.get(slotVaultGrantKey(identity));
  return !!stored && stored.generation === (slotGenerations.get(identity.slot) ?? 0) && stored.assertCurrent();
}
export function slotVaultGeneration(slot: number): number { return slotGenerations.get(slot) ?? 0; }

/** F3 revocation for slot/profile/binding/secret/plugin/policy changes (no plaintext stored). */
export function revokeSlotVaultGrants(slot: number, matches: (identity: SlotVaultGrantIdentity) => boolean = () => true): void {
  // Revoking a subset still invalidates all in-flight calls of this slot: safe conservative fence.
  slotGenerations.set(slot, (slotGenerations.get(slot) ?? 0) + 1);
  for (const listener of slotRevocationListeners) {
    try { listener(slot); }
    catch { logInfo('slot vault revocation listener failed; generation remains revoked'); }
  }
  for (const [key, grant] of scopedGrants) if (grant.identity.slot === slot && matches(grant.identity)) scopedGrants.delete(key);
  for (const [id, request] of waiting) {
    if (request.scoped?.identity.slot !== slot || !matches(request.scoped.identity)) continue;
    waiting.delete(id); clearTimeout(request.timeout); request.resolve(false);
  }
  changed();
}
export function decideVaultApproval(id: string, choice: 'once' | 'session' | 'deny'): boolean {
  const entry = waiting.get(id);
  if (!entry) { logInfo('vault approval refused: request no longer pending'); return false; }
  waiting.delete(id); clearTimeout(entry.timeout);
  if (entry.scoped) {
    const { identity, generation, assertCurrent } = entry.scoped;
    if (!assertCurrent() || generation !== (slotGenerations.get(identity.slot) ?? 0)) {
      entry.resolve(false); changed(); return false;
    }
    if (choice === 'session') scopedGrants.set(slotVaultGrantKey(identity), entry.scoped);
  } else if (choice === 'session') sessionGrants.add(key(entry.chat, entry.name));
  logInfo(choice === 'deny' ? 'vault operation refused by user' : choice === 'once' ? 'vault operation approved once' : 'vault operation granted until chat/app termination');
  entry.resolve(choice !== 'deny');
  changed();
  return true;
}
/** A deleted or retired chat cannot retain its approval in this running process. */
export function revokeVaultChat(chat: string): void {
  chatGenerations.set(chat, (chatGenerations.get(chat) ?? 0) + 1);
  for (const grant of sessionGrants) if (grant.startsWith(`${chat}\u0000`)) sessionGrants.delete(grant);
  for (const [key, grant] of scopedGrants) if (grant.identity.conversationId === chat) scopedGrants.delete(key);
  for (const request of [...waiting.values()]) {
    if (request.chat !== chat) continue;
    waiting.delete(request.id);
    clearTimeout(request.timeout);
    request.resolve(false);
  }
  logInfo('vault chat authority revoked: chat deleted or retired');
  changed();
}
export function resetVaultApprovals(): void {
  approvalLifecycleGeneration += 1; // Clearing a map must not resurrect an in-flight once grant.
  for (const request of waiting.values()) { clearTimeout(request.timeout); request.resolve(false); }
  waiting.clear(); sessionGrants.clear(); scopedGrants.clear(); slotGenerations.clear(); chatGenerations.clear();
  changed();
}
