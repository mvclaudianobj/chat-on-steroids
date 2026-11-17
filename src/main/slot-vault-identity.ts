/** F3: main-only identities for slot-scoped secrets. Never sourced from MCP arguments. */
import type { ChatSlot } from '../shared/slots.js';

const PART = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const SECRET_PART = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface SlotVaultGrantIdentity {
  /** Native request identity, not an x-request-id or model argument by itself. */
  requestId: string;
  sessionId: string;
  conversationId: string;
  slot: ChatSlot;
  bindingId: string;
  bindingEpoch: number;
  profileId: string;
  secretRef: string;
  operation: string;
  policyEpoch: number;
}

export function slotPluginSecretRef(slot: ChatSlot, setupProfileId: string, pluginId: string, name: string): `slots/${number}/profiles/${string}/plugins/${string}/${string}` {
  if (![1, 2, 3].includes(slot) || !PART.test(setupProfileId) ||
      !SECRET_PART.test(pluginId) || !SECRET_PART.test(name)) throw new Error('Invalid slot secret namespace');
  return `slots/${slot}/profiles/${setupProfileId}/plugins/${pluginId}/${name}`;
}

export function isSlotSecretRef(name: string): boolean { return name.startsWith('slots/'); }

/** Slot 1 remains on its original encrypted keys, without migration or copy. */
export function slotSetupApiKeyRef(slot: ChatSlot, profileId: string): `slots/${number}/profiles/${string}/setup/openai-api-key` {
  if (slot === 1 || ![2, 3].includes(slot) || !PART.test(profileId))
    throw new Error('Invalid secondary Setup key owner');
  return `slots/${slot}/profiles/${profileId}/setup/openai-api-key`;
}

export function slotTunnelSecretRef(slot: ChatSlot, profileId: string, name: 'core' | 'desktop' | 'plugins'): `slots/${number}/profiles/${string}/tunnel/${string}` {
  if (slot === 1 || ![2, 3].includes(slot) || !PART.test(profileId))
    throw new Error('Invalid secondary tunnel owner');
  return `slots/${slot}/profiles/${profileId}/tunnel/${name}`;
}

export function validSlotVaultIdentity(value: SlotVaultGrantIdentity | null | undefined): value is SlotVaultGrantIdentity {
  if (!value || ![1, 2, 3].includes(value.slot) || !value.requestId || !value.sessionId ||
      !value.conversationId || !value.bindingId || !PART.test(value.profileId) || !value.operation ||
      !Number.isSafeInteger(value.bindingEpoch) || value.bindingEpoch < 0 ||
      !Number.isSafeInteger(value.policyEpoch) || value.policyEpoch < 0) return false;
  const expectedPrefix = `slots/${value.slot}/profiles/${value.profileId}/plugins/`;
  if (!value.secretRef.startsWith(expectedPrefix)) return false;
  const segments = value.secretRef.slice(expectedPrefix.length).split('/');
  return segments.length === 2 && segments.every(part => SECRET_PART.test(part));
}

/** Includes request and every authority component, preventing even same-name A→B→A reuse. */
export function slotVaultGrantKey(identity: SlotVaultGrantIdentity): string {
  if (!validSlotVaultIdentity(identity)) throw new Error('Unproven slot vault identity');
  return JSON.stringify([
    identity.requestId, identity.sessionId, identity.conversationId, identity.slot,
    identity.bindingId, identity.bindingEpoch, identity.profileId,
    identity.secretRef, identity.operation, identity.policyEpoch
  ]);
}
