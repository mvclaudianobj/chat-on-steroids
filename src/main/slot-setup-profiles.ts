import type { Config } from '../shared/types.js';
import type { ChatSlot, SlotConfig } from '../shared/slots.js';
import { CHAT_SLOTS } from '../shared/slots.js';

/** Setup identity is NOT the browser partition's profileId. Never store keys here. */
export const SLOT_SETUP_MIGRATION_VERSION = 1 as const;

export type SlotSetupMigrationJournal =
  | { version: 1; state: 'prepared'; previousSlots: Record<ChatSlot, SlotConfig> }
  | { version: 1; state: 'committed' };

/** F0 only binds the current legacy Setup to slot 1; other slots stay unbound/off. */
export function migrateSlotSetupProfile(config: Config): Config {
  const slots = config.ui.slots;
  if (!slots || slots[1].setupProfileId) return config;
  return {
    ...config,
    ui: {
      ...config.ui,
      slots: {
        1: { ...slots[1], setupProfileId: config.tunnel.profileId ?? 'default' },
        2: { ...slots[2], enabled: false, setupProfileId: undefined },
        3: { ...slots[3], enabled: false, setupProfileId: undefined }
      }
    }
  };
}

/** One-time ownership repair for old builds that assigned Slot 1's active
 * profile to secondary slots. Never choose a different profile automatically. */
export function migrateSecondarySetupOwners(config: Config): Config {
  if (config.ui.secondarySetupOwnershipMigrationAdopted === true) return config;
  const slots = config.ui.slots;
  if (!slots) return { ...config, ui: { ...config.ui,
    secondarySetupOwnershipMigrationAdopted: true } };
  const activeId = config.tunnel.profileId ?? 'default';
  const ownershipCounts = new Map<string, number>();
  for (const slot of [2, 3] as const) {
    const id = slots[slot].setupProfileId;
    if (id) ownershipCounts.set(id, (ownershipCounts.get(id) ?? 0) + 1);
  }
  const repaired = { ...slots };
  for (const slot of [2, 3] as const) {
    const binding = slots[slot].setupProfileId;
    // Two equal secondary bindings have no provable owner: reset BOTH rather
    // than allocating the shared identity to the first one we iterate.
    const valid = binding && binding !== activeId && ownershipCounts.get(binding) === 1 &&
      config.setupProfiles?.some(profile => profile.id === binding);
    if (!valid && binding) {
      // An enabled slot cannot remain routed to a different owner's profile.
      repaired[slot] = { ...slots[slot], enabled: false, setupProfileId: undefined,
        pluginPolicyEpoch: (slots[slot].pluginPolicyEpoch ?? 0) + 1 };
    }
  }
  return { ...config, ui: { ...config.ui, slots: repaired,
    secondarySetupOwnershipMigrationAdopted: true } };
}

/** The legacy Setup picker is an action on slot 1 only, never a mass slot switch. */
export function bindLegacySetupToSlotOne(config: Config): Config {
  const slots = config.ui.slots;
  if (!slots) return config;
  return { ...config, ui: { ...config.ui, slots: {
    ...slots, 1: { ...slots[1], setupProfileId: config.tunnel.profileId ?? 'default' }
  } } };
}

type SetupTunnelIds = Pick<Config['tunnel'], 'tunnelId' | 'desktopTunnelId' | 'pluginsTunnelId'>;

function setupForSlot(config: Config, slot: ChatSlot): SetupTunnelIds | null {
  const id = config.ui.slots?.[slot]?.setupProfileId ??
    (slot === 1 ? config.tunnel.profileId ?? 'default' : null);
  if (!id) return null;
  if (id === (config.tunnel.profileId ?? 'default')) return config.tunnel;
  return config.setupProfiles?.find(row => row.id === id) ?? null;
}

/** Safe collision information: profile display names only, never routing IDs. */
export function slotTunnelCollision(config: Config): {
  first: ChatSlot; second: ChatSlot; firstProfile: string; secondProfile: string
} | null {
  const seen = new Map<string, ChatSlot>();
  const name = (slot: ChatSlot): string => {
    const id = config.ui.slots?.[slot]?.setupProfileId;
    return slot === 1 ? config.tunnel.profileName ?? 'Default' :
      config.setupProfiles?.find(row => row.id === id)?.name ?? 'Unknown';
  };
  for (const slot of CHAT_SLOTS) {
    if (slot !== 1 && config.ui.slots?.[slot]?.enabled !== true) continue;
    const setup = setupForSlot(config, slot);
    if (!setup) continue;
    for (const id of [setup.tunnelId, setup.desktopTunnelId, setup.pluginsTunnelId]) {
      if (!id?.trim()) continue;
      const other = seen.get(id.trim());
      if (other !== undefined && other !== slot)
        return { first: other, second: slot, firstProfile: name(other), secondProfile: name(slot) };
      seen.set(id.trim(), slot);
    }
  }
  return null;
}

/**
 * No active slot may publish a tunnel belonging to another connector or slot.
 * This checks IDs in memory only: neither errors nor logs disclose any ID.
 */
export function activeSlotSetupProblem(config: Config): string | null {
  const seen = new Map<string, ChatSlot>();
  const setupOwners = new Map<string, ChatSlot>();
  for (const slot of CHAT_SLOTS) {
    const choice = config.ui.slots?.[slot];
    if (!choice || (slot !== 1 && choice.enabled !== true)) continue;
    if (slot === 1 && choice.setupProfileId &&
        choice.setupProfileId !== (config.tunnel.profileId ?? 'default')) {
      return 'Slot 1 Setup differs from the selected legacy Setup profile';
    }
    const setupId = choice.setupProfileId ?? (slot === 1 ? config.tunnel.profileId ?? 'default' : undefined);
    if (setupId) {
      if (setupOwners.has(setupId) && setupOwners.get(setupId) !== slot)
        return 'An enabled slot has no valid Setup profile';
      setupOwners.set(setupId, slot);
    }
    const setup = setupForSlot(config, slot);
    if (!setup) return 'An enabled slot has no valid Setup profile';
    // Slot 1 preserves the legacy warning-only behavior. Secondary OpenAI
    // surfaces MUST NOT share one ID: tunnel dispatch round-robins requests
    // between registrations even if they belong to the same slot.
    if (slot !== 1) {
      const ownIds = [setup.tunnelId, setup.desktopTunnelId, setup.pluginsTunnelId]
        .map(value => value?.trim()).filter((value): value is string => !!value);
      if (new Set(ownIds).size !== ownIds.length)
        return 'Secure Tunnel IDs must be unique across active slots';
    }
    for (const value of [setup.tunnelId, setup.desktopTunnelId, setup.pluginsTunnelId]) {
      const id = value?.trim();
      if (!id) continue;
      if (seen.has(id) && seen.get(id) !== slot)
        return 'Secure Tunnel IDs must be unique across active slots';
      seen.set(id, slot);
    }
  }
  return null;
}
