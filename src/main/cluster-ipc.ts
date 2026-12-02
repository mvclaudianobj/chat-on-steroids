import { ipcMain, type BrowserWindow } from 'electron';
import { z } from 'zod';
import { clusterCapacity, clusterIdentityView, updateClusterIdentity } from './cluster.js';

/** Main-frame only; credentials remain in main and capacity is read-only. */
export function registerClusterIpc(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle('cluster:request', async (event, raw: unknown) => {
    const window = getWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      return { ok: false, error: 'Unauthorized window' };
    try {
      const request = z.object({
        action: z.enum(['view', 'update', 'capacity']),
        payload: z.object({ nickname: z.string().max(80).optional(), enabled: z.boolean().optional(), shareDefaultAccount: z.boolean().optional() }).strict().optional()
      }).strict().parse(raw);
      if (request.action === 'view') return { ok: true, data: await clusterIdentityView() };
      if (request.action === 'capacity') return { ok: true, data: await clusterCapacity() };
      if (!request.payload || Object.keys(request.payload).length === 0)
        throw new Error('Explicit identity update required');
      return { ok: true, data: await updateClusterIdentity(request.payload) };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = message === 'Default Marks account is unavailable' ? 'default-account-unavailable'
        : message === 'Cluster capacity unavailable' ? 'capacity-unavailable'
          : 'cluster-operation-unavailable';
      return { ok: false, error: code };
    }
  });
}
