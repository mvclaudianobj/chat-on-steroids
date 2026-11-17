import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const harness=vi.hoisted(()=>({
  invoke:vi.fn(async()=>({ok:true,data:{filed:true}})),
  exposed:vi.fn()
}));
vi.mock('electron',()=>({
  ipcRenderer:{invoke:harness.invoke,on:vi.fn(),removeListener:vi.fn(),send:vi.fn()},
  contextBridge:{exposeInMainWorld:harness.exposed},
  webUtils:{getPathForFile:vi.fn()}
}));
const original={document:globalThis.document,Element:globalThis.Element,CustomEvent:globalThis.CustomEvent};
afterEach(()=>{
  Object.assign(globalThis,original);
  harness.invoke.mockClear();harness.exposed.mockClear();
});
it('does not expose an approval API or accept synthetic button clicks',async()=>{
  const dom=new JSDOM('<!doctype html><div class="approval-card"><button data-approval-choice="allow-once" data-session-id="session-123" data-card-id="held-123456">Permitir</button></div>');
  Object.assign(globalThis,{document:dom.window.document,Element:dom.window.Element,CustomEvent:dom.window.CustomEvent});
  vi.resetModules();
  await import('../src/preload/index.js');
  const api=harness.exposed.mock.calls.at(-1)![1] as Record<string,unknown>;
  expect(Object.keys(api)).not.toContain('confirmHeldCard');
  dom.window.document.querySelector<HTMLButtonElement>('button')!.click();
  expect(harness.invoke).not.toHaveBeenCalled();
});
it('isolated preload forwards the trusted choice and consumes renderer click handlers',async()=>{
  const dom=new JSDOM('<!doctype html><div class="approval-card"><button data-approval-choice="project" data-session-id="session-123" data-card-id="held-123456">Permitir</button></div>');
  Object.assign(globalThis,{document:dom.window.document,Element:dom.window.Element,CustomEvent:dom.window.CustomEvent});
  const add=dom.window.document.addEventListener.bind(dom.window.document);
  // The preload registers several independent isTrusted listeners (CLI suspicious
  // approval, seat transfer, held card, uncertain-resume closure). Pick this one by
  // its exact selector, never by registration order.
  const clickListeners:EventListener[]=[];
  vi.spyOn(dom.window.document,'addEventListener').mockImplementation((name,fn,opts)=>{
    if(name==='click'&&opts===true)clickListeners.push(fn as EventListener);
    add(name,fn,opts);
  });
  vi.resetModules();
  await import('../src/preload/index.js');
  const button=dom.window.document.querySelector<HTMLButtonElement>('button')!;
  const listener=clickListeners.find(item=>String(item).includes('data-approval-choice'))??null;
  expect(listener).not.toBeNull();
  listener!({isTrusted:false,target:button} as never);
  expect(harness.invoke).not.toHaveBeenCalled();
  const event={isTrusted:true,target:button,preventDefault:vi.fn(),stopImmediatePropagation:vi.fn()};
  listener!(event as never);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(event.stopImmediatePropagation).toHaveBeenCalledOnce();
  expect(harness.invoke).toHaveBeenCalledWith('sessions:confirmHeldCard',{id:'session-123',cardId:'held-123456',choice:'project'});
  expect(button.disabled).toBe(true);
  await vi.waitFor(()=>expect(button.disabled).toBe(false));
  button.hidden=true;
  listener!({isTrusted:true,target:button} as never);
  expect(harness.invoke).toHaveBeenCalledTimes(1);
});
it('requires an isolated trusted gesture for an unattributed exact conversation and card',async()=>{
  const dom=new JSDOM('<!doctype html><div class="approval-inbox-card"><button data-approval-choice="deny" data-conversation-id="chat-unknown-123" data-card-id="card-second-123">Negar</button></div>');
  Object.assign(globalThis,{document:dom.window.document,Element:dom.window.Element,CustomEvent:dom.window.CustomEvent});
  const listeners:EventListener[]=[];
  const add=dom.window.document.addEventListener.bind(dom.window.document);
  vi.spyOn(dom.window.document,'addEventListener').mockImplementation((name,fn,opts)=>{
    if(name==='click'&&opts===true)listeners.push(fn as EventListener);
    add(name,fn,opts);
  });
  vi.resetModules();
  await import('../src/preload/index.js');
  const button=dom.window.document.querySelector<HTMLButtonElement>('button')!;
  const listener=listeners.find(fn=>String(fn).includes('data-approval-choice'))!;
  expect(listener).toBeDefined();
  button.click();
  listener({isTrusted:false,target:button,preventDefault:vi.fn(),stopImmediatePropagation:vi.fn()} as never);
  expect(harness.invoke).not.toHaveBeenCalled();
  listener({isTrusted:true,target:button,preventDefault:vi.fn(),stopImmediatePropagation:vi.fn()} as never);
  expect(harness.invoke).toHaveBeenCalledWith('sessions:confirmHeldCard',{
    conversationId:'chat-unknown-123',cardId:'card-second-123',choice:'deny'
  });
  await vi.waitFor(()=>expect(button.disabled).toBe(false));
});
