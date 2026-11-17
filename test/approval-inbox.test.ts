import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

vi.mock('../src/renderer/dom.js', () => ({
  el: (tag: string, className = '', text: string | (() => string) = '') => {
    const node = document.createElement(tag); node.className = className;
    node.textContent = typeof text === 'function' ? text() : text; return node;
  },
  run: async (promise: Promise<{ok:true;data:unknown}|{ok:false;error:string}>) => {
    const reply = await promise; return reply.ok ? reply.data : null;
  }
}));
vi.mock('../src/renderer/i18n.js', () => ({ t: (value: string) => value, ui: () => undefined }));
import { initApprovalInbox } from '../src/renderer/approval-inbox.js';

describe('central approval inbox', () => {
  const previousDocument = globalThis.document, previousWindow = globalThis.window;
  afterEach(() => {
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
    initApprovalInbox(api as any,vi.fn()); await new Promise(resolve=>setTimeout(resolve,0));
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
});
