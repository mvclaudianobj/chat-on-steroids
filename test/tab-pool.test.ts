import { describe, expect, it } from 'vitest';
import { conversationOfUrl, planTabOpen, TabCounters, type PoolTab } from '../src/main/cos-browser/tab-pool.js';

const url = (id: string) => `https://chatgpt.com/c/${id}`;

/** The host's createTab, applied to a list: what the plan says becomes the page count. */
function open(tabs: PoolTab[], target: string, max: number, evictable: (id: string) => boolean, now: number): number {
  const plan = planTabOpen({ url: target, tabs, max, evictable });
  if (plan.reuse !== null) { tabs.find(tab => tab.id === plan.reuse)!.lastAccessed = now; return plan.reuse; }
  for (const id of plan.evict) tabs.splice(tabs.findIndex(tab => tab.id === id), 1);
  const id = Math.max(0, ...tabs.map(tab => tab.id)) + 1;
  tabs.push({ id, url: target, lastAccessed: now, active: false });
  return id;
}

describe('one page per conversation', () => {
  it('a marked successor URL gets a page of its own even when the source chat already has one', () => {
    const tabs: PoolTab[] = [{ id: 1, url: url('source-chat'), lastAccessed: 1, active: true }];
    const marked = `${url('source-chat')}?clf=abc&clf_project=1#clf=abc`;
    expect(planTabOpen({ url: marked, tabs, max: 16, evictable: () => true }).reuse).toBe(1);
    expect(planTabOpen({ url: marked, tabs, max: 16, evictable: () => true, forceNew: true })).toEqual({ reuse: null, evict: [] });
    const full: PoolTab[] = [{ id: 1, url: url('source-chat'), lastAccessed: 9, active: true },
      { id: 2, url: url('quiet'), lastAccessed: 1, active: false }];
    expect(planTabOpen({ url: marked, tabs: full, max: 2, evictable: () => true, forceNew: true })).toEqual({ reuse: null, evict: [2] });
  });

  it('five recoveries of the same worker leave one page', () => {
    const tabs: PoolTab[] = [];
    const ids = [1, 2, 3, 4, 5].map(n => open(tabs, url('worker-chat-1'), 16, () => true, n));
    expect(new Set(ids).size).toBe(1);
    expect(tabs).toHaveLength(1);
  });

  it('opens a new page for a different conversation or a chat without an id', () => {
    const tabs: PoolTab[] = [];
    open(tabs, url('a'), 16, () => true, 1);
    open(tabs, url('b'), 16, () => true, 2);
    open(tabs, 'https://chatgpt.com/', 16, () => true, 3);
    open(tabs, 'https://chatgpt.com/', 16, () => true, 4);
    expect(tabs).toHaveLength(4);
  });

  it('ignores other sites and a conversation id inside another host', () => {
    expect(conversationOfUrl('https://example.com/c/abc')).toBeNull();
    expect(conversationOfUrl('https://chatgpt.com/g/g-x/c/abc-1?x=1')).toBe('abc-1');
  });
});

describe('hard page cap', () => {
  const full = (): PoolTab[] => [1, 2, 3, 4].map(n => ({ id: n, url: url(`c${n}`), lastAccessed: n * 10, active: n === 4 }));

  it('retires the least recently used evictable page and never the active or a protected one', () => {
    const plan = planTabOpen({ url: url('new'), tabs: full(), max: 4, evictable: id => id !== 'c1' });
    expect(plan).toEqual({ reuse: null, evict: [2] });
    const none = planTabOpen({ url: url('new'), tabs: full(), max: 4, evictable: () => false });
    expect(none).toEqual({ reuse: null, evict: [] }); // nothing safe to close: the page opens anyway
    const active = planTabOpen({ url: url('new'), tabs: full(), max: 4, evictable: id => id === 'c4' });
    expect(active.evict).toEqual([]);
  });

  it('reuses instead of evicting when the conversation already has a page at the cap', () => {
    expect(planTabOpen({ url: url('c2'), tabs: full(), max: 4, evictable: () => true })).toEqual({ reuse: 2, evict: [] });
  });

  it('keeps 30 recoveries of 6 workers at or under the cap', () => {
    const tabs: PoolTab[] = [];
    for (let n = 0; n < 30; n++) open(tabs, url(`worker-${n % 6}`), 4, () => true, n);
    expect(tabs.length).toBeLessThanOrEqual(4);
  });
});

describe('tab counters', () => {
  it('counts opens, reopens of a closed chat, reuses and closes in the last hour only', () => {
    const counters = new TabCounters();
    counters.record('opened', 'w1', 0);
    counters.record('closed', 'w1', 1000);
    counters.record('opened', 'w1', 2000);
    counters.record('reused', 'w1', 3000);
    counters.record('evicted', 'w2', 4000);
    expect(counters.lastHour(5000)).toEqual({ opened: 1, reopened: 1, reused: 1, evicted: 1, closed: 1 });
    expect(counters.lastHour(3_600_000 + 2500)).toEqual({ opened: 0, reopened: 0, reused: 1, evicted: 1, closed: 0 });
  });

  it('counts navigation requests and bounded time windows without exposing window ids', () => {
    const counters = new TabCounters();
    counters.record('opened', 'chat-a', 1_000, 7);
    counters.record('load-requested', 'chat-a', 1_100, 7);
    counters.record('navigate-requested', 'chat-b', 2_000, 8);
    counters.record('reload-requested', 'chat-b', 3_000);
    counters.record('cap-hit', 'chat-c', 4_000, 8);
    const minute = counters.windows(5_000)[0]!;
    expect(minute).toMatchObject({ minutes: 1, opened: 1, loadRequested: 1, navigateRequested: 1,
      reloadRequested: 1, capHits: 1, events: 5, eventsWithWindow: 4, eventsWithoutWindow: 1, distinctWindows: 2 });
    expect(JSON.stringify(minute)).not.toContain('windowId');
  });
});
