import { ipcMain, type BrowserWindow } from 'electron';
import { z } from 'zod';
import { clusterIdentityView, updateClusterIdentity } from './cluster.js';

/** Main-frame only; C1 exposes local identity and no enrollment/remote cluster operation. */
export function registerClusterIpc(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle('cluster:request', async (event, raw: unknown) => {
    const window = getWindow();
    if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      return { ok: false, error: 'Unauthorized window' };
    try {
      const request = z.object({
        action: z.enum(['view', 'update']),
        payload: z.object({ nickname: z.string().max(80).optional() }).strict().optional()
      }).strict().parse(raw);
      if (request.action === 'view') return { ok: true, data: await clusterIdentityView() };
      if (!request.payload || request.payload.nickname === undefined)
        throw new Error('Explicit identity update required');
      return { ok: true, data: await updateClusterIdentity(request.payload) };
    } catch {
      return { ok: false, error: 'Cluster identity operation unavailable or invalid' };
    }
  });
}
