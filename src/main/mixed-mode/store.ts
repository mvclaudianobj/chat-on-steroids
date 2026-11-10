import { readDurable, writeDurableNow } from '../durable.js';
import { MIXED_MODE_STATE, mixedStoreSchema, type MixedModeChat } from '../../shared/mixed-mode.js';

let cache: Record<string, MixedModeChat> | null = null;
let writes: Promise<void> = Promise.resolve();
async function read(): Promise<Record<string, MixedModeChat>> {
  if (cache) return cache;
  const raw = await readDurable<unknown>(MIXED_MODE_STATE, { strict: true });
  if (raw === null) return cache = {};
  const parsed = mixedStoreSchema.safeParse(raw);
  if (!parsed.success) throw new Error('Mixed mode state is unreadable');
  return cache = parsed.data;
}
export async function getMixedMode(sessionId: string): Promise<MixedModeChat | null> {
  return (await read())[sessionId] ?? null;
}
export function setMixedMode(sessionId: string, value: MixedModeChat | null): Promise<void> {
  const operation = writes.then(async () => {
    const current = await read();
    const next = { ...current };
    if (value === null) delete next[sessionId];
    else next[sessionId] = value;
    const clean = mixedStoreSchema.parse(next);
    await writeDurableNow(MIXED_MODE_STATE, clean);
    cache = clean;
  });
  writes = operation.catch(() => undefined);
  return operation;
}
export function resetMixedModeForTests(): void { cache = null; writes = Promise.resolve(); }
