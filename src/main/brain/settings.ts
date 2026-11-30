/** Chat Marks: durable Brain settings; automatic capture requires a verified load. */
import { brainSettingsSchema, type BrainSettings } from '../../shared/brain.js';
import { readDurable, writeDurableNow } from '../durable.js';
import { logInfo } from '../logger.js';

let settings: BrainSettings = brainSettingsSchema.parse({});
let settingsRead = false;
let writes: Promise<unknown> = Promise.resolve();
const listeners = new Set<(settings: BrainSettings, previous: BrainSettings) => void | Promise<void>>();
export function initBrainSettings(_userData: string): void {
  settings = brainSettingsSchema.parse({});
  settingsRead = false;
  writes = Promise.resolve();
}
/** Read after durable.init, before exposing models or interactive settings. */
export async function loadBrainSettings(): Promise<BrainSettings> {
  // Invalidate earlier authority before async I/O. An unreadable persisted
  // opt-out must not fall back to the default-enabled capture.
  settingsRead = false;
  const loaded = await readDurable<unknown>('marks-brain-settings', { strict: true });
  const parsed = brainSettingsSchema.parse(loaded ?? {});
  settings = parsed;
  settingsRead = true;
  return getBrainSettings();
}
export function getBrainSettings(): BrainSettings {
  return { ...settings, autoCapture: settingsRead && settings.autoCapture,
    claudeMemEnabled: settingsRead && settings.claudeMemEnabled,
    claudeMemCliHooksInstalled: settingsRead && settings.claudeMemCliHooksInstalled };
}
export function onBrainSettingsChanged(listener: (settings: BrainSettings, previous: BrainSettings) => void | Promise<void>): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
/**
 * Zod 4 fills defaults inside `.partial()`, so a parsed patch would reset every omitted setting.
 * Only the keys the caller actually sent are merged; providers merge one level deeper.
 */
function mergePatch(current: BrainSettings, input: unknown): BrainSettings {
  const parsed = brainSettingsSchema.partial().strict().parse(input) as Partial<BrainSettings>;
  const raw = input as Record<string, unknown>;
  const next: Record<string, unknown> = { ...current };
  for (const key of Object.keys(raw)) {
    if (key === 'claudeMemObserver') {
      const value = parsed.claudeMemObserver as Record<string, unknown>;
      const sent = raw.claudeMemObserver as Record<string, unknown> | undefined;
      next.claudeMemObserver = { ...current.claudeMemObserver, ...Object.fromEntries(Object.keys(sent ?? {}).map(field => [field, value[field]])) };
      continue;
    }
    if (key !== 'providers') { next[key] = (parsed as Record<string, unknown>)[key]; continue; }
    const sent = raw.providers as Record<string, Record<string, unknown>>;
    const providers: Record<string, unknown> = { ...current.providers };
    for (const id of Object.keys(sent ?? {})) {
      const value = (parsed.providers as Record<string, Record<string, unknown>>)[id]!;
      providers[id] = { ...(current.providers as Record<string, Record<string, unknown>>)[id], ...Object.fromEntries(Object.keys(sent[id] ?? {}).map(field => [field, value[field]])) };
    }
    next.providers = providers;
  }
  return brainSettingsSchema.parse(next);
}
export async function setBrainSettings(input: unknown): Promise<BrainSettings> {
  if (!settingsRead) throw new Error('Brain settings unavailable: complete a valid settings read first');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid Brain settings');
  const raw = input as Record<string, unknown>;
  const result = writes.then(async () => {
    const previous = settings;
    if (Object.hasOwn(raw, 'claudeMemCliHooksInstalled')) throw new Error('CLI hook state is managed by its integration owner');
    const next = mergePatch(settings, input);
    await writeDurableNow('marks-brain-settings', next);
    settings = next;
    logInfo(`brain: settings changed (${Object.keys(raw).join(', ')})`);
    for (const listener of listeners) {
      try { await listener(getBrainSettings(), previous); }
      catch { logInfo('brain: settings owner will reconcile on next startup'); }
    }
    if (next.chatgptTools !== previous.chatgptTools) {
      const { refreshPluginPublication } = await import('../connection.js');
      refreshPluginPublication('core');
    }
    return getBrainSettings();
  });
  writes = result.catch(() => undefined);
  return result;
}
