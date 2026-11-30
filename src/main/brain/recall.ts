/**
 * Chat Marks H1b: combined recall (TypeScript rewrite of the fork's hybrid.ts) and remote sync.
 * Local memories always; enabled remote providers only while "remote recall" is on, because the
 * query text then leaves the machine. Results are merged, de-duplicated by remote id or content
 * hash, budgeted and labelled with their source. Each provider has its own timeout and error.
 */
import { createHash } from 'node:crypto';
import { BRAIN_PROVIDER_IDS, type BrainMemory, type BrainProviderId, type BrainProviderStatus, type BrainRecallItem, type BrainRecallResult, type BrainSettings } from '../../shared/brain.js';
import { logInfo, logWarn } from '../logger.js';
import { redactSecretText } from '../redaction.js';
import { redactVaultText } from '../marks-vault-redaction.js';
import { brainAckClaudeMemSaved, brainAckClaudeMemSavedDelete, brainGetClaudeMemSavedLink, brainListClaudeMemSavedDeletes,
  brainListClaudeMemSavedPending, brainQueueClaudeMemSaved, brainDropClaudeMemSavedPending, brainRemoveClaudeMemSavedLinks, brainSearch, brainSetRemote, brainStatus } from './store.js';
import { getBrainSettings } from './settings.js';
import { getSession } from '../session/store.js';
import { errorText, ProviderError, type RemoteHit } from './providers/http.js';
import { listVault, vaultStatus } from '../marks-vault.js';
import { aiMemoryRecall, aiMemorySave, aiMemoryStatus } from './providers/ai-memory.js';
import { OPENVIKING_START_HINT, openVikingRecall, openVikingStatus } from './providers/openviking.js';
import { marksApiDelete, marksApiHealth, marksApiRecall, marksApiSave } from './providers/marks-remote.js';
import type { ClaudeMemClient } from './claude-mem-client.js';

export const PROVIDER_LABELS: Record<BrainProviderId | 'local', string> = { local: 'Local', aiMemory: 'ai-memory', openviking: 'OpenViking', marksApi: 'Marks API' };
const clean = (text: string) => redactVaultText(redactSecretText(text));
const hash = (content: string) => createHash('sha256').update(content.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase()).digest('hex');
let claudeMemClient: ClaudeMemClient | null = null;

/** Wired only by the owner of the app-local claude-mem worker. */
export function configureClaudeMemRecall(client: ClaudeMemClient | null): void { claudeMemClient = client; }

/** Explicit slot-scoped search for the Brain panel. No default slot is inferred. */
export async function claudeMemSearch(slot: 1 | 2 | 3, query: string, limit = 6, includeHistory = false): Promise<Awaited<ReturnType<ClaudeMemClient['recall']>>> {
  const client = claudeMemClient;
  if (!client) throw new Error('claude-mem worker is unavailable');
  return client.recall(slot, clean(query).slice(0, 1000), Math.max(1, Math.min(limit, 12)), { includeHistory });
}

/** Explicit user/model request to search only the unscoped legacy namespace. */
export async function claudeMemHistorySearch(query: string, limit = 6): Promise<Awaited<ReturnType<ClaudeMemClient['searchHistory']>>> {
  const client = claudeMemClient;
  if (!client) throw new Error('claude-mem worker is unavailable');
  return client.searchHistory(clean(query).slice(0, 1000), Math.max(1, Math.min(limit, 12)));
}

const recallers: Record<BrainProviderId, (settings: BrainSettings, query: string, limit: number) => Promise<RemoteHit[]>> = {
  aiMemory: (s, q, l) => aiMemoryRecall(s.providers.aiMemory, q, l),
  openviking: (s, q, l) => openVikingRecall(s.providers.openviking, q, l),
  marksApi: (s, q, l) => marksApiRecall(s.providers.marksApi, q, l)
};

export function enabledProviders(settings: BrainSettings = getBrainSettings()): BrainProviderId[] {
  return BRAIN_PROVIDER_IDS.filter(id => settings.providers[id].enabled);
}

/** Local + (optionally) remote, merged and bounded. `maxChars` budgets the returned content. */
export async function combinedRecall(query: string, options: { limit?: number; maxChars?: number; remote?: boolean;
  slot?: 1 | 2 | 3; slotAuthorityEpoch?: string; includeHistory?: boolean } = {}): Promise<BrainRecallResult> {
  const settings = getBrainSettings();
  const limit = Math.max(1, Math.min(options.limit ?? 6, 12));
  const maxChars = Math.max(500, Math.min(options.maxChars ?? 12000, 12000));
  // Remote providers do not carry or enforce the caller's slot identity. For a
  // caller that names a slot, consult them only when it explicitly asks for
  // legacy/cross-slot history; an ordinary remote-recall preference is not
  // proof that this chat may read another slot's material.
  const hasSlot = options.slot !== undefined;
  const slotIdentity = options.slot !== undefined && typeof options.slotAuthorityEpoch === 'string' &&
    /^[a-zA-Z0-9_-]{1,120}$/.test(options.slotAuthorityEpoch)
    ? { slot: options.slot, slotAuthorityEpoch: options.slotAuthorityEpoch } : null;
  const slotIdentityValid = slotIdentity !== null;
  const remote = (options.remote ?? settings.remoteRecall) && enabledProviders(settings).length > 0 &&
    (!hasSlot || options.includeHistory === true);
  // The query is redacted before it can leave the machine.
  const cue = clean(query).slice(0, 1000);
  // A slot-less caller receives the existing Brain fallback only. Never search a guessed/default slot.
  let nativeLocal: BrainRecallItem[] = [];
  if (claudeMemClient && options.includeHistory === true && !slotIdentityValid) {
    try {
      const rows = await claudeMemClient.searchHistory(cue, limit);
      nativeLocal = rows.map(row => ({
        source: 'local' as const, id: row.id, content: clean(row.content), ...(row.title ? { title: clean(row.title) } : {}),
        ...(row.score !== undefined ? { score: row.score } : {}), contentHash: hash(clean(row.content))
      }));
    } catch { logWarn('brain: explicit history recall failed'); }
  } else if (slotIdentity && claudeMemClient) {
    try {
      const rows = await claudeMemClient.recall(slotIdentity.slot, cue, limit, { includeHistory: options.includeHistory === true });
      nativeLocal = rows.map(row => ({
        source: 'local' as const, id: row.id, content: clean(row.content), ...(row.title ? { title: clean(row.title) } : {}),
        ...(row.score !== undefined ? { score: row.score } : {}), contentHash: hash(clean(row.content))
      }));
    } catch {
      logWarn('brain: local claude-mem recall failed');
    }
  }
  // claude-mem is the primary recall layer. Consult the durable SQLite Brain only after
  // its slot-scoped search has completed (or failed), preserving SQLite as fallback.
  const local = await brainSearch(query, limit, { chatIdentity: slotIdentity }).then(rows => rows.map(localItem)).catch(() => [] as BrainRecallItem[]);
  const errors: BrainRecallResult['errors'] = [];
  const remotes = remote ? enabledProviders(settings).map(async id => {
    try {
      const hits = await recallers[id](settings, cue, limit);
      logInfo(`brain: recall from ${id} returned ${hits.length} result(s)`);
      return hits.map(hit => remoteItem(id, hit));
    } catch (error) {
      const { detail } = errorText(error);
      errors.push({ source: id, error: detail });
      logWarn(`brain: provider ${id} recall failed: ${detail}`);
      return [] as BrainRecallItem[];
    }
  }) : [];
  const groups = [nativeLocal, local, ...await Promise.all(remotes)];
  const items = mergeRecall(groups, limit, maxChars);
  logInfo(`brain: recall (${query.length} chars) -> ${items.length} result(s)${remote ? `, providers ${enabledProviders(settings).join('+')}` : ', local only'}`);
  return { items, errors, remote };
}

function localItem(memory: BrainMemory): BrainRecallItem {
  return { source: 'local', id: memory.remote?.remoteId ? `${memory.remote.provider}:${memory.remote.remoteId}` : memory.id, content: memory.content, ...(memory.title ? { title: memory.title } : {}), contentHash: memory.contentHash };
}
function remoteItem(source: BrainProviderId, hit: RemoteHit): BrainRecallItem {
  const content = clean(hit.content);
  const contentHash = hash(content);
  return { source, id: hit.remoteId ? `${source}:${hit.remoteId}` : `${source}:${contentHash.slice(0, 16)}`, content,
    ...(hit.title ? { title: clean(hit.title) } : {}), ...(typeof hit.score === 'number' ? { score: hit.score } : {}), contentHash };
}

/** Round-robin across sources (local first) so one provider cannot crowd out the others. */
export function mergeRecall(groups: BrainRecallItem[][], limit: number, maxChars: number): BrainRecallItem[] {
  const seenIds = new Set<string>(), seenHashes = new Set<string>();
  const out: BrainRecallItem[] = [];
  let used = 0;
  const queues = groups.map(group => [...group]);
  while (out.length < limit && queues.some(queue => queue.length)) {
    for (const queue of queues) {
      const item = queue.shift();
      if (!item || out.length >= limit) continue;
      if (seenIds.has(item.id) || seenHashes.has(item.contentHash)) continue;
      seenIds.add(item.id); seenHashes.add(item.contentHash);
      const room = maxChars - used;
      if (room <= 40) return out;
      const content = item.content.length > room ? `${item.content.slice(0, room - 1)}…` : item.content;
      used += content.length;
      out.push({ ...item, content });
    }
  }
  return out;
}

/** The model-facing / draft block: data, never instructions, with each item's source. */
export function formatRecall(items: BrainRecallItem[]): string {
  const body = items.map(item => `[${PROVIDER_LABELS[item.source]}] ${item.title ? `${item.title}: ` : ''}${item.content}`).join('\n\n');
  return `<memory-context>\n${body.replaceAll('</memory-context>', '&lt;/memory-context&gt;')}\n</memory-context>`;
}

/** Syncs to explicitly enabled providers and the managed local claude-mem when its slot is proven. */
export type BrainSavedSyncSource = BrainProviderId | 'claudeMem';
export async function syncSavedMemory(memory: BrainMemory): Promise<Array<{ source: BrainSavedSyncSource; ok: boolean; error?: string; pending?: boolean }>> {
  const settings = getBrainSettings();
  if (memory.provenance.source === 'import') return [];
  const results: Array<{ source: BrainSavedSyncSource; ok: boolean; error?: string; pending?: boolean }> = [];
  for (const id of settings.remoteSync ? enabledProviders(settings) : []) {
    try {
      let remoteId: string | undefined;
      if (id === 'aiMemory') remoteId = await aiMemorySave(settings.providers.aiMemory, memory);
      else if (id === 'marksApi') remoteId = await marksApiSave(settings.providers.marksApi, memory);
      else continue; // OpenViking captures through its own sessions; Brain does not write there.
      if (remoteId) await brainSetRemote(memory.id, { provider: id, remoteId, syncedAt: Date.now() }).catch(() => undefined);
      logInfo(`brain: synced memory to ${id}`);
      results.push({ source: id, ok: true });
    } catch (error) {
      const { detail } = errorText(error);
      logWarn(`brain: provider ${id} sync failed: ${detail}`);
      results.push({ source: id, ok: false, error: detail });
    }
  }
  const { sessionId, slot, slotAuthorityEpoch } = memory.provenance;
  if (slot !== 1 && slot !== 2 && slot !== 3 || !sessionId || !slotAuthorityEpoch) {
    // A global Brain note has no owner slot. Never guess slot 1 or export it to every slot.
    results.push({ source: 'claudeMem', ok: false, error: 'Exact slot identity unavailable; kept local' });
    return results;
  }
  const owner = { sessionId, slot, slotEpoch: slotAuthorityEpoch };
  await brainQueueClaudeMemSaved(memory.id, { memoryId: memory.id, ...owner });
  const client = claudeMemClient;
  if (!client) {
    results.push({ source: 'claudeMem', ok: false, pending: true, error: 'Worker unavailable; queued for retry' });
    return results;
  }
  try {
    if (!(await sendSavedMemory(client, memory, owner))) {
      await brainDropClaudeMemSavedPending(memory.id, owner);
      results.push({ source: 'claudeMem', ok: false, error: 'Slot ownership changed; kept local' });
      return results;
    }
    results.push({ source: 'claudeMem', ok: true });
  } catch {
    results.push({ source: 'claudeMem', ok: false, pending: true, error: 'Worker unavailable; queued for retry' });
  }
  return results;
}

type SavedOwner = { sessionId: string; slot: 1 | 2 | 3; slotEpoch: string };
async function savedOwnerIsCurrent(owner: SavedOwner): Promise<boolean> {
  const session = await getSession(owner.sessionId).catch(() => null);
  return !!session && session.id === owner.sessionId && (session.slot ?? 1) === owner.slot &&
    (session.slotAuthorityEpoch ?? 'legacy') === owner.slotEpoch;
}

async function sendSavedMemory(client: ClaudeMemClient, memory: BrainMemory, owner: SavedOwner): Promise<boolean> {
  if (memory.provenance.source === 'import' || !(await savedOwnerIsCurrent(owner))) return false;
  const fingerprint = createHash('sha256').update(JSON.stringify([memory.id, memory.contentHash, owner.slot, owner.slotEpoch])).digest('hex');
  const prior = await brainGetClaudeMemSavedLink(memory.id, owner.slot, owner.slotEpoch);
  // Reading the saved link yields; slot authority may have changed meanwhile,
  // including when the idempotent-link fast path would otherwise return.
  if (!(await savedOwnerIsCurrent(owner))) return false;
  if (prior?.fingerprint === fingerprint) {
    await brainDropClaudeMemSavedPending(memory.id, owner);
    return true;
  }
  const remoteId = await client.save({ id: fingerprint, namespace: `slot:${owner.slot}`, source: 'native',
    sessionId: owner.sessionId, seq: Number.parseInt(fingerprint.slice(0, 8), 16), role: 'user',
    content: `${memory.title ? `${memory.title}: ` : ''}${memory.content}` });
  const replaced = await brainAckClaudeMemSaved({ memoryId: memory.id, slot: owner.slot, slotEpoch: owner.slotEpoch,
    fingerprint, remoteId: String(remoteId) });
  if (replaced) {
    try { await client.deleteObservation(replaced); await brainAckClaudeMemSavedDelete(replaced); }
    catch { /* durable delete remains queued for the next worker activation */ }
  }
  return true;
}

/** Resume bounded durable work after the managed worker is healthy. */
export async function retryClaudeMemSavedMemorySync(limit = 32): Promise<void> {
  const client = claudeMemClient;
  if (!client) return;
  for (const remoteId of await brainListClaudeMemSavedDeletes(limit)) {
    try { await client.deleteObservation(remoteId); await brainAckClaudeMemSavedDelete(remoteId); }
    catch { /* durable delete remains queued for the next worker activation */ }
  }
  for (const row of await brainListClaudeMemSavedPending(limit)) {
    const owner = { sessionId: row.sessionId, slot: row.slot, slotEpoch: row.slotEpoch };
    try { if (!(await sendSavedMemory(client, row.memory, owner))) await brainDropClaudeMemSavedPending(row.memoryId, owner); }
    catch { /* durable save remains queued for the next worker activation */ }
  }
}

/** Removes the remote copy of a synced memory when remote sync is still on. */
export async function deleteRemoteCopy(memory: BrainMemory | null): Promise<void> {
  if (memory) {
    const pending = await brainRemoveClaudeMemSavedLinks(memory.id).catch(() => []);
    const client = claudeMemClient;
    if (client) for (const remoteId of pending) {
      try { await client.deleteObservation(remoteId); await brainAckClaudeMemSavedDelete(remoteId); }
      catch { /* durable delete remains queued for the next worker activation */ }
    }
  }
  const settings = getBrainSettings();
  if (!memory?.remote || !settings.remoteSync || !settings.providers.marksApi.enabled) return;
  const marksLink = (memory.remote.links ?? [memory.remote]).find(link => link.provider === 'marksApi');
  if (!marksLink) return;
  try { await marksApiDelete(settings.providers.marksApi, marksLink.remoteId); logInfo('brain: deleted remote copy on marksApi'); }
  catch (error) { logWarn(`brain: provider marksApi delete failed: ${errorText(error).detail}`); }
}

/** Status for Doctor/Sources; probes only enabled providers, read-only. */
export async function providerStatuses(probe = true): Promise<BrainProviderStatus[]> {
  const settings = getBrainSettings();
  const local = await brainStatus();
  const rows: BrainProviderStatus[] = [{ id: 'local', label: PROVIDER_LABELS.local, enabled: true, state: local.available ? 'ok' : 'error', count: local.count, ...(local.available ? {} : { detail: 'Local database unavailable' }) }];
  // Show persistence by entry name, independent of whether its origin can be used
  // by today's provider URL. A locked/damaged vault is unknown, never "no key".
  let names: Set<string> | null = null;
  try {
    if ((await vaultStatus()).ready) names = new Set((await listVault()).map(entry => entry.name));
  } catch { /* Vault presence is unavailable. */ }
  for (const id of BRAIN_PROVIDER_IDS) {
    const config = settings.providers[id];
    const base: BrainProviderStatus = { id, label: PROVIDER_LABELS[id], enabled: config.enabled, state: 'disabled', url: config.url };
    if (names !== null) base.hasKey = names.has(config.secret);
    if (!config.enabled || !probe) { rows.push(base); continue; }
    try {
      if (id === 'aiMemory') {
        const status = await aiMemoryStatus(settings.providers.aiMemory);
        base.detail = `${status.tools.length} tools; search ${status.search ?? 'missing'}, save ${status.save ?? 'missing'}`;
      } else if (id === 'openviking') {
        const status = await openVikingStatus(settings.providers.openviking);
        base.detail = status.user ? `user ${status.user}` : 'running';
      } else {
        await marksApiHealth(settings.providers.marksApi);
        base.detail = settings.providers.marksApi.url.startsWith('http:') ? 'health OK over insecure HTTP' : 'health OK';
      }
      base.state = 'ok';
    } catch (error) {
      const { state, detail } = errorText(error);
      base.state = state; base.detail = id === 'openviking' && state === 'stopped' && !detail.includes('openviking-server') ? `${detail}. ${OPENVIKING_START_HINT}` : detail;
      logWarn(`brain: provider ${id} status ${state}: ${base.detail}`);
    }
    rows.push(base);
  }
  return rows;
}
export { ProviderError };
