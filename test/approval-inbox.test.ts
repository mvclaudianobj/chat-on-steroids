import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

vi.mock('../src/renderer/dom.js', () => ({
  el: (tag: string, className = '', text: string | (() => string) = '') => {
    const node = document.createElement(tag); node.className = className;
    node.textContent = typeof text === 'function' ? text() : text; return node;
  },
  toast: vi.fn(),
  run: async (promise: Promise<{ok:true;data:unknown}|{ok:false;error:string}>) => {
    const reply = await promise; return reply.ok ? reply.data : null;
  }
}));
vi.mock('../src/renderer/i18n.js', () => ({ t: (value: string) => value, ui: () => undefined }));
import { initApprovalInbox } from '../src/renderer/approval-inbox.js';
import { toast } from '../src/renderer/dom.js';

describe('central approval inbox', () => {
  const previousDocument = globalThis.document, previousWindow = globalThis.window;
  afterEach(() => {
    vi.mocked(toast).mockClear();
    Object.defineProperty(globalThis, 'document', { configurable:true, value:previousDocument });
    Object.defineProperty(globalThis, 'window', { configurable:true, value:previousWindow });
  });

  it('shows the complete direct-choice bar for ordinary, incomplete and unrecognized cards', async () => {
    const dom = new JSDOM('<div id="approvalInboxList"></div>', { url:'https://chatgpt.com/' });
    Object.defineProperty(globalThis, 'document', { configurable:true, value:dom.window.document });
    Object.defineProperty(globalThis, 'window', { configurable:true, value:dom.window });
    const entries = [
      {conversationId:'chat-safe',sessionId:'session-safe',card:{id:'card-safe-1234',lines:['Tool: read_file'],allow:true,
        complete:true,recognized:true,route:'ceo' as const,suspicious:false,surfaceKind:'tool-approval' as const,answer:null}},
      {conversationId:'chat-unknown',sessionId:null,card:{id:'card-unknown-1234',lines:['Unknown approval'],allow:true,
        complete:false,recognized:false,route:'held' as const,suspicious:true,surfaceKind:'unknown' as const,answer:null}}
    ];
    const api={approvalInbox:vi.fn(async()=>({ok:true as const,data:entries})),
      rereadApprovalCard:vi.fn(async()=>({ok:true as const,data:{state:'updated' as const,attemptedAt:Date.now()}})),
      rereadUnattributedApprovalCard:vi.fn(async()=>({ok:true as const,data:{state:'updated' as const,attemptedAt:Date.now()}})),
      onSessionChanged:vi.fn(()=>()=>undefined)};
    const onCount=vi.fn();
    initApprovalInbox(api as any,vi.fn(),undefined,onCount); await new Promise(resolve=>setTimeout(resolve,0));
    expect(onCount).toHaveBeenCalledWith(2);
    const cards=[...dom.window.document.querySelectorAll<HTMLElement>('.approval-inbox-card')];
    expect(cards).toHaveLength(2);
    const choices=['deny','allow-once','chat','project','four-hours','until-restart','global-until-restart'];
    for(const card of cards){
      expect([...card.querySelectorAll<HTMLButtonElement>('[data-approval-choice]')].map(button=>button.dataset.approvalChoice))
        .toEqual(choices);
    }
    expect(cards[1]!.textContent).toContain('Unrecognized approval format');
    expect(cards[1]!.querySelector('[data-approval-choice="deny"]')).toBeTruthy();
  });

  it('uses the shared full-choice card renderer for attributed worker inbox entries', async () => {
    const dom=new JSDOM('<div id="approvalInboxList"></div>',{url:'https://chatgpt.com/'});
    Object.defineProperty(globalThis,'document',{configurable:true,value:dom.window.document});
    Object.defineProperty(globalThis,'window',{configurable:true,value:dom.window});
    const entry={conversationId:'chat-worker',sessionId:'worker-session',card:{id:'worker-card-1234',actionable:false,
      lines:['Tool: exec_command'],allow:true,complete:true,recognized:true,route:'held' as const,
      suspicious:false,surfaceKind:'tool-approval' as const,answer:null}};
    const api={approvalInbox:vi.fn(async()=>({ok:true as const,data:[entry]})),onSessionChanged:vi.fn(()=>()=>undefined)};
    const shared=document.createElement('article'); shared.className='approval-card shared-from-chat';
    for(const choice of ['deny','allow-once','chat','project','four-hours','until-restart','global-until-restart']){
      const button=document.createElement('button');button.dataset.approvalChoice=choice;shared.append(button);
    }
    const render=vi.fn(()=>shared);
    initApprovalInbox(api as any,vi.fn(),render); await new Promise(resolve=>setTimeout(resolve,0));
    const card=document.querySelector('.approval-inbox-card')!;
    expect(render).toHaveBeenCalledWith('worker-session','worker-card-1234');
    expect(card.querySelectorAll('[data-approval-choice]')).toHaveLength(7);
  });

  it('opens the exact attributed shared card without making an approval decision, and waits before enabling another click', async () => {
    const dom = new JSDOM('<div id="approvalInboxList"></div>', { url: 'https://chatgpt.com/' });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
    const entry = { conversationId: 'chat-owned', sessionId: 'session-owned', card: {
      id: 'card-owned-1234', lines: ['Tool: exec_command'], allow: true, complete: true,
      recognized: true, route: 'held' as const, suspicious: false,
      surfaceKind: 'tool-approval' as const, answer: null } };
    let resolveOpen!: (value: { ok: true; data: boolean }) => void;
    const pendingOpen = new Promise<{ ok: true; data: boolean }>(resolve => { resolveOpen = resolve; });
    const api = { approvalInbox: vi.fn(async () => ({ ok: true as const, data: [entry] })),
      openApprovalInBrowser: vi.fn(() => pendingOpen),
      approvalAnswer: vi.fn(), decideApprovalCard: vi.fn(),
      onSessionChanged: vi.fn(() => () => undefined) };
    const shared = document.createElement('article'); shared.className = 'approval-card';
    shared.append(document.createElement('button'));
    const render = vi.fn(() => shared);
    initApprovalInbox(api as any, vi.fn(), render);
    await new Promise(resolve => setTimeout(resolve, 0));
    const card = document.querySelector<HTMLElement>('.approval-inbox-card')!;
    const button = [...card.querySelectorAll<HTMLButtonElement>('button')]
      .find(candidate => candidate.textContent === 'Approve in browser')!;
    expect(render).toHaveBeenCalledWith('session-owned', 'card-owned-1234');
    button.click();
    expect(api.openApprovalInBrowser).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session-owned', cardId: 'card-owned-1234' });
    expect(button.disabled).toBe(true);
    expect(card.textContent).toContain('Opening in browser…');
    button.click();
    expect(api.openApprovalInBrowser).toHaveBeenCalledTimes(1);
    resolveOpen({ ok: true, data: true });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(button.disabled).toBe(false);
    expect(card.textContent).toContain('Opened in browser. No approval was made.');
    expect(api.approvalAnswer).not.toHaveBeenCalled();
    expect(api.decideApprovalCard).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it('shows an error and restores the attributed open button when the browser refuses or throws', async () => {
    const dom = new JSDOM('<div id="approvalInboxList"></div>', { url: 'https://chatgpt.com/' });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
    const entry = { conversationId: 'chat-error', sessionId: 'session-error', card: {
      id: 'card-error-1234', lines: ['Tool: read_file'], allow: true, complete: true,
      recognized: true, route: 'held' as const, suspicious: false,
      surfaceKind: 'tool-approval' as const, answer: null } };
    const api = { approvalInbox: vi.fn(async () => ({ ok: true as const, data: [entry] })),
      openApprovalInBrowser: vi.fn().mockResolvedValueOnce({ ok: false, error: 'Browser unavailable' })
        .mockRejectedValueOnce(new Error('network lost')),
      onSessionChanged: vi.fn(() => () => undefined) };
    initApprovalInbox(api as any, vi.fn(), () => document.createElement('article'));
    await new Promise(resolve => setTimeout(resolve, 0));
    const card = document.querySelector<HTMLElement>('.approval-inbox-card')!;
    const button = [...card.querySelectorAll<HTMLButtonElement>('button')]
      .find(candidate => candidate.textContent === 'Approve in browser')!;
    button.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(button.disabled).toBe(false);
    expect(card.textContent).toContain('Browser unavailable');
    expect(toast).toHaveBeenCalledWith('Browser unavailable');
    button.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(button.disabled).toBe(false);
    expect(card.textContent).toContain('The owning browser did not confirm that it opened the conversation. No approval was made.');
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it('does not offer Approve in browser to unattributed cards even with a shared card renderer', async () => {
    const dom = new JSDOM('<div id="approvalInboxList"></div>', { url: 'https://chatgpt.com/' });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
    const entry = { conversationId: 'chat-unattributed', sessionId: null, card: {
      id: 'card-unattributed-1234', lines: ['Tool: read_file'], allow: true, complete: true,
      recognized: true, route: 'held' as const, suspicious: false,
      surfaceKind: 'tool-approval' as const, answer: null } };
    const api = { approvalInbox: vi.fn(async () => ({ ok: true as const, data: [entry] })),
      openApprovalInBrowser: vi.fn(), onSessionChanged: vi.fn(() => () => undefined) };
    const render = vi.fn(() => document.createElement('article'));
    initApprovalInbox(api as any, vi.fn(), render);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(render).not.toHaveBeenCalled();
    expect([...document.querySelectorAll<HTMLButtonElement>('.approval-inbox-card button')]
      .some(button => button.textContent === 'Approve in browser')).toBe(false);
    expect(api.openApprovalInBrowser).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown', { recognized: false, complete: true, surfaceKind: 'unknown' as const, answer: null }],
    ['incomplete', { recognized: true, complete: false, surfaceKind: 'tool-approval' as const, answer: null }],
    ['second-step', { recognized: true, complete: true, surfaceKind: 'second-step' as const, answer: null }],
    ['waiting second-step', { recognized: true, complete: true, surfaceKind: 'tool-approval' as const,
      answer: { choice: 'allow' as const, outcome: 'waiting-second-step' as const } }]
  ])('fails closed and hides browser reveal for %s cards', async (_label, safety) => {
    const dom = new JSDOM('<div id="approvalInboxList"></div>', { url: 'https://chatgpt.com/' });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: dom.window.document });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: dom.window });
    const entry = { conversationId: 'chat-fail-closed', sessionId: 'session-fail-closed', card: {
      id: 'card-fail-closed', lines: ['Tool: unknown'], allow: true, ...safety } };
    const api = { approvalInbox: vi.fn(async () => ({ ok: true as const, data: [entry] })),
      openApprovalInBrowser: vi.fn(), onSessionChanged: vi.fn(() => () => undefined) };
    initApprovalInbox(api as any, vi.fn(), () => document.createElement('article'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect([...document.querySelectorAll<HTMLButtonElement>('.approval-inbox-card button')]
      .some(button => button.textContent === 'Approve in browser')).toBe(false);
    expect(api.openApprovalInBrowser).not.toHaveBeenCalled();
  });

  it('keeps a card with a recorded click visible but disables every decision choice', async () => {
    const dom=new JSDOM('<div id="approvalInboxList"></div>',{url:'https://chatgpt.com/'});
    Object.defineProperty(globalThis,'document',{configurable:true,value:dom.window.document});
    Object.defineProperty(globalThis,'window',{configurable:true,value:dom.window});
    const entry={conversationId:'chat-clicked',sessionId:null,card:{id:'clicked-card-1234',lines:['Tool: exec_command'],
      allow:true,complete:true,recognized:true,route:'held' as const,suspicious:false,
      surfaceKind:'tool-approval' as const,answer:{choice:'allow' as const,outcome:'clicked' as const}}};
    const api={approvalInbox:vi.fn(async()=>({ok:true as const,data:[entry]})),onSessionChanged:vi.fn(()=>()=>undefined)};
    initApprovalInbox(api as any,vi.fn()); await new Promise(resolve=>setTimeout(resolve,0));
    const card=document.querySelector('.approval-inbox-card')!;
    expect(card.textContent).toContain('waiting for ChatGPT confirmation');
    expect([...card.querySelectorAll<HTMLButtonElement>('[data-approval-choice]')].every(button=>button.disabled)).toBe(true);
    expect([...card.querySelectorAll<HTMLButtonElement>('button')].find(button=>!button.dataset.approvalChoice)?.disabled)
      .toBe(false); // Open in ChatGPT remains available.
  });

  it('disables choices while the exact decision token is in flight', async () => {
    const dom=new JSDOM('<div id="approvalInboxList"></div>',{url:'https://chatgpt.com/'});
    Object.defineProperty(globalThis,'document',{configurable:true,value:dom.window.document});
    Object.defineProperty(globalThis,'window',{configurable:true,value:dom.window});
    const entry={conversationId:'chat-pending',sessionId:null,card:{id:'pending-card-1234',lines:['Tool: exec_command'],
      allow:true,complete:true,recognized:true,route:'coo-auto-approve' as const,suspicious:false,
      surfaceKind:'tool-approval' as const,answer:{choice:'allow' as const,outcome:null}}};
    const api={approvalInbox:vi.fn(async()=>({ok:true as const,data:[entry]})),onSessionChanged:vi.fn(()=>()=>undefined)};
    initApprovalInbox(api as any,vi.fn()); await new Promise(resolve=>setTimeout(resolve,0));
    const card=document.querySelector('.approval-inbox-card')!;
    expect([...card.querySelectorAll<HTMLButtonElement>('[data-approval-choice]')].every(button=>button.disabled)).toBe(true);
  });
});
