import { beforeEach, expect, it, vi } from 'vitest';

const f3 = vi.hoisted(() => ({
  config: { ui: { slots: {
    1: { slot: 1, enabled: true },
    2: { slot: 2, enabled: false, vaultResetPending: true },
    3: { slot: 3, enabled: false, vaultResetPending: false }
  } } } as unknown,
  revoke: vi.fn(), retire: vi.fn(), clear: vi.fn(), warn: vi.fn()
}));

vi.mock('../src/main/config.js', () => ({
  getConfig: () => f3.config,
  updateConfig: async (fn: (latest: unknown) => unknown) => {
    f3.config = await fn(f3.config);
    return f3.config;
  }
}));
vi.mock('../src/main/marks-vault-approval.js', () => ({
  revokeSlotVaultGrants: f3.revoke
}));
vi.mock('../src/main/plugins/manager.js', () => ({
  pluginManager: { retireSlotData: f3.retire }
}));
vi.mock('../src/main/secrets.js', () => ({
  clearSlotSecretsWithFence: f3.clear
}));
vi.mock('../src/main/logger.js', () => ({
  logWarn: f3.warn
}));

beforeEach(() => {
  f3.config = { ui: { slots: {
    1: { slot: 1, enabled: true },
    2: { slot: 2, enabled: false, vaultResetPending: true },
    3: { slot: 3, enabled: false, vaultResetPending: false }
  } } };
  f3.revoke.mockReset();
  f3.retire.mockReset().mockResolvedValue(undefined);
  f3.clear.mockReset().mockResolvedValue(undefined);
  f3.warn.mockReset();
});

it('F3: startup retries a pending slot retirement, fencing plugin data before encrypted secrets', async () => {
  const { reconcilePendingSlotVaultRetirements } = await import('../src/main/slot-vault-retirement.js');
  await reconcilePendingSlotVaultRetirements();
  expect(f3.revoke).toHaveBeenCalledExactlyOnceWith(2);
  expect(f3.retire).toHaveBeenCalledExactlyOnceWith(2);
  expect(f3.clear).toHaveBeenCalledTimes(1);
  expect((f3.config as {ui:{slots:Record<number,{vaultResetPending?:boolean}>}}).ui.slots[2]!.vaultResetPending)
    .toBe(false);
  expect((f3.config as {ui:{slots:Record<number,{vaultResetPending?:boolean}>}}).ui.slots[3]!.vaultResetPending)
    .toBe(false);
});

it('F3: a failed plugin cleanup retains pending marker and cannot erase credentials', async () => {
  const { reconcilePendingSlotVaultRetirements } = await import('../src/main/slot-vault-retirement.js');
  f3.retire.mockRejectedValueOnce(new Error('synthetic locked plugin directory'));
  await reconcilePendingSlotVaultRetirements();
  expect(f3.clear).not.toHaveBeenCalled();
  expect((f3.config as {ui:{slots:Record<number,{vaultResetPending?:boolean}>}}).ui.slots[2]!.vaultResetPending)
    .toBe(true);
  expect(f3.warn).toHaveBeenCalledTimes(1);
});
