import { beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  config: null as any,
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>(),
  write: vi.fn(),
  revoke: vi.fn(),
  afterCommit: vi.fn(async () => undefined),
  epoch: 4
}));

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn(async () => ({ response: 1 })) } }));
vi.mock('../src/main/config.js', () => ({ getConfig: () => fixture.config, updateConfig: vi.fn() }));
vi.mock('../src/main/setup-profiles.js', () => ({
  addSetupProfile: vi.fn(), removeSetupProfile: vi.fn(), switchSetupProfile: vi.fn()
}));
vi.mock('../src/main/secrets.js', () => ({
  setSecretWithFence: fixture.write,
  isEncryptionAvailable: vi.fn(async () => true)
}));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({
  registerMarkspanelProtectedIpc: (channel: string, handler: (event: unknown, payload: unknown) => Promise<unknown>) =>
    fixture.handlers.set(channel, handler),
  requireMarkspanelAccess: vi.fn()
}));
vi.mock('../src/main/marks-vault-approval.js', () => ({ revokeSlotVaultGrants: fixture.revoke }));
vi.mock('../src/main/markspanel-auth.js', () => ({ markspanelAdmissionEpoch: () => fixture.epoch }));
vi.mock('../src/main/main-texts.js', () => ({ mainText: (value: string) => value }));
vi.mock('../src/main/plugins/manager.js', () => ({ pluginManager: { snapshot: () => ({ plugins: [] }) } }));

const { registerSlotVaultConsent } = await import('../src/main/slot-vault-consent.js');

function setup() {
  const frame = {};
  const webContents = { mainFrame: frame };
  const window = { isDestroyed: () => false, webContents };
  const event = { sender: webContents, senderFrame: frame };
  registerSlotVaultConsent(() => window as never, async () => ({}), async () => undefined, fixture.afterCommit);
  return event;
}

beforeEach(() => {
  fixture.config = {
    tunnel: { profileId: 'primary' },
    setupProfiles: [{ id: 'secondary', name: 'Secondary' }],
    ui: { slots: {
      1: { slot: 1, enabled: true, setupProfileId: 'primary' },
      2: { slot: 2, enabled: true, setupProfileId: 'secondary', mcpPort: undefined },
      3: { slot: 3, enabled: false }
    } }
  };
  fixture.handlers.clear();
  fixture.write.mockReset();
  fixture.revoke.mockReset();
  fixture.afterCommit.mockReset().mockResolvedValue(undefined);
  fixture.epoch = 4;
});

it('keeps a Slot 2 key save valid when Connect persists its runtime listener port', async () => {
  const saved: Array<[string, string]> = [];
  fixture.write.mockImplementation(async (ref: string, value: string, assertCurrent: () => void) => {
    assertCurrent();
    // The concurrent connection lifecycle may assign its dedicated port in config.
    fixture.config.ui.slots[2].mcpPort = 49_760;
    assertCurrent();
    saved.push([ref, value]);
  });
  const event = setup();

  const result = await fixture.handlers.get('slots:setupKey:trusted-click')!(event,
    { slot: 2, profileId: 'secondary', value: 'synthetic-slot-key' }) as any;

  expect(result).toMatchObject({ ok: true, data: { slot: 2, profileId: 'secondary', saved: true } });
  expect(saved).toEqual([['slots/2/profiles/secondary/setup/openai-api-key', 'synthetic-slot-key']]);
  expect(fixture.afterCommit).toHaveBeenCalledExactlyOnceWith(2);
});

it('refuses the fenced save if the slot changes credential owner during encryption', async () => {
  let persisted = false;
  fixture.write.mockImplementation(async (_ref: string, _value: string, assertCurrent: () => void) => {
    assertCurrent();
    fixture.config.ui.slots[2].setupProfileId = 'different-owner';
    assertCurrent();
    persisted = true;
  });
  const event = setup();

  const result = await fixture.handlers.get('slots:setupKey:trusted-click')!(event,
    { slot: 2, profileId: 'secondary', value: 'synthetic-slot-key' }) as any;

  expect(result).toMatchObject({ ok: false, error: 'Slot settings could not be saved.' });
  expect(persisted).toBe(false);
  expect(fixture.afterCommit).not.toHaveBeenCalled();
});
