import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultConfig, getSlotConfig, initConfigPath, loadConfig, saveConfig } from '../src/main/config.js';
import {
  createSession, getSession, initSessionStore, resetSessionStoreForTests,
  setSessionOrigin, slotOfSession
} from '../src/main/session/store.js';
import { CHAT_SLOTS } from '../src/shared/slots.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir: string;
beforeAll(async () => {
  dir = await makeTempDir('marks-slots-store-');
  initConfigPath(dir);
  initSessionStore(dir);
});
afterAll(async () => {
  resetSessionStoreForTests();
  await removeTempDir(dir);
});

describe('three local slots contract and migration', () => {
  it('creates three independent defaults without profile or account inference', () => {
    const slots = defaultConfig().ui.slots!;
    expect(CHAT_SLOTS).toEqual([1, 2, 3]);
    expect(Object.keys(slots)).toEqual(['1', '2', '3']);
    expect(slots[1].slot).toBe(1);
    expect(slots[1].closeIdleTabsMinutes).toBe(5);
    expect(slots[2]).toMatchObject({ slot: 2, browser: 'chrome', tabsToKeepOpen: null });
    expect(slots[3]).toMatchObject({ slot: 3, browser: 'chrome', tabsToKeepOpen: null });
    expect(slots[2].closeIdleTabsMinutes).toBe(5);
    expect(slots[3].closeIdleTabsMinutes).toBe(5);
    expect(slots[2]).not.toHaveProperty('profileId');
    expect(slots[3]).not.toHaveProperty('profileId');
  });

  it('uses five minutes when idle-close settings are absent and preserves an explicit delay', async () => {
    const legacy = defaultConfig();
    delete legacy.ui.slots;
    delete legacy.ui.closeIdleTabsMinutes;
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(legacy));
    expect((await loadConfig()).ui.slots![1].closeIdleTabsMinutes).toBe(5);

    const chosen = defaultConfig();
    chosen.ui.closeIdleTabsMinutes = 30;
    chosen.ui.slots![1].closeIdleTabsMinutes = 30;
    chosen.ui.slots![2].closeIdleTabsMinutes = 30;
    await saveConfig(chosen);
    const reloaded = await loadConfig();
    expect(reloaded.ui.slots![1].closeIdleTabsMinutes).toBe(30);
    expect(reloaded.ui.slots![2].closeIdleTabsMinutes).toBe(30);
  });

  it('migrates a legacy config exactly into slot 1 without copying browser identity to 2/3', async () => {
    const legacy = defaultConfig();
    delete legacy.ui.slots;
    legacy.ui.chatBrowser = 'edge';
    legacy.ui.tabsToKeepOpen = 11;
    legacy.ui.closeIdleTabsMinutes = null;
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(legacy));
    const loaded = await loadConfig();
    expect(loaded.ui.slots![1]).toMatchObject({
      slot: 1, browser: 'edge', tabsToKeepOpen: 11, closeIdleTabsMinutes: null
    });
    expect(loaded.ui.slots![2].browser).toBe('chrome');
    expect(loaded.ui.slots![3].browser).toBe('chrome');
    expect(loaded.ui.slots![2]).not.toHaveProperty('profileId');
    expect(loaded.ui.slots![3]).not.toHaveProperty('profileId');
    const migratedFile = JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8'));
    expect(migratedFile.ui.slots[1].browser).toBe('edge');
    const saved = await saveConfig(loaded);
    expect((await loadConfig()).ui.slots).toEqual(saved.ui.slots);
    expect(getSlotConfig(1).browser).toBe('edge');
    expect(getSlotConfig(1)).not.toBe(saved.ui.slots![1]);
  });

  it('salvages damaged slot fields separately and preserves valid legacy choices on slot 1', async () => {
    const saved = defaultConfig();
    saved.ui.chatBrowser = 'brave';
    saved.ui.tabsToKeepOpen = 17;
    saved.ui.closeIdleTabsMinutes = 42;
    const broken: any = structuredClone(saved);
    broken.ui.slots = {
      1: { slot: 3, browser: 'broken', label: '', tabsToKeepOpen: -1,
        closeIdleTabsMinutes: false, historyReadBudgetPerMinute: 0, profileId: '../bad' },
      2: { ...saved.ui.slots![2], profileId: 'profile-two', label: 'Dev' },
      3: { ...saved.ui.slots![3], tabsToKeepOpen: 5, historyReadBudgetPerMinute: 13 }
    };
    await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(broken));
    const loaded = await loadConfig();
    expect(loaded.ui.slots![1]).toMatchObject({
      slot: 1, browser: 'brave', tabsToKeepOpen: 17, closeIdleTabsMinutes: 42,
      historyReadBudgetPerMinute: 6
    });
    expect(loaded.ui.slots![1]).not.toHaveProperty('profileId');
    expect(loaded.ui.slots![2]).toMatchObject({ slot: 2, label: 'Dev', profileId: 'profile-two' });
    expect(loaded.ui.slots![3]).toMatchObject({ slot: 3, tabsToKeepOpen: 5, historyReadBudgetPerMinute: 13 });
  });

  it('strictly rejects invalid slot updates without changing persisted config', async () => {
    const valid = await saveConfig(defaultConfig());
    const before = await fs.readFile(path.join(dir, 'config.json'), 'utf8');
    for (const invalid of [0, 121, 1.5, -2, '5']) {
      const candidate = structuredClone(valid) as any;
      candidate.ui.slots[2].historyReadBudgetPerMinute = invalid;
      await expect(saveConfig(candidate)).rejects.toThrow();
      expect(await fs.readFile(path.join(dir, 'config.json'), 'utf8')).toBe(before);
    }
    const unexpected = structuredClone(valid) as any;
    unexpected.ui.slots[3].cookie = 'not allowed';
    await expect(saveConfig(unexpected)).rejects.toThrow();
  });

  it('retains legacy browser control edits as slot-1 changes during transition', async () => {
    const first = await saveConfig(defaultConfig());
    const changed = await saveConfig({ ...first, ui: { ...first.ui, chatBrowser: 'firefox' } });
    expect(changed.ui.chatBrowser).toBe('firefox');
    expect(changed.ui.slots![1].browser).toBe('firefox');
    expect(changed.ui.slots![2].browser).toBe('chrome');
  });
});

describe('durable local session slot', () => {
  it('defaults old and new local sessions to slot 1, and does not invent a missing owner', async () => {
    const root = await createSession({ title: 'new slot session', conversationId: 'slot-new-conversation' });
    expect(root.slot).toBe(1);
    expect(await slotOfSession(root.id)).toBe(1);
    expect(await slotOfSession('missing-slot-session')).toBeNull();
    const meta = path.join(dir, 'sessions', root.id, 'meta.json');
    const data = JSON.parse(await fs.readFile(meta, 'utf8'));
    delete data.slot;
    await fs.writeFile(meta, JSON.stringify(data));
    resetSessionStoreForTests();
    initSessionStore(dir);
    expect((await getSession(root.id))?.slot).toBe(1);
  });

  it('inherits its source session slot for worker, helper and resumed sessions', async () => {
    const owner = await createSession({ title: 'owner' });
    const meta = path.join(dir, 'sessions', owner.id, 'meta.json');
    const stored = JSON.parse(await fs.readFile(meta, 'utf8'));
    stored.slot = 2;
    await fs.writeFile(meta, JSON.stringify(stored));
    resetSessionStoreForTests();
    initSessionStore(dir);
    expect(await slotOfSession(owner.id)).toBe(2);
    const worker = await createSession({
      title: 'worker',
      origin: { kind: 'worker', fromSessionId: owner.id, agentId: 'worker-1', task: 'audit' }
    });
    const resumed = await createSession({
      title: 'resume',
      origin: { kind: 'resume', fromSessionId: owner.id, agentId: null, task: '' }
    });
    expect(worker.slot).toBe(2);
    expect(resumed.slot).toBe(2);
    const late = await createSession({ title: 'late origin' });
    await setSessionOrigin(late.id, { kind: 'helper', fromSessionId: owner.id, agentId: 'helper-1', task: 'review' }, 'review');
    expect(await slotOfSession(late.id)).toBe(2);
  });
});
