import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  browserId: 'native-browser-slot2', bindingId: 'binding-epoch-1', bindingEpoch: 1,
  authEpoch: 4, vaultEpoch: 2, blocked: false,
  claimLive: true,
  config: { ui: { slots: {
    2: { enabled: true, setupProfileId: 'setup-two', pluginPolicyEpoch: 3, vaultResetPending: false },
    3: { enabled: false, setupProfileId: null as string | null, pluginPolicyEpoch: 0, vaultResetPending: false }
  } } }
}));

vi.mock('../src/main/config.js', () => ({ getConfig: () => state.config }));
vi.mock('../src/main/marks-vault-approval.js', () => ({ slotVaultGeneration: () => state.vaultEpoch }));
vi.mock('../src/main/markspanel-auth.js', () => ({
  markspanelAccessBlocked: () => state.blocked,
  markspanelAdmissionEpoch: () => state.authEpoch
}));
vi.mock('../src/main/cos-browser/slot-connection.js', () => ({
  nativeEmbeddedSlotClaimProof: () => state.claimLive ? 'native-claim' : null,
  nativeEmbeddedSlotBinding: (slot: number, browserId: string | null) =>
    (slot === 2 || slot === 3) && browserId === state.browserId ? {
      slot, browserId, bindingId: state.bindingId, bindingEpoch: state.bindingEpoch
    } : null
}));

import { observeEmbeddedSlotSignIn, currentNativeSlotAccount, clearNativeSlotAccount,
  installEmbeddedSlotSignInProbe, probeNativeSlotAccount, currentNativeSlotSignInState,
  clearEmbeddedSlotSignInObservation } from '../src/main/slot-native-account.js';

beforeEach(() => {
  state.browserId = 'native-browser-slot2';
  state.bindingId = 'binding-epoch-1';
  state.bindingEpoch = 1;
  state.authEpoch = 4;
  state.vaultEpoch = 2;
  state.blocked = false;
  state.claimLive = true;
  state.config.ui.slots[2].enabled = true;
  state.config.ui.slots[2].setupProfileId = 'setup-two';
  state.config.ui.slots[2].pluginPolicyEpoch = 3;
  state.config.ui.slots[2].vaultResetPending = false;
  state.config.ui.slots[3].enabled = false;
  state.config.ui.slots[3].setupProfileId = null;
  state.config.ui.slots[3].pluginPolicyEpoch = 0;
  state.config.ui.slots[3].vaultResetPending = false;
  clearNativeSlotAccount(2);
  clearNativeSlotAccount(3);
});
afterEach(() => {
  installEmbeddedSlotSignInProbe(2, null); installEmbeddedSlotSignInProbe(3, null);
  clearNativeSlotAccount(2); clearNativeSlotAccount(3);
});

it('requires the native partition sign-in observation, not a plugin call or browser label', async () => {
  expect(currentNativeSlotAccount(2)).toBeNull();
  expect(currentNativeSlotSignInState(2)).toBeNull();
  const probe = vi.fn(async () => observeEmbeddedSlotSignIn(2, state.browserId, true));
  installEmbeddedSlotSignInProbe(2, probe);
  await probeNativeSlotAccount(2);
  expect(probe).toHaveBeenCalledOnce();
  const receipt = currentNativeSlotAccount(2);
  expect(receipt).toMatchObject({ slot: 2, setupProfileId: 'setup-two',
    browserId: state.browserId, bindingId: state.bindingId, bindingEpoch: 1 });
  expect(receipt?.identity).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
  expect(receipt?.expiresAt).toBeGreaterThan(receipt!.verifiedAt);
  expect(currentNativeSlotSignInState(2)).toBe(true);
  observeEmbeddedSlotSignIn(2, state.browserId, false);
  expect(currentNativeSlotAccount(2)).toBeNull();
  expect(currentNativeSlotSignInState(2)).toBe(false);
});

it('invalidates native login on account worker rebind, vault or permission epoch and logout', () => {
  observeEmbeddedSlotSignIn(2, state.browserId, true);
  expect(currentNativeSlotAccount(2)).not.toBeNull();
  state.bindingEpoch += 1;
  expect(currentNativeSlotAccount(2)).toBeNull();
  observeEmbeddedSlotSignIn(2, state.browserId, true);
  state.claimLive = false;
  expect(currentNativeSlotAccount(2)).toBeNull();
  state.claimLive = true;
  observeEmbeddedSlotSignIn(2, state.browserId, true);
  state.vaultEpoch += 1;
  expect(currentNativeSlotAccount(2)).toBeNull();
  observeEmbeddedSlotSignIn(2, state.browserId, true);
  state.config.ui.slots[2].pluginPolicyEpoch += 1;
  expect(currentNativeSlotAccount(2)).toBeNull();
  observeEmbeddedSlotSignIn(2, state.browserId, true);
  state.blocked = true;
  expect(currentNativeSlotAccount(2)).toBeNull();
});

it('rejects account evidence from a different slot or unbound external browser', () => {
  observeEmbeddedSlotSignIn(2, 'unbound-browser', true);
  expect(currentNativeSlotAccount(2)).toBeNull();
  observeEmbeddedSlotSignIn(3, state.browserId, true);
  expect(currentNativeSlotAccount(3)).toBeNull();
});

it('issues Slot 3 account evidence only from its own enabled Setup and native partition binding', () => {
  state.config.ui.slots[3].enabled = true;
  state.config.ui.slots[3].setupProfileId = 'setup-three';
  state.config.ui.slots[3].pluginPolicyEpoch = 8;
  observeEmbeddedSlotSignIn(3, state.browserId, true);
  expect(currentNativeSlotAccount(3)).toMatchObject({ slot: 3, setupProfileId: 'setup-three',
    browserId: state.browserId, bindingId: state.bindingId, bindingEpoch: state.bindingEpoch });
  expect(currentNativeSlotSignInState(3)).toBe(true);
  expect(currentNativeSlotAccount(2)).toBeNull();
  state.config.ui.slots[3].setupProfileId = 'changed-owner';
  expect(currentNativeSlotAccount(3)).toBeNull();
});

it('expires stale sign-in observations and clears them after a failed cookie probe', async () => {
  vi.useFakeTimers();
  try {
    observeEmbeddedSlotSignIn(2, state.browserId, true);
    expect(currentNativeSlotSignInState(2)).toBe(true);
    vi.advanceTimersByTime(120_001);
    expect(currentNativeSlotSignInState(2)).toBeNull();
    observeEmbeddedSlotSignIn(2, state.browserId, true);
    clearEmbeddedSlotSignInObservation(2);
    expect(currentNativeSlotSignInState(2)).toBeNull();
    installEmbeddedSlotSignInProbe(2, vi.fn(async () => { throw new Error('cookie store unavailable'); }));
    await probeNativeSlotAccount(2);
    expect(currentNativeSlotSignInState(2)).toBeNull();
  } finally { vi.useRealTimers(); }
});
