import { afterEach, expect, it } from 'vitest';
import { getConfig } from '../src/main/config.js';
import { installPluginSlotVerifier, slotPluginAdmission, type PluginSlotProof } from '../src/main/plugins/slot-policy.js';

const proof: PluginSlotProof = {
  slot: 2, setupProfileId: 'work-setup', bindingId: 'native-browser-binding',
  bindingEpoch: 8, connectionGeneration: 12, endpoint: 'native-plugins-endpoint'
};
function configured() {
  const original = getConfig();
  return { ...original, ui: { ...original.ui, slots: {
    ...original.ui.slots!,
    1: { ...original.ui.slots![1], setupProfileId: 'default' },
    2: { ...original.ui.slots![2], enabled: true, setupProfileId: 'work-setup',
      allowedPlugins: ['calendar'], pluginPolicyEpoch: 1 }
  } } };
}

afterEach(() => installPluginSlotVerifier(null));

it('preserves legacy Slot 1 only while secondary accounts and explicit policy are off', () => {
  const base = getConfig();
  expect(slotPluginAdmission(base, null, 'legacy-plugin')).toBeNull();
  const restricted = { ...base, ui: { ...base.ui, slots: { ...base.ui.slots!,
    1: { ...base.ui.slots![1], allowedPlugins: ['approved-plugin'] }
  } } };
  expect(slotPluginAdmission(restricted, null, 'approved-plugin')).toBeNull();
  expect(slotPluginAdmission(restricted, null, 'different-plugin')).toBe('PLUGIN_SLOT_PERMISSION_DENIED');
  expect(slotPluginAdmission(configured(), null, 'calendar')).toBe('PLUGIN_SLOT_PROOF_REQUIRED');
});

it('does not convert missing legacy slot configuration into Slot 2 or 3 authority', () => {
  const base = getConfig();
  const withoutSlots = { ...base, ui: { ...base.ui, slots: undefined } };
  installPluginSlotVerifier(() => true);
  // An actual old installation remains usable by its sole Slot 1 owner.
  expect(slotPluginAdmission(withoutSlots, null, 'legacy-plugin')).toBeNull();
  for (const slot of [2, 3] as const) {
    expect(slotPluginAdmission(withoutSlots, { ...proof, slot }, 'calendar'))
      .toBe('PLUGIN_SLOT_DISABLED');
  }
});

it('refuses a secondary slot without F2 native binding and endpoint verification', () => {
  const config = configured();
  expect(slotPluginAdmission(config, proof, 'calendar')).toBe('PLUGIN_SLOT_PROOF_REQUIRED');
  installPluginSlotVerifier(() => false);
  expect(slotPluginAdmission(config, proof, 'calendar')).toBe('PLUGIN_SLOT_PROOF_REQUIRED');
  installPluginSlotVerifier(() => { throw new Error('revoked native binding'); });
  expect(slotPluginAdmission(config, proof, 'calendar')).toBe('PLUGIN_SLOT_PROOF_REQUIRED');
});

it('requires the correct Setup identity, explicit plugin permission and exact native epoch', () => {
  const config = configured();
  let currentEpoch = 8;
  installPluginSlotVerifier(candidate =>
    candidate.slot === 2 && candidate.bindingId === proof.bindingId &&
    candidate.bindingEpoch === currentEpoch && candidate.endpoint === proof.endpoint);
  expect(slotPluginAdmission(config, proof, 'calendar')).toBeNull();
  expect(slotPluginAdmission(config, { ...proof, connectionGeneration: -1 }, 'calendar'))
    .toBe('PLUGIN_SLOT_PROOF_REQUIRED');
  expect(slotPluginAdmission(config, proof, 'other-plugin')).toBe('PLUGIN_SLOT_PERMISSION_DENIED');
  expect(slotPluginAdmission(config, { ...proof, setupProfileId: 'other-setup' }, 'calendar'))
    .toBe('PLUGIN_SLOT_PROFILE_MISMATCH');
  currentEpoch = 9;
  expect(slotPluginAdmission(config, proof, 'calendar')).toBe('PLUGIN_SLOT_PROOF_REQUIRED');
});

it('revocation of plugin permissions and slot enablement is checked on every admission', () => {
  const config = configured();
  installPluginSlotVerifier(() => true);
  expect(slotPluginAdmission(config, proof, 'calendar')).toBeNull();
  config.ui.slots[2].allowedPlugins = [];
  config.ui.slots[2].pluginPolicyEpoch = 2;
  expect(slotPluginAdmission(config, proof, 'calendar')).toBe('PLUGIN_SLOT_PERMISSION_DENIED');
  config.ui.slots[2].enabled = false;
  expect(slotPluginAdmission(config, proof, 'calendar')).toBe('PLUGIN_SLOT_DISABLED');
});
