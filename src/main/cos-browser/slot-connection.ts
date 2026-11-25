/**
 * Main-owned proof of which *embedded* extension worker belongs to a slot.
 *
 * Only CosBrowser.answer(), called from a worker belonging to the host's
 * Electron partition, can bind one browserId here. An HTTP header, selected
 * Settings card or persisted profileId cannot register a browser identity.
 * The bridge still checks its separate, recent /status observation before
 * treating this binding as a live connection.
 */
import type { ChatSlot } from '../../shared/slots.js';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const identities = new Map<ChatSlot, string>();
/** Main-process incarnations, never supplied by the companion or the model. */
const epochs = new Map<ChatSlot, number>();
const bindingIds = new Map<ChatSlot, string>();
/** Volatile, native-issued HTTP generation capabilities. Never persisted or returned by HTTP. */
const claimProofs = new Map<ChatSlot, string>();
/** A same-browser rebind may overlap HTTP already sent with the prior native worker. */
const previousClaimProofs = new Map<ChatSlot, { browserId: string; proof: string; expiresAt: number }>();
const CLAIM_PROOF_GRACE_MS = 2_000;
/** Only native worker IPC from this living partition can carry browser custody forward. */
const superseded = new Map<ChatSlot, Set<string>>();
const VALID_BROWSER_ID = /^[a-z0-9]{16,64}$/;

export type EmbeddedSlotBindingMode = 'bind' | 'rebind' | 'revalidate';
export type EmbeddedSlotBindingRefusalReason =
  | 'host-not-running'
  | 'browser-id-missing'
  | 'browser-id-invalid'
  | 'browser-id-owned-by-another-slot'
  | 'slot-already-bound-to-another-browser';

/** Safe reason for a refused native bind; never returns the browser identity or proof. */
export function embeddedSlotBindingRefusalReason(slot: ChatSlot, browserId: string | null,
  hostRunning: boolean, mode: EmbeddedSlotBindingMode): EmbeddedSlotBindingRefusalReason | null {
  if (!hostRunning) return 'host-not-running';
  if (!browserId) return 'browser-id-missing';
  if (!VALID_BROWSER_ID.test(browserId)) return 'browser-id-invalid';
  if (browserIdUsedByOtherSlot(slot, browserId)) return 'browser-id-owned-by-another-slot';
  const current = identities.get(slot);
  if (mode === 'bind' && current && current !== browserId) return 'slot-already-bound-to-another-browser';
  return null;
}

export function bindEmbeddedSlotBrowser(slot: ChatSlot, browserId: string | null,
  hostRunning: boolean): boolean {
  if (!browserId || embeddedSlotBindingRefusalReason(slot, browserId, hostRunning, 'bind')) return false;
  const current = identities.get(slot);
  // This live host cannot silently switch to a different account extension.
  // Only a stop/explicit CEO reopen may establish a new identity.
  if (current && current !== browserId) return false;
  if (!current) {
    epochs.set(slot, (epochs.get(slot) ?? 0) + 1);
    bindingIds.set(slot, randomUUID());
    claimProofs.set(slot, randomBytes(32).toString('base64url'));
    previousClaimProofs.delete(slot);
  }
  identities.set(slot, browserId);
  return true;
}

/**
 * Called only when the host has witnessed a newer service-worker incarnation
 * through its Electron partition IPC. HTTP observations cannot rotate custody.
 * A new binding invalidates every previously issued bindingId/epoch witness.
 */
export function rebindEmbeddedSlotBrowser(slot: ChatSlot, browserId: string | null,
  hostRunning: boolean): boolean {
  if (!browserId || embeddedSlotBindingRefusalReason(slot, browserId, hostRunning, 'rebind')) return false;
  const prior = identities.get(slot);
  const priorProof = claimProofs.get(slot);
  if (prior === browserId && priorProof) {
    previousClaimProofs.set(slot, { browserId, proof: priorProof, expiresAt: Date.now() + CLAIM_PROOF_GRACE_MS });
  } else {
    previousClaimProofs.delete(slot);
  }
  if (prior && prior !== browserId) {
    const aliases = superseded.get(slot) ?? new Set<string>();
    aliases.add(prior);
    // Bound a chain of native reloads; never let other slots adopt old identities.
    while (aliases.size > 128) aliases.delete(aliases.values().next().value!);
    aliases.delete(browserId);
    superseded.set(slot, aliases);
  }
  epochs.set(slot, (epochs.get(slot) ?? 0) + 1);
  bindingIds.set(slot, randomUUID());
  claimProofs.set(slot, randomBytes(32).toString('base64url'));
  identities.set(slot, browserId);
  return true;
}

/** Reissues a worker's HTTP claim after its service-worker incarnation restarts,
 * while preserving the browser identity witnessed by this Electron partition.
 * The retired worker's claim is revoked; exact MCP requests remain bound to the
 * same native browser/slot epoch. */
export function revalidateEmbeddedSlotBrowser(slot: ChatSlot, browserId: string | null,
  hostRunning: boolean): boolean {
  if (!browserId || embeddedSlotBindingRefusalReason(slot, browserId, hostRunning, 'bind') ||
      identities.get(slot) !== browserId || !bindingIds.get(slot) || !epochs.get(slot)) return false;
  previousClaimProofs.delete(slot);
  claimProofs.set(slot, randomBytes(32).toString('base64url'));
  return true;
}

function browserIdUsedByOtherSlot(slot: ChatSlot, browserId: string): boolean {
  return [...identities].some(([owner, id]) => owner !== slot && id === browserId) ||
    [...superseded].some(([owner, ids]) => owner !== slot && ids.has(browserId));
}

/** Main-only successor of an old embedded browserId, never inferred from HTTP. */
export function successorEmbeddedBrowser(slot: ChatSlot, previous: string | null): string | null {
  if (!previous || !superseded.get(slot)?.has(previous)) return null;
  return identities.get(slot) ?? null;
}

/** A sign-out revokes current and grace-window HTTP authority immediately. */
export function suspendEmbeddedSlotClaimProof(slot: ChatSlot): void {
  claimProofs.delete(slot);
  previousClaimProofs.delete(slot);
}

/** Only the native service-worker IPC handler may pass this opaque value to its worker. */
export function nativeEmbeddedSlotClaimProof(slot: ChatSlot, browserId: string | null): string | null {
  return browserId && identities.get(slot) === browserId ? claimProofs.get(slot) ?? null : null;
}

/** Safe diagnostics for a dedicated listener refusal; never returns an ID or proof. */
export function embeddedSlotClaimProofDiagnostic(slot: ChatSlot, browserId: string | null,
  proof: unknown): { identityOwnerSlot: ChatSlot | 'unbound'; proofMatch: 'current' | 'grace' | 'mismatch' } {
  const owner = browserId
    ? [...identities].find(([, id]) => id === browserId)?.[0] ?? 'unbound'
    : 'unbound';
  if (owner !== slot || typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof))
    return { identityOwnerSlot: owner, proofMatch: 'mismatch' };
  const current = claimProofs.get(slot);
  if (current && timingSafeEqual(Buffer.from(current), Buffer.from(proof)))
    return { identityOwnerSlot: owner, proofMatch: 'current' };
  const previous = previousClaimProofs.get(slot);
  if (previous?.browserId === browserId && previous.expiresAt > Date.now() &&
      timingSafeEqual(Buffer.from(previous.proof), Buffer.from(proof)))
    return { identityOwnerSlot: owner, proofMatch: 'grace' };
  return { identityOwnerSlot: owner, proofMatch: 'mismatch' };
}

/** Public loopback traffic cannot register or rotate this proof, only present it. */
export function embeddedSlotClaimProofMatches(slot: ChatSlot, browserId: string | null,
  proof: unknown): boolean {
  const diagnostic = embeddedSlotClaimProofDiagnostic(slot, browserId, proof);
  return diagnostic.identityOwnerSlot === slot && diagnostic.proofMatch !== 'mismatch';
}

/** One native partition incarnation. Clearing/rebinding cannot resurrect its old authority. */
export function nativeEmbeddedSlotBinding(slot: ChatSlot, browserId: string | null): Readonly<{
  slot: ChatSlot; browserId: string; bindingId: string; bindingEpoch: number
}> | null {
  if (!browserId || identities.get(slot) !== browserId) return null;
  const bindingId = bindingIds.get(slot), bindingEpoch = epochs.get(slot);
  return bindingId && bindingEpoch ? Object.freeze({ slot, browserId, bindingId, bindingEpoch }) : null;
}

export function embeddedBrowserBindingMatches(slot: ChatSlot, browserId: string | null): boolean {
  return !!browserId && identities.get(slot) === browserId;
}

export function boundEmbeddedBrowser(slot: ChatSlot): string | null {
  return identities.get(slot) ?? null;
}

export function clearEmbeddedSlotBrowser(slot: ChatSlot): void {
  identities.delete(slot);
  bindingIds.delete(slot);
  claimProofs.delete(slot);
  previousClaimProofs.delete(slot);
  superseded.delete(slot);
}

export function resetEmbeddedSlotBindingsForTests(): void {
  identities.clear();
  epochs.clear();
  bindingIds.clear();
  claimProofs.clear();
  previousClaimProofs.clear();
  superseded.clear();
}
