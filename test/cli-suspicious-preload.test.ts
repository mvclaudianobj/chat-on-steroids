import { afterEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

const harness=vi.hoisted(()=>({
  invoke:vi.fn(async()=>({ok:true,data:null})),
  exposed:vi.fn()
}));
vi.mock('electron',()=>({
  ipcRenderer:{invoke:harness.invoke,on:vi.fn(),removeListener:vi.fn(),send:vi.fn()},
  contextBridge:{exposeInMainWorld:harness.exposed},
  webUtils:{getPathForFile:vi.fn()}
}));

const oldDocument=globalThis.document,oldElement=globalThis.Element;
afterEach(()=>{
  Object.assign(globalThis,{document:oldDocument,Element:oldElement});
  harness.invoke.mockClear();harness.exposed.mockClear();
});

it('exposes no suspicious approval API and ignores synthetic, hidden, disabled or disconnected clicks',async()=>{
  const dom=new JSDOM('<!doctype html><section id="card"><button id="apiChatSuspiciousConfirm" data-session-id="session-123" data-approval-id="0f1e2d3c-aaaa-4bbb-8ccc-0123456789ab">Approve</button></section>');
  Object.assign(globalThis,{document:dom.window.document,Element:dom.window.Element});
  vi.resetModules();
  await import('../src/preload/index.js');
  const exposed=harness.exposed.mock.calls.at(-1)![1] as Record<string,unknown>;
  expect(Object.keys(exposed)).not.toContain('confirmSuspiciousClick');
  const button=dom.window.document.querySelector<HTMLButtonElement>('#apiChatSuspiciousConfirm')!;
  button.click();
  expect(harness.invoke).not.toHaveBeenCalled();
  button.hidden=true;button.click();
  button.hidden=false;button.disabled=true;button.click();
  button.disabled=false;button.remove();button.click();
  expect(harness.invoke).not.toHaveBeenCalled();
});

it('private preload handler accepts only a trusted click on the visible exact action button',async()=>{
  const dom=new JSDOM('<!doctype html><div id="card"><button id="apiChatSuspiciousConfirm" data-session-id="session-123" data-approval-id="0f1e2d3c-aaaa-4bbb-8ccc-0123456789ab">Approve</button></div>');
  Object.assign(globalThis,{document:dom.window.document,Element:dom.window.Element});
  const actualAdd=dom.window.document.addEventListener.bind(dom.window.document);
  const clickListeners:EventListener[]=[];
  vi.spyOn(dom.window.document,'addEventListener').mockImplementation((name,fn,options)=>{
    if(name==='click'&&options===true)clickListeners.push(fn as EventListener);
    actualAdd(name,fn,options);
  });
  vi.resetModules();
  await import('../src/preload/index.js');
  const button=dom.window.document.querySelector<HTMLButtonElement>('#apiChatSuspiciousConfirm')!;
  // Four independent isTrusted paths exist: CLI suspicious approval, Company
  // rescue seat transfer, held ChatGPT-web card confirmation and the CEO's closure
  // of an uncertain resume. Select by the
  // exact DOM selector rather than assuming the last registered listener belongs
  // to CLI; retain every original assertion.
  const cliSelector='#apiChatSuspiciousConfirm';
  const clickListener=clickListeners.find(listener=>String(listener).includes(cliSelector));
  expect(clickListeners).toHaveLength(4);
  expect(clickListeners.some(listener=>String(listener).includes('#resolveUncertainResume'))).toBe(true);
  expect(clickListeners.some(listener=>String(listener).includes('data-ceo-held-confirm'))).toBe(true);
  expect(clickListeners.some(listener=>String(listener).includes('#companyRescueSeatTransfers'))).toBe(true);
  expect(clickListener).toBeDefined();
  clickListener!({isTrusted:false,target:button} as never);
  expect(harness.invoke).not.toHaveBeenCalled();
  clickListener!({isTrusted:true,target:button} as never);
  expect(harness.invoke).toHaveBeenCalledWith('marksApiChat:confirmSuspiciousClick',{
    sessionId:'session-123',approvalId:'0f1e2d3c-aaaa-4bbb-8ccc-0123456789ab'
  });
  expect(button.disabled).toBe(true);
  await vi.waitFor(()=>expect(button.disabled).toBe(false));
});
