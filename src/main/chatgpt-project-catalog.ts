/**
 * The ChatGPT Projects this account already has, as ChatGPT's own sidebar lists them (#1756).
 *
 * A page reports the Project links it shows (id and name); nothing is fetched for it. The sidebar
 * can show only part of the list, so a later, shorter report never removes a Project: entries
 * leave only after a month unseen. Names are labels for the person; linking always uses the id.
 *
 * ChatGPT opens a Project only in the workspace it belongs to (a Team or a personal one), so each
 * entry keeps the workspace it was listed in and only those of the workspace in use are offered.
 * The workspace is kept as a short hash of ChatGPT's account id, never the id itself.
 */
import { createHash } from 'node:crypto';
import { readDurable, writeDurableNow } from './durable.js';
import { logWarn } from './logger.js';
import { listProjects } from './projects.js';
import { CHATGPT_PROJECT_ID, type ChatgptProjectChoice } from '../shared/projects.js';
import type { ChatSlot } from '../shared/slots.js';
import { browserCarriesChatsInSlot, getSlotRoutingConfig, slotConnection, slotRoutingReady } from './slot-routing.js';
import { nativeEmbeddedSlotBinding } from './cos-browser/slot-connection.js';

export const CHATGPT_PROJECT_CATALOG = 'chatgpt-projects';
const MAX_PROJECTS = 200;
const MAX_NAME = 120;
const KEEP_MS = 30 * 24 * 3_600_000;
/** An unchanged list is written again at most daily, only to keep its entries from expiring. */
const REFRESH_MS = 24 * 3_600_000;

/** `space`: the workspace's hash, or '' for none (a personal account sets no workspace). */
interface Entry { id: string; name: string; seenAt: number; space: string; slot: ChatSlot }
interface AccountObservation { accountHash: string; observedAt: number; slotEpoch: string }
interface Catalog { current: string; slotCurrent: Partial<Record<ChatSlot, string>>; accounts: Partial<Record<ChatSlot, AccountObservation>>; entries: Entry[] }

let writes: Promise<unknown> = Promise.resolve();
const observedBrowsers = new Map<ChatSlot, string>();

/** The workspace a page reported, as stored: a hash of a plausible account id, else none. */
function spaceOf(workspace: unknown): string {
  return typeof workspace === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(workspace)
    ? createHash('sha256').update(workspace).digest('hex').slice(0, 16) : '';
}

/**
 * The saved catalog. For a write it must really have been read: a file that can't be read right
 * now fails the write, so a shorter report never replaces what is there. A damaged one starts over.
 */
async function readCatalog(forWrite = false): Promise<Catalog> {
  const raw = forWrite
    ? await readDurable<{ projects?: unknown; current?: unknown; slotCurrent?: unknown; accounts?: unknown }>(CHATGPT_PROJECT_CATALOG, { strict: true }).catch((error: { damaged?: boolean }) => {
      if (!error?.damaged) throw error;
      logWarn('chatgpt projects: the saved list was damaged; it starts again from this report');
      return null;
    })
    : await readDurable<{ projects?: unknown; current?: unknown; slotCurrent?: unknown; accounts?: unknown }>(CHATGPT_PROJECT_CATALOG).catch(() => null);
  const rows = Array.isArray(raw?.projects) ? raw.projects : [];
  const current = typeof raw?.current === 'string' && /^[0-9a-f]{16}$/.test(raw.current) ? raw.current : '';
  const currentRaw = raw?.slotCurrent && typeof raw.slotCurrent === 'object' ? raw.slotCurrent as Record<string, unknown> : {};
  const accountsRaw = raw?.accounts && typeof raw.accounts === 'object' ? raw.accounts as Record<string, unknown> : {};
  const accounts: Partial<Record<ChatSlot, AccountObservation>> = {};
  for (const slot of [1, 2, 3] as const) {
    const row = accountsRaw[String(slot)] as Partial<AccountObservation> | undefined;
    if (row && typeof row.accountHash === 'string' && /^[0-9a-f]{16}$/.test(row.accountHash) &&
        Number.isFinite(row.observedAt) &&
        typeof row.slotEpoch === 'string' && /^[0-9a-f]{16}$/.test(row.slotEpoch)) accounts[slot] = row as AccountObservation;
  }
  const slotCurrent: Partial<Record<ChatSlot, string>> = {};
  for (const slot of [1, 2, 3] as const) {
    const value = currentRaw[String(slot)];
    // Empty is the valid hash for a personal workspace; dropping it made every
    // unchanged personal-account report look like a workspace transition.
    if (typeof value === 'string' && (value === '' || /^[0-9a-f]{16}$/.test(value))) slotCurrent[slot] = value;
  }
  if (!slotCurrent[1] && current) slotCurrent[1] = current;
  const entries: Entry[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const entry = row as Partial<Entry>;
    const slot = entry.slot === 2 || entry.slot === 3 ? entry.slot : 1;
    if (typeof entry.id !== 'string' || !CHATGPT_PROJECT_ID.test(entry.id) || entries.some(other => other.id === entry.id && other.slot === slot)) continue;
    const name = cleanName(entry.name);
    if (!name || typeof entry.seenAt !== 'number' || !Number.isFinite(entry.seenAt)) continue;
    entries.push({ id: entry.id, name, seenAt: entry.seenAt, space: typeof entry.space === 'string' && /^[0-9a-f]{16}$/.test(entry.space) ? entry.space : '', slot });
  }
  return { current, slotCurrent, accounts, entries: entries.slice(0, MAX_PROJECTS * 3) };
}

function epochForSlot(slot: ChatSlot, browserId: string): string {
  const config = getSlotRoutingConfig(slot);
  const binding = nativeEmbeddedSlotBinding(slot, browserId);
  return createHash('sha256').update(JSON.stringify([slot, browserId, config ? { enabled: config.enabled,
    browser: config.browser, profileId: config.profileId ?? null, setupProfileId: config.setupProfileId ?? null } : null,
    binding?.bindingId ?? null, binding?.bindingEpoch ?? null])).digest('hex').slice(0, 16);
}

function cleanName(value: unknown): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim();
}

/**
 * Records the Projects a page shows, in its order, and the workspace it shows them in, which is
 * then the one in use; true when the list, a name or the workspace changed.
 */
export function noteChatgptProjects(reported: ReadonlyArray<{ id: unknown; name: unknown }>, now = Date.now(), workspace: unknown = null, slot: ChatSlot = 1, browserId: string | null = null): Promise<boolean> {
  const operation = writes.then(async () => {
    if (slot !== 1 || browserId) {
      if (!browserCarriesChatsInSlot(slot, browserId)) return false;
    }
    if (browserId) observedBrowsers.set(slot, browserId);
    const space = spaceOf(workspace);
    const seen: Entry[] = [];
    for (const row of reported.slice(0, MAX_PROJECTS * 2)) {
      const name = cleanName(row?.name);
      if (typeof row?.id !== 'string' || !CHATGPT_PROJECT_ID.test(row.id) || !name || seen.some(entry => entry.id === row.id)) continue;
      seen.push({ id: row.id, name, seenAt: now, space, slot });
    }
    // Rows that were all invalid say nothing; an empty sidebar still says which workspace is in use,
    // so a workspace without Projects offers none of the previous one's.
    if (!seen.length && reported.length) return false;
    const previous = await readCatalog(true);
    const current = previous.slotCurrent[slot] ?? '';
    const slotEpoch = browserId ? epochForSlot(slot, browserId) : null;
    // This fingerprint proves the browser/slot custody epoch only. ChatGPT's personal account
    // identity is not exposed by the provider and workspace is only a listing scope.
    const accountHash = browserId && slotEpoch
      ? createHash('sha256').update(JSON.stringify([slot, browserId, slotEpoch])).digest('hex').slice(0, 16) : null;
    const account = accountHash && slotEpoch ? { accountHash, observedAt: now, slotEpoch } : undefined;
    if (!seen.length) {
      if (current === space) return false;
      const slotCurrent = { ...previous.slotCurrent, [slot]: space };
      await writeDurableNow(CHATGPT_PROJECT_CATALOG, { version: 1, current: slot === 1 ? space : previous.current, slotCurrent,
        accounts: { ...previous.accounts, ...(account ? { [slot]: account } : {}) }, projects: previous.entries });
      return true;
    }
    const next = [...seen.slice(0, MAX_PROJECTS), ...previous.entries.filter(entry => entry.slot !== slot || !seen.some(other => other.id === entry.id))];
    // Bound each account independently; a large sidebar from one slot must not
    // consume the catalog capacity reserved for the other two accounts.
    const bounded = ([1, 2, 3] as const).flatMap(ownerSlot =>
      next.filter(entry => entry.slot === ownerSlot).slice(0, MAX_PROJECTS));
    const slotCurrent = { ...previous.slotCurrent, [slot]: space };
    const shape = (catalog: Catalog) => JSON.stringify([catalog.slotCurrent, catalog.entries.map(entry => [entry.id, entry.name, entry.space, entry.slot])]);
    const changed = shape({ ...previous, current: slot === 1 ? space : previous.current, slotCurrent, entries: bounded }) !== shape(previous);
    const stale = seen.some(entry => (previous.entries.find(other => other.id === entry.id && other.slot === slot)?.seenAt ?? 0) < now - REFRESH_MS);
    if (!changed && !stale && !account) return false;
    await writeDurableNow(CHATGPT_PROJECT_CATALOG, { version: 1, current: slot === 1 ? space : previous.current, slotCurrent,
      accounts: { ...previous.accounts, ...(account ? { [slot]: account } : {}) }, projects: bounded });
    return changed;
  });
  writes = operation.catch(() => undefined);
  return operation;
}

/** The entries ChatGPT listed recently in the workspace in use. */
async function offered(now: number, slot: ChatSlot): Promise<Entry[]> {
  const catalog = await readCatalog();
  const current = catalog.slotCurrent[slot] ?? '';
  return catalog.entries.filter(entry => entry.slot === slot && entry.space === current && entry.seenAt >= now - KEEP_MS);
}

/** Opaque SHA-256 prefix from the proved browser mapped to this slot; never a raw provider ID. */
export interface SlotAccountProof { accountHash: string; observedAt: number; slotEpoch: string }
export async function chatgptAccountForSlot(slot: ChatSlot): Promise<SlotAccountProof | null> {
  const connection = slotConnection(slot);
  const browserId = connection.state === 'connected' ? connection.browserId :
    (!slotRoutingReady() && slot === 1 ? observedBrowsers.get(slot) ?? null : null);
  if (!browserId || !browserCarriesChatsInSlot(slot, browserId)) return null;
  // Browser custody comes from the live slot connection, not from the project-list
  // report: that report is intentionally sent only on change/daily and may be absent
  // for a personal account. Its workspace field is not account identity.
  const slotEpoch = epochForSlot(slot, browserId);
  const accountHash = createHash('sha256').update(JSON.stringify([slot, browserId, slotEpoch])).digest('hex').slice(0, 16);
  return { accountHash, observedAt: connection.seenAt ?? Date.now(), slotEpoch };
}

/** Slot custody proof for migration; accountHash is not a ChatGPT login identity. */
export async function slotMigrationProofForSlot(slot: ChatSlot): Promise<{
  slot: ChatSlot; accountHash: string; bindingEpoch: number
} | null> {
  const proof = await chatgptAccountForSlot(slot);
  if (!proof) return null;
  const bindingEpoch = Number.parseInt(proof.slotEpoch.slice(0, 12), 16);
  return Number.isSafeInteger(bindingEpoch) ? { slot, accountHash: proof.accountHash, bindingEpoch } : null;
}

/** Projects the person can pick, newest report first, each with the CoS project already linked to it. */
export async function chatgptProjectChoices(now = Date.now(), slot: ChatSlot = 1): Promise<ChatgptProjectChoice[]> {
  const entries = await offered(now, slot);
  if (!entries.length) return [];
  const projects = (await listProjects()).filter(project => !project.ungrouped);
  return entries.map(entry => {
    const owner = projects.find(project => {
      const link = slot === 1 ? project.chatgpt : project.chatgptSlots?.[slot]?.link;
      return link?.state === 'linked' && link.id === entry.id;
    });
    return { id: entry.id, name: entry.name, linkedTo: owner ? { id: owner.id, name: owner.name } : null };
  });
}

/** True when ChatGPT has listed this Project in the workspace in use recently enough to offer it. */
export async function isListedChatgptProject(id: string, now = Date.now(), slot: ChatSlot = 1): Promise<boolean> {
  return (await offered(now, slot)).some(entry => entry.id === id);
}
