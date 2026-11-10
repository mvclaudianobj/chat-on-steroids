/** One durable, content-free cooldown shared by desktop and outbound approval notification owners. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readDurable, writeDurableNow } from './durable.js';

const FILE = 'marks-approval-notice-cooldown';
const TEN_MINUTES = 10 * 60_000;
const ONE_HOUR = 60 * 60_000;
const MAX_ROWS = 500;
const cardHash = z.string().regex(/^[a-f0-9]{64}$/);
const receipt = z.object({
  at: z.number().int().nonnegative(), card: cardHash,
  /** Distinct card fingerprints observed in this cooldown; original card text never persists. */
  cards: z.array(cardHash).max(100).optional(), count: z.number().int().min(1).max(100_000).optional()
}).strict();
const schema = z.object({
  version: z.literal(1),
  quietUntil: z.number().int().nonnegative(),
  recent: z.record(z.string().regex(/^[a-f0-9]{64}$/), receipt)
}).strict().refine(value => Object.keys(value.recent).length <= MAX_ROWS);
type State = z.infer<typeof schema>;
let operations: Promise<unknown> = Promise.resolve();

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const next = operations.then(task);
  operations = next.catch(() => undefined);
  return next;
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
async function load(): Promise<State> {
  const raw = await readDurable<unknown>(FILE, { strict: true });
  return schema.parse(raw ?? { version: 1, quietUntil: 0, recent: {} });
}
function trim(state: State, now: number): State {
  const recent = Object.fromEntries(Object.entries(state.recent)
    .filter(([, value]) => now < value.at || now - value.at < TEN_MINUTES)
    .slice(-MAX_ROWS));
  return { ...state, recent };
}

/** Reserve before showing anything. A different card in the same chat only updates the app's counter/digest. */
export function reserveApprovalNotice(surface: 'desktop' | 'outbound',
  conversationId: string, cardText: string, now = Date.now()): Promise<boolean> {
  return serialize(async () => {
    if (!conversationId || conversationId.length > 200 || !Number.isSafeInteger(now) || now < 0) return false;
    try {
      const state = await load();
      if (now < state.quietUntil) return false;
      const key = hash(JSON.stringify([surface, conversationId]));
      const previous = state.recent[key];
      const card = hash(cardText);
      if (previous && (now < previous.at || now - previous.at < TEN_MINUTES)) {
        const cards = previous.cards ?? [previous.card];
        if (!cards.includes(card)) {
          const updated = trim(state, now);
          updated.recent[key] = { at: previous.at, card: previous.card,
            cards: [...cards.slice(-99), card], count: Math.min(100_000, (previous.count ?? cards.length) + 1) };
          await writeDurableNow(FILE, updated);
        }
        return false;
      }
      const updated = trim(state, now);
      updated.recent[key] = { at: now, card, cards: [card], count: 1 };
      const bounded = { ...updated, recent: Object.fromEntries(Object.entries(updated.recent).slice(-MAX_ROWS)) };
      await writeDurableNow(FILE, bounded);
      return true;
    } catch {
      // Unreadable cooldown state never authorizes an announcement storm.
      return false;
    }
  });
}

/** Milliseconds until a push for this chat could be reserved again (0 when none is pending). */
export function approvalNoticeRetryDelay(surface: 'desktop' | 'outbound', conversationId: string, now = Date.now()): Promise<number> {
  return serialize(async () => {
    try {
      const state = await load();
      const previous = state.recent[hash(JSON.stringify([surface, conversationId]))];
      const cooldown = previous && now >= previous.at ? Math.max(0, previous.at + TEN_MINUTES - now) : previous ? TEN_MINUTES : 0;
      return Math.max(cooldown, Math.max(0, state.quietUntil - now));
    } catch { return TEN_MINUTES; }
  });
}

export function silenceApprovalNoticesForHour(now = Date.now()): Promise<void> {
  return serialize(async () => {
    const state = await load();
    await writeDurableNow(FILE, { ...state, quietUntil: Math.max(state.quietUntil, now + ONE_HOUR) });
  });
}
/** Clear a CEO's silence on both desktop and outbound, durably before any new notification. */
export function unsilenceApprovalNotices(): Promise<void> {
  return serialize(async () => {
    const state = await load();
    await writeDurableNow(FILE, { ...state, quietUntil: 0 });
  });
}
/** Only aggregate counters and a quiet deadline go to the renderer, no chat/card identifiers. */
export function approvalNoticeStatus(now = Date.now()): Promise<{ quietUntil: number; distinctDuringCooldown: number }> {
  return serialize(async () => {
    const state = trim(await load(), now);
    return { quietUntil: state.quietUntil,
      distinctDuringCooldown: Object.values(state.recent)
        .reduce((total, row) => total + Math.max(0, (row.count ?? 1) - 1), 0) };
  });
}
export async function approvalNoticesSilenced(now = Date.now()): Promise<boolean> {
  try { return now < (await load()).quietUntil; } catch { return true; }
}
/** Test-only reset of process-local scheduling, never clears the on-disk authority. */
export function resetApprovalNoticeCooldownForTests(): void { operations = Promise.resolve(); }
