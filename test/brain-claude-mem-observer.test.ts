import { afterEach, describe, expect, it, vi } from 'vitest';
import { startChatmarksObserver, type ChatmarksObserver } from '../src/main/brain/claude-mem-observer.js';

let server: ChatmarksObserver | null = null;
afterEach(async () => { await server?.stop(); server = null; });
async function post(token: string, body: unknown, signal?: AbortSignal) {
  return fetch(`http://127.0.0.1:${server!.port}/v1/chat/completions`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
}
const body = { model: 'chatmarks', stream: false, messages: [{ role: 'user', content: 'Summarize this harmless project note' }] };
describe('claude-mem low-priority local observer adapter', () => {
  it('refuses requests without an exact temporary bearer token', async () => {
    server = await startChatmarksObserver({ busy: async () => false, decide: async () => 'ok' });
    expect((await post('bad', body)).status).toBe(401);
    const reply = await post(server.token, body);
    expect(reply.status).toBe(200);
    expect((await reply.json()).choices[0].message.content).toBe('ok');
  });
  it('queues while interactive delivery is pending and drains on the outbox change event', async () => {
    let called = false;
    let busy = true;
    let checks = 0;
    let wake: () => void = () => {};
    server = await startChatmarksObserver({ busy: async () => { checks++; return busy; },
      subscribe: listener => { wake = listener; return () => { wake = () => {}; }; },
      decide: async () => { called = true; return 'queued observation'; } });
    const pending = post(server.token, body);
    await vi.waitFor(() => expect(checks).toBeGreaterThan(0));
    expect(called).toBe(false);
    busy = false;
    wake();
    const reply = await pending;
    expect(reply.status).toBe(200);
    expect(called).toBe(true);
  });
  it('carries one exact idle source identity through the priority check and decision', async () => {
    let busy = false;
    let wake: () => void = () => {};
    let checks = 0;
    const source = { sessionId: 'session-a', conversationId: 'conversation-a', slotAuthorityEpoch: 'epoch-a', activeTurnId: 'turn-a' as string | null };
    let decidedOwner: unknown;
    server = await startChatmarksObserver({ owner: async () => source,
      busy: async owner => { checks++; return busy || !!owner?.activeTurnId; },
      subscribe: listener => { wake = listener; return () => undefined; },
      decide: async (_prompt, _signal, owner) => { decidedOwner = owner; return 'observer result'; } });
    const pending = post(server.token, body);
    await vi.waitFor(() => expect(checks).toBeGreaterThan(0));
    expect(decidedOwner).toBeUndefined();
    source.activeTurnId = null;
    wake();
    expect((await pending).status).toBe(200);
    expect(decidedOwner).toMatchObject({ sessionId: 'session-a', conversationId: 'conversation-a', slotAuthorityEpoch: 'epoch-a' });
  });
  it('rechecks priority when an outbox wake races a stale idle read', async () => {
    let busy = false;
    let checks = 0;
    let wake: () => void = () => {};
    let releaseFirstCheck!: () => void;
    const firstCheck = new Promise<void>(resolve => { releaseFirstCheck = resolve; });
    let called = false;
    server = await startChatmarksObserver({ busy: async () => {
      checks++;
      if (checks === 1) { await firstCheck; return false; }
      return busy;
    }, subscribe: listener => { wake = listener; return () => undefined; },
    decide: async () => { called = true; return 'observation'; } });
    const pending = post(server.token, body);
    await vi.waitFor(() => expect(checks).toBe(1));
    busy = true;
    wake();
    releaseFirstCheck();
    await vi.waitFor(() => expect(checks).toBeGreaterThan(1));
    expect(called).toBe(false);
    busy = false;
    wake();
    expect((await pending).status).toBe(200);
    expect(called).toBe(true);
  });
  it('serializes queued observations and rejects requests beyond the bounded queue', async () => {
    let busy = true;
    let wake: () => void = () => {};
    let busyChecks = 0;
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    server = await startChatmarksObserver({ busy: async () => { busyChecks++; return busy; },
      subscribe: listener => { wake = listener; return () => undefined; },
      decide: async prompt => {
        const label = ['one', 'two', 'three', 'four'].find(candidate => prompt.includes(candidate)) ?? 'other';
        order.push(label);
        if (label === 'one') await firstGate;
        return label;
      } });
    const requests: Promise<Response>[] = [];
    for (const label of ['one', 'two', 'three', 'four']) {
      const priorChecks = busyChecks;
      requests.push(post(server.token, { model: 'chatmarks', messages: [{ role: 'user', content: label }] }));
      await vi.waitFor(() => expect(busyChecks).toBeGreaterThan(priorChecks));
    }
    const overflow = await post(server.token, { model: 'chatmarks', messages: [{ role: 'user', content: 'five' }] });
    expect(overflow.status).toBe(503);
    busy = false;
    wake();
    await vi.waitFor(() => expect(order).toEqual(['one']));
    expect(order).toHaveLength(1);
    releaseFirst();
    const replies = await Promise.all(requests);
    expect(replies.every(reply => reply.status === 200)).toBe(true);
    expect(order).toEqual(['one', 'two', 'three', 'four']);
  });
  it('cancels active work when the HTTP caller disconnects', async () => {
    let started!: () => void;
    const didStart = new Promise<void>(resolve => { started = resolve; });
    let signal: AbortSignal | undefined;
    let finish!: () => void;
    const release = new Promise<void>(resolve => { finish = resolve; });
    server = await startChatmarksObserver({ busy: async () => false, decide: async (_prompt, currentSignal) => {
      signal = currentSignal; started(); await release; return 'late result';
    } });
    const abort = new AbortController();
    const request = post(server.token, body, abort.signal);
    const rejectedRequest = expect(request).rejects.toThrow();
    await didStart;
    abort.abort();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    finish();
    await rejectedRequest;
  });
  it('supports bounded streaming, rejects unknown model, and redacts closed, nested and unclosed private tags', async () => {
    const prompts: string[] = [];
    server = await startChatmarksObserver({ busy: async () => false, decide: async prompt => { prompts.push(prompt); return 'observation'; } });
    const stream = await post(server.token, { ...body, stream: true });
    expect(stream.status).toBe(200);
    expect(await stream.text()).toContain('data: [DONE]');
    expect((await post(server.token, { ...body, model: 'anthropic' })).status).toBe(400);
    const reply = await post(server.token, { ...body, messages: [{ role: 'user', content: 'Public <private>hidden</private> and <private>outer <private>inner</private> secret' }] });
    expect(reply.status).toBe(200);
    const privatePrompt = prompts.at(-1)!;
    expect(privatePrompt).not.toContain('hidden');
    expect(privatePrompt).not.toContain('outer');
    expect(privatePrompt).not.toContain('inner');
    expect(privatePrompt).not.toContain('secret');
    await post(server.token, { ...body, messages: [{ role: 'user', content: 'Public <private>unclosed secret tail' }] });
    expect(prompts.at(-1)).not.toContain('unclosed');
    expect(prompts.at(-1)).not.toContain('secret tail');
  });
});
