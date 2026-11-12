import type { BrowserWindow } from 'electron';
import { z } from 'zod';
import { registerMarkspanelProtectedIpc, requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { getProjectTaskPoolState, configureProjectTaskPool, disableProjectTaskPool } from './project-task-pool-loop.js';

const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status'), projectId: z.string().uuid() }).strict(),
  z.object({ action: z.literal('set'), projectId: z.string().uuid(), enabled: z.boolean(), intervalMinutes: z.union([z.literal(5), z.literal(10)]) }).strict()
]);

/** Project-scoped controller; the main owner rechecks the CEO-confirmed COO binding. */
export function registerProjectTaskPoolIpc(getWindow: () => BrowserWindow | null): void {
  registerMarkspanelProtectedIpc('projectTaskPoolLoop:request', async (event, raw: unknown) => {
    const window = getWindow();
    const assertAuthorized = (): void => {
      requireMarkspanelAccess();
      if (!window || getWindow() !== window || window.isDestroyed() ||
          event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
        throw new Error('Window not authorized');
    };
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, error: 'Invalid task pool request' };
    try {
      assertAuthorized();
      const { projectId } = parsed.data;
      if (parsed.data.action === 'status') {
        const data = await getProjectTaskPoolState(projectId);
        assertAuthorized();
        return { ok: true, data };
      }
      const data = parsed.data.enabled
        ? await configureProjectTaskPool(projectId, parsed.data.intervalMinutes, Date.now(), assertAuthorized)
        : await disableProjectTaskPool(projectId, Date.now(), assertAuthorized);
      assertAuthorized();
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 200) : 'Task pool check unavailable' };
    }
  });
}
