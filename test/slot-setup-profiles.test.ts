import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultConfig, initConfigPath, loadConfig, saveConfig, settingsRecovered } from '../src/main/config.js';
import {
  activeSlotSetupProblem, bindLegacySetupToSlotOne, migrateSlotSetupProfile,
  migrateSecondarySetupOwners, slotTunnelCollision,
  SLOT_SETUP_MIGRATION_VERSION
} from '../src/main/slot-setup-profiles.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let directory = '';
beforeAll(async () => {
  directory = await makeTempDir('marks-slots-f0-');
  initConfigPath(directory);
});
afterAll(async () => {
  await removeTempDir(directory);
});

describe('F0 slot Setup migration', () => {
  it('keeps valid slot bindings when the one-shot ownership marker is malformed', async () => {
    const config = defaultConfig();
    config.ui.slots![1].setupProfileId = config.tunnel.profileId ?? 'default';
    config.setupProfiles = [{ id: 'team-setup', name: 'Team',
      tunnelId: 'tunnel_' + 'c'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' }];
    config.ui.slots![2] = { ...config.ui.slots![2], enabled: true, setupProfileId: 'team-setup' };
    const before = structuredClone(config.ui.slots);
    const raw = JSON.parse(JSON.stringify(config));
    raw.ui.secondarySetupOwnershipMigrationAdopted = { unexpected: 'metadata' };
    await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify(raw), 'utf8');
    const loaded = await loadConfig();
    expect(loaded.ui.slots).toEqual(before);
    expect(loaded.setupProfiles).toEqual(config.setupProfiles);
    expect(loaded.ui.secondarySetupOwnershipMigrationAdopted).toBe(true);
    expect(activeSlotSetupProblem(loaded)).toBeNull();
    expect((await loadConfig()).ui.slots).toEqual(before);
  });
  it('preserves the CEO current valid Slot 2 admin and Slot 3 mvclaudiano bindings on migration and restart', async () => {
    const configured = defaultConfig();
    delete configured.ui.secondarySetupOwnershipMigrationAdopted;
    configured.ui.slots![1].setupProfileId = 'default';
    configured.setupProfiles = [
      { id: 'admin-owner', name: 'admin', tunnelId: 'tunnel_' + 'a'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' },
      { id: 'mvclaudiano-owner', name: 'mvclaudiano', tunnelId: 'tunnel_' + 'b'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' }
    ];
    configured.ui.slots![2] = { ...configured.ui.slots![2], setupProfileId: 'admin-owner', enabled: true };
    configured.ui.slots![3] = { ...configured.ui.slots![3], setupProfileId: 'mvclaudiano-owner', enabled: true };
    const oldSlots = structuredClone(configured.ui.slots);
    await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify(configured), 'utf8');
    const afterMigration = await loadConfig();
    expect(afterMigration.ui.slots).toEqual(oldSlots);
    expect(afterMigration.ui.secondarySetupOwnershipMigrationAdopted).toBe(true);
    expect(activeSlotSetupProblem(afterMigration)).toBeNull();
    const afterRestart = await loadConfig();
    expect(afterRestart.ui.slots).toEqual(oldSlots);
    expect(afterRestart.tunnel).toMatchObject(configured.tunnel);
    expect(afterRestart.setupProfiles).toEqual(configured.setupProfiles);
  });

  it('clears secondary bindings to the active or already owned Setup, keeps unowned profiles and Slot 1 intact', () => {
    const legacy = defaultConfig();
    delete legacy.ui.secondarySetupOwnershipMigrationAdopted;
    const active = 'default';
    const a = 'admin-profile';
    const b = 'mvclaudiano-profile';
    legacy.ui.slots![1].setupProfileId = active;
    legacy.ui.slots![2] = { ...legacy.ui.slots![2], setupProfileId: active, enabled: true };
    legacy.ui.slots![3] = { ...legacy.ui.slots![3], setupProfileId: a, enabled: false };
    legacy.setupProfiles = [
      { id: a, name: 'admin', tunnelId: 'tunnel_' + 'a'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' },
      { id: b, name: 'mvclaudiano', tunnelId: 'tunnel_' + 'b'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' }
    ];
    const originalSlot1 = structuredClone(legacy.ui.slots![1]);
    const originalTunnel = structuredClone(legacy.tunnel);
    const migrated = migrateSecondarySetupOwners(legacy);
    expect(migrated.ui.secondarySetupOwnershipMigrationAdopted).toBe(true);
    expect(migrated.ui.slots![1]).toEqual(originalSlot1);
    expect(migrated.tunnel).toEqual(originalTunnel);
    expect(migrated.ui.slots![2]).toMatchObject({ enabled: false });
    expect(migrated.ui.slots![2].setupProfileId).toBeUndefined();
    expect(migrated.ui.slots![3].setupProfileId).toBe(a);
    expect(migrated.setupProfiles).toEqual(legacy.setupProfiles);
    expect(migrateSecondarySetupOwners(migrated)).toBe(migrated);
    const conflicting = { ...legacy, ui: { ...legacy.ui, slots: {
      ...legacy.ui.slots!, 2: { ...legacy.ui.slots![2], setupProfileId: a },
      3: { ...legacy.ui.slots![3], setupProfileId: a, enabled: true }
    } } };
    const deduped = migrateSecondarySetupOwners(conflicting);
    expect(deduped.ui.slots![2].setupProfileId).toBeUndefined();
    expect(deduped.ui.slots![3].setupProfileId).toBeUndefined();
    expect(deduped.ui.slots![3].enabled).toBe(false);
  });

  it('repairs old config on load only once, preserves Slot 1 and allows explicit orphan choice', async () => {
    const legacy = defaultConfig();
    delete legacy.ui.secondarySetupOwnershipMigrationAdopted;
    legacy.ui.slots![1].setupProfileId = 'default';
    legacy.ui.slots![2].setupProfileId = 'default';
    legacy.ui.slots![2].enabled = true;
    legacy.ui.slots![3].setupProfileId = 'default';
    legacy.setupProfiles = [
      { id: 'admin-profile', name: 'admin', tunnelId: 'tunnel_' + 'a'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' },
      { id: 'mvclaudiano-profile', name: 'mvclaudiano', tunnelId: 'tunnel_' + 'b'.repeat(32), desktopTunnelId: '', pluginsTunnelId: '' }
    ];
    await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify(legacy), 'utf8');
    const migrated = await loadConfig();
    expect(migrated.ui.slots![2].setupProfileId).toBeUndefined();
    expect(migrated.ui.slots![3].setupProfileId).toBeUndefined();
    expect(migrated.ui.slots![1]).toEqual(legacy.ui.slots![1]);
    expect(migrated.setupProfiles).toEqual(legacy.setupProfiles);
    expect(migrated.ui.secondarySetupOwnershipMigrationAdopted).toBe(true);
    const disk = JSON.parse(await fs.readFile(path.join(directory, 'config.json'), 'utf8'));
    expect((await loadConfig()).ui.slots![2].setupProfileId).toBeUndefined();
    expect(JSON.parse(await fs.readFile(path.join(directory, 'config.json'), 'utf8'))).toEqual(disk);
    const assigned = { ...migrated, ui: { ...migrated.ui, slots: {
      ...migrated.ui.slots!, 2: { ...migrated.ui.slots![2], enabled: true, setupProfileId: 'admin-profile' }
    } } };
    expect(activeSlotSetupProblem(assigned)).toBeNull();
    expect(slotTunnelCollision(assigned)).toBeNull();
  });
  it('adopts active setup once, disables unbound slots and copies no key', () => {
    const legacy = defaultConfig();
    legacy.tunnel.profileId = 'account-a';
    legacy.ui.slots![1].profileId = 'browser-a';
    legacy.ui.slots![2].enabled = true;
    legacy.ui.slots![3].enabled = true;
    const before = JSON.stringify(legacy);
    const adopted = migrateSlotSetupProfile(legacy);
    expect(adopted).not.toBe(legacy);
    expect(adopted.ui.slots![1]).toMatchObject({
      setupProfileId: 'account-a', profileId: 'browser-a', enabled: true
    });
    expect(adopted.ui.slots![2]).toMatchObject({ enabled: false });
    expect(adopted.ui.slots![2].setupProfileId).toBeUndefined();
    expect(adopted.ui.slots![3].setupProfileId).toBeUndefined();
    expect(migrateSlotSetupProfile(adopted)).toBe(adopted);
    expect(JSON.stringify(legacy)).toBe(before);
    expect(JSON.stringify(adopted)).not.toContain('openaiApiKey');
  });

  it('commits versioned journal and repeated load does not rewrite preferences', async () => {
    const legacy = defaultConfig();
    legacy.tunnel.profileId = 'profile-live';
    await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify(legacy), 'utf8');
    const first = await loadConfig();
    expect(first.ui.slots![1].setupProfileId).toBe('profile-live');
    const journal = JSON.parse(await fs.readFile(path.join(directory, 'slots-setup-migration.json'), 'utf8'));
    expect(journal).toEqual({ version: SLOT_SETUP_MIGRATION_VERSION, state: 'committed' });
    const disk = await fs.readFile(path.join(directory, 'config.json'), 'utf8');
    expect((await loadConfig()).ui.slots![1].setupProfileId).toBe('profile-live');
    expect(await fs.readFile(path.join(directory, 'config.json'), 'utf8')).toBe(disk);
    expect(await fs.readFile(path.join(directory, 'slots-setup-migration.json'), 'utf8'))
      .not.toMatch(/openaiApiKey|secret|cookie|token/i);
  });

  it('rolls a prepared crash back to previous slot bindings on restart', async () => {
    const legacy = defaultConfig();
    legacy.ui.slots![1].profileId = 'browser-original';
    const prepared = { version: SLOT_SETUP_MIGRATION_VERSION, state: 'prepared',
      previousSlots: legacy.ui.slots };
    await fs.writeFile(path.join(directory, 'config.json'),
      JSON.stringify(migrateSlotSetupProfile(legacy)), 'utf8');
    await fs.writeFile(path.join(directory, 'slots-setup-migration.json'),
      JSON.stringify(prepared), 'utf8');
    const recovered = await loadConfig();
    expect(recovered.ui.slots![1].profileId).toBe('browser-original');
    expect(recovered.ui.slots![1].setupProfileId).toBeUndefined();
    expect(await fs.readFile(path.join(directory, 'config.json'), 'utf8'))
      .not.toContain('setupProfileId');
    await expect(fs.stat(path.join(directory, 'slots-setup-migration.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    expect((await loadConfig()).ui.slots![1].setupProfileId).toBe('default');
  });

  it('repairs invalid secondary ownership in the same boot after a prepared rollback', async () => {
    const legacy = defaultConfig();
    legacy.ui.slots![1].setupProfileId = 'default';
    legacy.ui.slots![2] = { ...legacy.ui.slots![2], enabled: true, setupProfileId: 'default' };
    legacy.ui.secondarySetupOwnershipMigrationAdopted = true;
    const prepared = { version: SLOT_SETUP_MIGRATION_VERSION, state: 'prepared',
      previousSlots: structuredClone(legacy.ui.slots) };
    const migrated = structuredClone(legacy);
    migrated.ui.slots![2] = { ...migrated.ui.slots![2], enabled: false, setupProfileId: undefined };
    await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify(migrated), 'utf8');
    await fs.writeFile(path.join(directory, 'slots-setup-migration.json'), JSON.stringify(prepared), 'utf8');
    const loaded = await loadConfig();
    expect(loaded.ui.slots![1]).toEqual(legacy.ui.slots![1]);
    expect(loaded.tunnel).toMatchObject(legacy.tunnel);
    expect(loaded.ui.slots![2]).toMatchObject({ enabled: false });
    expect(loaded.ui.slots![2].setupProfileId).toBeUndefined();
    expect(loaded.ui.secondarySetupOwnershipMigrationAdopted).toBe(true);
    expect(activeSlotSetupProblem(loaded)).toBeNull();
    const onDisk = JSON.parse(await fs.readFile(path.join(directory, 'config.json'), 'utf8'));
    expect(onDisk.ui.slots[2].setupProfileId).toBeUndefined();
    expect((await loadConfig()).ui.slots![2].setupProfileId).toBeUndefined();
  });

  it('rejects two active slots sharing a Setup identity even with empty tunnel IDs', () => {
    const config = defaultConfig();
    config.ui.slots![1].setupProfileId = 'default';
    config.ui.slots![2] = { ...config.ui.slots![2], enabled: true, setupProfileId: 'default' };
    expect(activeSlotSetupProblem(config)).toBe('An enabled slot has no valid Setup profile');
  });

  it.each([
    ['truncated JSON', '{"version":1,"state":"prepared","previousSlots":'],
    ['unknown version', JSON.stringify({ version: 99, state: 'committed' })],
    ['invalid prepared shape', JSON.stringify({ version: 1, state: 'prepared', previousSlots: {} })],
    ['invalid committed shape', JSON.stringify({ version: 1, state: 'committed', previousSlots: { 1: {} } })]
  ])('keeps valid config.json and later unrelated saves when journal has %s', async (_case, broken) => {
    const configPath = path.join(directory, 'config.json');
    const journalPath = path.join(directory, 'slots-setup-migration.json');
    const valid = migrateSlotSetupProfile(defaultConfig());
    valid.ui.theme = 'light';
    valid.ui.slots![1].profileId = 'browser-kept';
    valid.roots = [{ name: 'retained-root', path: '/workspace/retained' }];
    const before = JSON.stringify(valid);
    await fs.writeFile(configPath, before, 'utf8');
    await fs.writeFile(journalPath, broken, 'utf8');
    try {
      const loaded = await loadConfig();
      expect(loaded).toMatchObject({
        roots: valid.roots, ui: { theme: 'light', slots: {
          1: { profileId: 'browser-kept', setupProfileId: 'default' }
        } }
      });
      expect(settingsRecovered()).toBe(false);
      expect(await fs.readFile(configPath, 'utf8')).toBe(before);
      expect(await fs.readFile(journalPath, 'utf8')).toBe(broken);
      const saved = await saveConfig({ ...loaded, ui: { ...loaded.ui, sounds: true } });
      expect(saved.roots).toEqual(valid.roots);
      expect(saved.ui.slots![1].profileId).toBe('browser-kept');
      expect((await loadConfig()).ui.sounds).toBe(true);
      expect(await fs.readFile(journalPath, 'utf8')).toBe(broken);
      expect(settingsRecovered()).toBe(false);
      expect((await fs.readdir(directory)).filter(name => name.startsWith('config.json.unreadable-')))
        .toEqual([]);
    } finally {
      await fs.rm(journalPath, { force: true });
    }
  });

  it('defers first migration on corrupt journal instead of overwriting valid pre-migration settings', async () => {
    const configPath = path.join(directory, 'config.json');
    const journalPath = path.join(directory, 'slots-setup-migration.json');
    const valid = defaultConfig();
    valid.ui.slots![1].label = 'Preserved original';
    const before = JSON.stringify(valid);
    await fs.writeFile(configPath, before, 'utf8');
    await fs.writeFile(journalPath, '{corrupt', 'utf8');
    try {
      for (let restart = 0; restart < 2; restart++) {
        const loaded = await loadConfig();
        expect(loaded.ui.slots![1].setupProfileId).toBeUndefined();
        expect(loaded.ui.slots![1].label).toBe('Preserved original');
        expect(settingsRecovered()).toBe(false);
        expect(await fs.readFile(configPath, 'utf8')).toBe(before);
      }
    } finally {
      await fs.rm(journalPath, { force: true });
    }
    // Once the corrupt journal is removed, ordinary migration may resume.
    const adopted = await loadConfig();
    expect(adopted.ui.slots![1].setupProfileId).toBe('default');
  });

  it('recovers when crash occurs after prepared but before config.json is changed', async () => {
    const configPath = path.join(directory, 'config.json');
    const journalPath = path.join(directory, 'slots-setup-migration.json');
    const valid = defaultConfig();
    valid.ui.slots![1].label = 'Before prepared';
    await fs.writeFile(configPath, JSON.stringify(valid), 'utf8');
    await fs.writeFile(journalPath, JSON.stringify({
      version: SLOT_SETUP_MIGRATION_VERSION, state: 'prepared', previousSlots: valid.ui.slots
    }), 'utf8');
    const recovered = await loadConfig();
    expect(recovered.ui.slots![1]).toMatchObject({ label: 'Before prepared' });
    expect(recovered.ui.slots![1].setupProfileId).toBeUndefined();
    expect(settingsRecovered()).toBe(false);
    await expect(fs.stat(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await loadConfig()).ui.slots![1].setupProfileId).toBe('default');
  });

  it('keeps the committed Setup binding after a crash immediately after commit', async () => {
    const configPath = path.join(directory, 'config.json');
    const journalPath = path.join(directory, 'slots-setup-migration.json');
    const adopted = migrateSlotSetupProfile(defaultConfig());
    adopted.ui.slots![1].label = 'Committed before restart';
    const before = JSON.stringify(adopted);
    const committed = JSON.stringify({ version: SLOT_SETUP_MIGRATION_VERSION, state: 'committed' });
    await fs.writeFile(configPath, before, 'utf8');
    await fs.writeFile(journalPath, committed, 'utf8');
    for (let restart = 0; restart < 2; restart++) {
      const loaded = await loadConfig();
      expect(loaded.ui.slots![1]).toMatchObject({
        label: 'Committed before restart', setupProfileId: 'default'
      });
      expect(await fs.readFile(configPath, 'utf8')).toBe(before);
      expect(await fs.readFile(journalPath, 'utf8')).toBe(committed);
      expect(settingsRecovered()).toBe(false);
    }
  });

  it('uses conservative recovery only when config.json itself is unreadable', async () => {
    const configPath = path.join(directory, 'config.json');
    const journalPath = path.join(directory, 'slots-setup-migration.json');
    await fs.writeFile(configPath, '{damaged config', 'utf8');
    await fs.writeFile(journalPath, JSON.stringify({
      version: SLOT_SETUP_MIGRATION_VERSION, state: 'committed'
    }), 'utf8');
    try {
      const loaded = await loadConfig();
      expect(loaded.readOnly).toBe(true);
      expect(settingsRecovered()).toBe(true);
      expect(await fs.readFile(configPath, 'utf8')).toBe('{damaged config');
    } finally {
      await fs.rm(journalPath, { force: true });
      await saveConfig(defaultConfig());
      for (const name of await fs.readdir(directory)) {
        if (name.startsWith('config.json.unreadable-')) {
          await fs.rm(path.join(directory, name), { force: true });
        }
      }
    }
  });

  it('legacy selector never retargets another slot', () => {
    const config = migrateSlotSetupProfile(defaultConfig());
    config.ui.slots![2] = { ...config.ui.slots![2], enabled: true, setupProfileId: 'account-b' };
    config.setupProfiles = [{ id: 'account-b', name: 'B', tunnelId: 'id-b',
      desktopTunnelId: '', pluginsTunnelId: '' }];
    config.tunnel.profileId = 'account-c';
    const selected = bindLegacySetupToSlotOne(config);
    expect(selected.ui.slots![1].setupProfileId).toBe('account-c');
    expect(selected.ui.slots![2].setupProfileId).toBe('account-b');
  });

  it('rejects duplicate tunnel IDs only across active slots', () => {
    const config = migrateSlotSetupProfile(defaultConfig());
    config.tunnel.tunnelId = 'same';
    config.setupProfiles = [{ id: 'account-b', name: 'B', tunnelId: 'same',
      desktopTunnelId: '', pluginsTunnelId: '' }];
    config.ui.slots![2] = { ...config.ui.slots![2], setupProfileId: 'account-b', enabled: false };
    expect(activeSlotSetupProblem(config)).toBeNull();
    config.ui.slots![2].enabled = true;
    expect(activeSlotSetupProblem(config)).toMatch(/unique across active slots/);
    config.setupProfiles[0]!.tunnelId = 'unique';
    expect(activeSlotSetupProblem(config)).toBeNull();
    config.ui.slots![3].enabled = true;
    expect(activeSlotSetupProblem(config)).toMatch(/no valid Setup profile/);
  });

  it('F5-11 refuses repeated Core/Plugins IDs within the same enabled Slot 2 before publication', () => {
    const config = migrateSlotSetupProfile(defaultConfig());
    config.tunnel.tunnelId = 'primary-core';
    config.setupProfiles = [{ id: 'account-b', name: 'B',
      tunnelId: 'tunnel_' + 'f'.repeat(32),
      desktopTunnelId: '', pluginsTunnelId: 'tunnel_' + 'f'.repeat(32) }];
    config.ui.slots![2] = { ...config.ui.slots![2], setupProfileId: 'account-b', enabled: true };
    expect(activeSlotSetupProblem(config)).toMatch(/unique across active slots/);
    config.setupProfiles[0]!.pluginsTunnelId = 'tunnel_' + 'a'.repeat(32);
    expect(activeSlotSetupProblem(config)).toBeNull();
  });

  it('rejects duplicate active slot tunnels before persisting', async () => {
    const config = migrateSlotSetupProfile(defaultConfig());
    await saveConfig(config);
    const before = await fs.readFile(path.join(directory, 'config.json'), 'utf8');
    const invalid = structuredClone(config);
    invalid.tunnel.tunnelId = 'duplicate';
    invalid.setupProfiles = [{ id: 'b', name: 'B', tunnelId: 'duplicate',
      desktopTunnelId: '', pluginsTunnelId: '' }];
    invalid.ui.slots![2] = { ...invalid.ui.slots![2], enabled: true, setupProfileId: 'b' };
    await expect(saveConfig(invalid)).rejects.toThrow('unique across active slots');
    expect(await fs.readFile(path.join(directory, 'config.json'), 'utf8')).toBe(before);
  });
});
