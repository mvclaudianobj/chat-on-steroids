/**
 * An exact ChatGPT request observed in the authenticated companion's own browser.
 *
 * This is intentionally NOT the MCP request header or an argument supplied by the
 * model. The bridge may file one witness only after `/correlations` has recorded
 * ChatGPT's native `metadata.request_id` against a real local session and after
 * main has verified the browser installation against that session's slot.
 *
 * Requests are workflows: several calls may share the same native request id.
 * An id therefore keeps its FIRST provenance; a second slot/browser/epoch may
 * never reclaim it. Contradiction revokes the witness, never transfers it.
 */
import type { ChatSlot } from '../shared/slots.js';

export interface NativeSlotRequestProof {
  readonly requestId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly slot: ChatSlot;
  readonly browserId: string;
  /** Only native partition IPC can supply a generation. Absent for legacy external slot 1. */
  readonly bindingId: string | null;
  readonly bindingEpoch: number | null;
}

const proofs = new Map<string, Readonly<NativeSlotRequestProof> | null>();
const MAX_NATIVE_REQUEST_PROOFS = 50_000;
const REQUEST_KEY = /^[a-z0-9_-]{1,100}$/i;

export function observeNativeSlotRequest(proof: NativeSlotRequestProof): boolean {
  if (!REQUEST_KEY.test(proof.requestId) || !proof.browserId || !proof.sessionId || !proof.conversationId ||
      (proof.slot !== 1 && proof.slot !== 2 && proof.slot !== 3) ||
      (proof.bindingId === null) !== (proof.bindingEpoch === null) ||
      (proof.bindingId !== null && (!/^[0-9a-f-]{36}$/i.test(proof.bindingId) ||
        !Number.isSafeInteger(proof.bindingEpoch) || (proof.bindingEpoch ?? 0) <= 0))) return false;
  if (proofs.has(proof.requestId)) {
    const previous = proofs.get(proof.requestId);
    if (!previous) return false; // Already conflicted: no first-writer reset.
    const same = previous.sessionId === proof.sessionId && previous.conversationId === proof.conversationId &&
      previous.slot === proof.slot && previous.browserId === proof.browserId &&
      previous.bindingId === proof.bindingId && previous.bindingEpoch === proof.bindingEpoch;
    if (!same) proofs.set(proof.requestId, null);
    return same;
  }
  // Do not evict a first proof: eviction would let a stale request id bind a new slot.
  if (proofs.size >= MAX_NATIVE_REQUEST_PROOFS) return false;
  proofs.set(proof.requestId, Object.freeze({ ...proof }));
  return true;
}

export function nativeSlotRequestProof(requestId: string | null | undefined): Readonly<NativeSlotRequestProof> | null {
  if (!requestId) return null;
  return proofs.get(requestId) ?? null;
}

export function resetNativeSlotRequestProofsForTests(): void { proofs.clear(); }
