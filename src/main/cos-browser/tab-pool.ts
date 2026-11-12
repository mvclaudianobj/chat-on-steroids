/**
 * One page per ChatGPT conversation, and a hard cap on pages (2.1.50.3 tab churn).
 *
 * Every renderer of the built-in browser costs about 650 MB. Idle closing and tab recovery used to
 * fight: a worker's page was closed, then reopened, and each reopening made a NEW page while an older
 * one for the same conversation could still be alive. The pool decides, for a request to open a URL:
 * reuse the page that already shows that conversation, or open one, first retiring the least recently
 * used evictable pages when the cap would be exceeded. Pure: the host applies the plan.
 */
export interface PoolTab { id: number; url: string; lastAccessed: number; active: boolean }

/** The conversation a ChatGPT tab shows, from its `/c/<id>` path. */
export function conversationOfUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'chatgpt.com' && parsed.hostname !== 'chat.openai.com') return null;
    return /^\/(?:g\/[^/]+\/)?c\/([0-9a-z-]+)/i.exec(parsed.pathname)?.[1] ?? null;
  } catch { return null; }
}

export interface TabOpenPlan { reuse: number | null; evict: number[] }

export function planTabOpen(input: {
  url: string; tabs: readonly PoolTab[]; max: number;
  /** True when the app may retire the page of this conversation (quiet, app-owned, nothing owed). */
  evictable: (conversationId: string) => boolean;
  /** A command marker (`clf=`) must reach a page of its own: reusing the source chat's page would never deliver it. */
  forceNew?: boolean;
}): TabOpenPlan {
  const wanted = conversationOfUrl(input.url);
  if (wanted && !input.forceNew) {
    const same = input.tabs.filter(tab => conversationOfUrl(tab.url) === wanted)
      .sort((a, b) => Number(b.active) - Number(a.active) || b.lastAccessed - a.lastAccessed);
    if (same[0]) return { reuse: same[0].id, evict: [] };
  }
  const over = input.tabs.length + 1 - Math.max(1, input.max);
  if (over <= 0) return { reuse: null, evict: [] };
  const evict = input.tabs
    .filter(tab => { const id = conversationOfUrl(tab.url); return !tab.active && id !== null && input.evictable(id); })
    .sort((a, b) => a.lastAccessed - b.lastAccessed)
    .slice(0, over).map(tab => tab.id);
  return { reuse: null, evict };
}

/** Opens, reuses, evictions and closes per hour, for the Performance panel. */
export class TabCounters {
  private readonly events: Array<{ at: number; kind: 'opened' | 'reopened' | 'reused' | 'evicted' | 'closed' }> = [];
  private readonly closedConversations = new Set<string>();
  record(kind: 'opened' | 'reused' | 'evicted' | 'closed', conversationId: string | null, now = Date.now()): void {
    let stored: 'opened' | 'reopened' | 'reused' | 'evicted' | 'closed' = kind;
    if (kind === 'opened' && conversationId && this.closedConversations.has(conversationId)) stored = 'reopened';
    if ((kind === 'closed' || kind === 'evicted') && conversationId) {
      this.closedConversations.add(conversationId);
      while (this.closedConversations.size > 500) this.closedConversations.delete(this.closedConversations.values().next().value!);
    }
    this.events.push({ at: now, kind: stored });
    const floor = now - 3_600_000;
    while (this.events.length && this.events[0]!.at < floor) this.events.shift();
  }
  lastHour(now = Date.now()): { opened: number; reopened: number; reused: number; evicted: number; closed: number } {
    const counts = { opened: 0, reopened: 0, reused: 0, evicted: 0, closed: 0 };
    for (const event of this.events) if (event.at >= now - 3_600_000) counts[event.kind]++;
    return counts;
  }
}
