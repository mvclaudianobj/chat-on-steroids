import { beforeEach, describe, expect, it, vi } from 'vitest';
import { bindEmbeddedSlotBrowser, rebindEmbeddedSlotBrowser, successorEmbeddedBrowser,
  clearEmbeddedSlotBrowser, embeddedSlotClaimProofDiagnostic, embeddedSlotClaimProofMatches, nativeEmbeddedSlotBinding,
  nativeEmbeddedSlotClaimProof,
  resetEmbeddedSlotBindingsForTests } from '../src/main/cos-browser/slot-connection.js';
import { nativeSlotRequestProof, observeNativeSlotRequest,
  resetNativeSlotRequestProofsForTests } from '../src/main/slot-request-proof.js';

const browserA = 'aaaaaaaaaaaaaaaa';
const browserB = 'bbbbbbbbbbbbbbbb';

beforeEach(() => { resetEmbeddedSlotBindingsForTests(); resetNativeSlotRequestProofsForTests(); });

describe('main-owned slot provenance', () => {
  it('binds a native partition incarnation, and revocation never reinstates its previous epoch', () => {
    expect(bindEmbeddedSlotBrowser(2, browserA, false)).toBe(false);
    expect(bindEmbeddedSlotBrowser(2, browserA, true)).toBe(true);
    const first = nativeEmbeddedSlotBinding(2, browserA)!;
    expect(first).toMatchObject({ slot: 2, browserId: browserA, bindingEpoch: 1 });
    expect(bindEmbeddedSlotBrowser(3, browserA, true)).toBe(false);
    clearEmbeddedSlotBrowser(2);
    expect(nativeEmbeddedSlotBinding(2, browserA)).toBeNull();
    expect(bindEmbeddedSlotBrowser(2, browserA, true)).toBe(true);
    const second = nativeEmbeddedSlotBinding(2, browserA)!;
    expect(second.bindingEpoch).toBe(2);
    expect(second.bindingId).not.toBe(first.bindingId);
  });

  it('invalidates old request proof after native rebind and never lets a different slot adopt a superseded browserId', () => {
    expect(bindEmbeddedSlotBrowser(1, browserA, true)).toBe(true);
    const initial = nativeEmbeddedSlotBinding(1, browserA)!;
    const first = { requestId: 'wfr_reload_slot1', slot: 1 as const, browserId: browserA,
      conversationId: 'conversation-A', sessionId: 'session-A',
      bindingId: initial.bindingId, bindingEpoch: initial.bindingEpoch };
    expect(observeNativeSlotRequest(first)).toBe(true);
    expect(rebindEmbeddedSlotBrowser(1, browserB, true)).toBe(true);
    const next = nativeEmbeddedSlotBinding(1, browserB)!;
    expect(nativeEmbeddedSlotBinding(1, browserA)).toBeNull();
    expect(next.bindingEpoch).toBe(initial.bindingEpoch + 1);
    expect(next.bindingId).not.toBe(initial.bindingId);
    expect(successorEmbeddedBrowser(1, browserA)).toBe(browserB);
    expect(bindEmbeddedSlotBrowser(2, browserA, true)).toBe(false);
    // The same native requestId cannot be reassigned to a different binding epoch.
    expect(observeNativeSlotRequest({ ...first, browserId: browserB,
      bindingId: next.bindingId, bindingEpoch: next.bindingEpoch })).toBe(false);
    expect(nativeSlotRequestProof(first.requestId)).toBeNull();
    clearEmbeddedSlotBrowser(1);
    expect(successorEmbeddedBrowser(1, browserA)).toBeNull();
    expect(bindEmbeddedSlotBrowser(2, browserA, true)).toBe(true);
  });

  it('keeps an in-flight same-browser request valid across concurrent bind and rebind, then expires the prior proof', async () => {
    vi.useFakeTimers();
    try {
      expect(bindEmbeddedSlotBrowser(2, browserA, true)).toBe(true);
      const prior = nativeEmbeddedSlotClaimProof(2, browserA)!;

      const results = await Promise.all([
        Promise.resolve().then(() => rebindEmbeddedSlotBrowser(2, browserA, true)),
        Promise.resolve().then(() => bindEmbeddedSlotBrowser(2, browserA, true))
      ]);
      expect(results).toEqual([true, true]);
      const current = nativeEmbeddedSlotClaimProof(2, browserA)!;
      expect(current).not.toBe(prior);
      expect(embeddedSlotClaimProofMatches(2, browserA, prior)).toBe(true);
      expect(embeddedSlotClaimProofDiagnostic(2, browserA, prior))
        .toEqual({ identityOwnerSlot: 2, proofMatch: 'grace' });
      expect(embeddedSlotClaimProofMatches(3, browserA, prior)).toBe(false);

      vi.advanceTimersByTime(2_001);
      expect(embeddedSlotClaimProofMatches(2, browserA, prior)).toBe(false);
      expect(embeddedSlotClaimProofMatches(2, browserA, current)).toBe(true);

      resetEmbeddedSlotBindingsForTests();
      expect(bindEmbeddedSlotBrowser(2, browserA, true)).toBe(true);
      const secondPrior = nativeEmbeddedSlotClaimProof(2, browserA)!;
      const reversed = await Promise.all([
        Promise.resolve().then(() => bindEmbeddedSlotBrowser(2, browserA, true)),
        Promise.resolve().then(() => rebindEmbeddedSlotBrowser(2, browserA, true))
      ]);
      expect(reversed).toEqual([true, true]);
      expect(embeddedSlotClaimProofMatches(2, browserA, secondPrior)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies dedicated-listener refusals without exposing browser IDs or proofs', () => {
    expect(bindEmbeddedSlotBrowser(1, browserA, true)).toBe(true);
    expect(bindEmbeddedSlotBrowser(2, browserB, true)).toBe(true);
    const proof1 = nativeEmbeddedSlotClaimProof(1, browserA)!;
    const proof2 = nativeEmbeddedSlotClaimProof(2, browserB)!;
    expect(embeddedSlotClaimProofDiagnostic(2, browserA, proof1))
      .toEqual({ identityOwnerSlot: 1, proofMatch: 'mismatch' });
    expect(embeddedSlotClaimProofDiagnostic(2, browserB, proof2))
      .toEqual({ identityOwnerSlot: 2, proofMatch: 'current' });
    expect(embeddedSlotClaimProofDiagnostic(2, browserB, proof1))
      .toEqual({ identityOwnerSlot: 2, proofMatch: 'mismatch' });
    expect(embeddedSlotClaimProofDiagnostic(2, 'cccccccccccccccc', proof2))
      .toEqual({ identityOwnerSlot: 'unbound', proofMatch: 'mismatch' });
    expect(JSON.stringify(embeddedSlotClaimProofDiagnostic(2, browserA, proof1)))
      .not.toContain(browserA);
    expect(JSON.stringify(embeddedSlotClaimProofDiagnostic(2, browserA, proof1)))
      .not.toContain(proof1);
  });

  it('does not let the same provider request ID replay from a different slot, session or binding', () => {
    const a = { requestId: 'wfr_original', slot: 2 as const,
      browserId: browserA, conversationId: 'conversation-A', sessionId: 'session-A',
      bindingId: '00000000-0000-4000-8000-000000000001', bindingEpoch: 1 };
    expect(observeNativeSlotRequest(a)).toBe(true);
    expect(observeNativeSlotRequest(a)).toBe(true); // Native workflow repeats this ID legitimately.
    expect(observeNativeSlotRequest({ ...a, slot: 3, browserId: browserB })).toBe(false);
    expect(nativeSlotRequestProof(a.requestId)).toBeNull(); // Poison, never reassign.
    expect(observeNativeSlotRequest(a)).toBe(false);
  });

  it('refuses malformed or user-supplied identity without a main-owned browser witness', () => {
    const base = { requestId: 'wfr_noprov', slot: 2 as const, browserId: browserB,
      conversationId: 'conversation-B', sessionId: 'session-B', bindingId: null, bindingEpoch: null };
    expect(observeNativeSlotRequest({ ...base, bindingId: 'garbage', bindingEpoch: 1 })).toBe(false);
    expect(nativeSlotRequestProof('wfr_noprov')).toBeNull();
    expect(observeNativeSlotRequest(base)).toBe(true); // Stored witness alone is NOT endpoint authorization.
  });
});
