import { describe, expect, it } from 'vitest';
import { slotVerificationProblems, type SlotRuntimeState } from '../src/renderer/slot-setup-wizard.js';

const NOW = 1800000000000;
const surface = { state: 'connected' as const, lastChangeAt: NOW, detail: '' };

const current = (): SlotRuntimeState => ({
  slot: 2, setupProfileId: 'profile-two', connectionGeneration: 22, revision: 42,
  tunnels: { core: { ...surface }, plugins: { ...surface }, desktop: { ...surface } },
  account: { state: 'verified', identity: 'opaque-account', bindingEpoch: 12,
    verifiedAt: NOW - 5000, expiresAt: NOW + 5000 },
  plugin: { state: 'verified', identity: 'opaque-plugin', bindingEpoch: 12,
    verifiedAt: NOW - 4000, expiresAt: NOW + 5000 },
  lastTest: { ok: true, at: NOW - 1000, bindingEpoch: 12, connectionGeneration: 22, accountIdentity: 'opaque-account', pluginIdentity: 'opaque-plugin', detail: 'native witness' }
});

describe('slot ready requires a fresh generation-bound native receipt', () => {
  it('accepts only a current proof with identities, matching epochs and unexpired timestamps', () => {
    expect(slotVerificationProblems(current(), NOW)).toEqual([]);
  });
  it('rejects the former P1 fixture: verified flags and test ok without identity, epoch or expiration', () => {
    const state = current();
    state.account = { state: 'verified', identity: null, bindingEpoch: null,
      verifiedAt: 100, expiresAt: null };
    state.plugin = { ...state.account };
    state.lastTest = { at: 100, ok: true, bindingEpoch: null, detail: 'transport connected' };
    expect(slotVerificationProblems(state, NOW)).not.toEqual([]);
  });
  it('rejects a valid-looking receipt from a previous connection generation (ABA)', () => {
    const state = current();
    state.connectionGeneration = 23;
    expect(slotVerificationProblems(state, NOW).join(' ')).toContain('generation');
  });
  it('rejects an expired verified identity even when tunnels stay connected and the test passed', () => {
    const state = current();
    state.account.expiresAt = NOW - 1;
    expect(slotVerificationProblems(state, NOW).join(' ')).toContain('expired');
  });
  it('rejects a test from a different epoch or earlier than the verification itself', () => {
    const state = current();
    state.lastTest!.bindingEpoch = 11;
    expect(slotVerificationProblems(state, NOW)).not.toEqual([]);
    state.lastTest!.bindingEpoch = 12;
    state.lastTest!.at = NOW - 6000;
    expect(slotVerificationProblems(state, NOW)).not.toEqual([]);
  });
  it('rejects unverified plugin even when account and all tunnels have valid receipts', () => {
    const state = current();
    state.plugin.state = 'unverified';
    expect(slotVerificationProblems(state, NOW).join(' ')).toContain('Plugin');
  });
});
