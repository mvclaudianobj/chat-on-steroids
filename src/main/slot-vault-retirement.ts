/** Durable F3 cleanup: a pending slot stays fail-closed across restart. */
import { getConfig, updateConfig } from './config.js';
import { revokeSlotVaultGrants } from './marks-vault-approval.js';
import { pluginManager } from './plugins/manager.js';
import { clearSlotSecretsWithFence } from './secrets.js';
import { logWarn } from './logger.js';

export async function retireSlotVault(slot: 2 | 3, assertCurrent: () => void): Promise<void> {
  assertCurrent();
  revokeSlotVaultGrants(slot);
  await pluginManager.retireSlotData(slot);
  assertCurrent();
  await clearSlotSecretsWithFence(slot, assertCurrent);
}

/** Called after plugin storage initializes, before the MCP bridge can accept work.
 * Failure retains vaultResetPending for a later retry instead of re-enabling data. */
export async function reconcilePendingSlotVaultRetirements(): Promise<void> {
  for (const slot of [2, 3] as const) {
    const pending = getConfig().ui.slots?.[slot];
    if (!pending?.vaultResetPending) continue;
    const assertCurrent = () => {
      const current = getConfig().ui.slots?.[slot];
      if (!current?.vaultResetPending || current.enabled === true)
        throw new Error('Pending slot vault retirement cannot be reconciled');
    };
    try {
      await retireSlotVault(slot, assertCurrent);
      await updateConfig(config => {
        const latest = config.ui.slots?.[slot];
        if (!latest?.vaultResetPending || latest.enabled === true)
          throw new Error('Pending slot vault retirement changed during reconciliation');
        return { ...config, ui: { ...config.ui, slots: {
          ...config.ui.slots!, [slot]: { ...latest, vaultResetPending: false }
        } } };
      });
    } catch {
      logWarn(`Slot ${slot} vault retirement could not finish; the slot remains locked for retry`);
    }
  }
}
