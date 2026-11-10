import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { markspanelAccessBlocked } from './markspanel-auth.js';

/**
 * IPC registration for every renderer-facing protected module. The ordinary
 * `ipc.ts` helper must not be the only admission fence: modules register their
 * own channels (WhatsApp, Company, CLI, Vault, remote hosts, Brain, etc.).
 * Login-window channels deliberately use their own isolated auth handlers.
 */
const pending = new Set<Promise<unknown>>();
const DENIED = 'MarksPanel authentication unavailable; protected actions blocked';

export function requireMarkspanelAccess(): void {
  if (markspanelAccessBlocked()) throw new Error(DENIED);
}

export function registerMarkspanelProtectedIpc(
  channel: string,
  handler: (event: IpcMainInvokeEvent, payload: any) => unknown
): void {
  ipcMain.handle(channel, (event, payload: unknown) => {
    if (markspanelAccessBlocked()) return { ok: false, error: DENIED };
    const operation = Promise.resolve().then(async () => {
      if (markspanelAccessBlocked()) return { ok: false, error: DENIED };
      const result = await handler(event, payload);
      // Never acknowledge success for work admitted under a now-revoked proof.
      // External effects may already have committed; callers must reconcile them.
      if (markspanelAccessBlocked()) return { ok: false, error: DENIED };
      return result;
    });
    pending.add(operation);
    void operation.then(() => { pending.delete(operation); }, () => { pending.delete(operation); });
    return operation;
  });
}

/** A quiesced recovery must await all IPC operations admitted before 503/401. */
export async function drainMarkspanelProtectedIpc(): Promise<void> {
  while (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
}
