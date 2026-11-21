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
  const changeListeners:EventListener[]=[];
  vi.spyOn(dom.window.document,'addEventListener').mockImplementation((name,fn,options)=>{
    if(name==='click'&&options===true)clickListeners.push(fn as EventListener);
    if(name==='change'&&options===true)changeListeners.push(fn as EventListener);
    actualAdd(name,fn,options);
  });
  vi.resetModules();
  await import('../src/preload/index.js');
  const button=dom.window.document.querySelector<HTMLButtonElement>('#apiChatSuspiciousConfirm')!;
  // Five independent isTrusted paths exist: CLI suspicious approval, Company
  // rescue seat transfer, held ChatGPT-web card confirmation and the CEO's closure
  // of an uncertain resume. Select by the
  // exact DOM selector rather than assuming the last registered listener belongs
  // to CLI; retain every original assertion.
  const cliSelector='#apiChatSuspiciousConfirm';
  const clickListener=clickListeners.find(listener=>String(listener).includes(cliSelector));
  expect(clickListeners.length).toBeGreaterThanOrEqual(9);
  expect(clickListeners.some(listener=>String(listener).includes('#setupSlotDetails button[data-slot-save]'))).toBe(true);
  expect(clickListeners.some(listener=>String(listener).includes('data-slot-move-session'))).toBe(true);
  expect(changeListeners.some(listener=>String(listener).includes('#newChatSlot'))).toBe(true);
  expect(clickListeners.some(listener=>String(listener).includes('#resolveUncertainResume'))).toBe(true);
  expect(clickListeners.some(listener=>String(listener).includes('data-approval-choice'))).toBe(true);
  expect(clickListeners.some(listener=>String(listener).includes('#companyRescueSeatTransfers'))).toBe(true);
  expect(clickListeners.some(listener=>String(listener).includes('#companyStaleRescues'))).toBe(true);
  expect(clickListeners.some(listener=>String(listener).includes('#companyMigratedArchives'))).toBe(true);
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

it('does not expose stale rescue mutation in AppApi and only a trusted exact CEO button can request it',async()=>{
  const dom=new JSDOM('<!doctype html><section id="companyStaleRescues"><button data-stale-rescue-token="failed-token-1" data-stale-rescue-input="22222222-2222-4222-8222-222222222222">Close rescue</button></section>');
  const oldCustomEvent=globalThis.CustomEvent;
  Object.assign(globalThis,{document:dom.window.document,Element:dom.window.Element,CustomEvent:dom.window.CustomEvent});
  try{
    const listeners:EventListener[]=[];
    const original=dom.window.document.addEventListener.bind(dom.window.document);
    vi.spyOn(dom.window.document,'addEventListener').mockImplementation((name,fn,options)=>{
      if(name==='click'&&options===true)listeners.push(fn as EventListener);
      original(name,fn,options);
    });
    vi.resetModules();
    await import('../src/preload/index.js');
    const exposed=harness.exposed.mock.calls.at(-1)![1] as Record<string,unknown>;
    expect(Object.keys(exposed).some(key=>/staleRescueTrustedClick|closeStaleUnproven/i.test(key))).toBe(false);
    const action=dom.window.document.querySelector<HTMLButtonElement>('button[data-stale-rescue-token]')!;
    const witness=listeners.find(listener=>String(listener).includes('#companyStaleRescues'))!;
    expect(witness).toBeDefined();
    action.click(); // Browser-generated synthetic clicks have isTrusted=false.
    witness({isTrusted:false,target:action} as never);
    expect(harness.invoke).not.toHaveBeenCalled();
    witness({isTrusted:true,target:action} as never);
    expect(harness.invoke).toHaveBeenCalledWith('marksCompany:staleRescueTrustedClick',{
      token:'failed-token-1',inputId:'22222222-2222-4222-8222-222222222222'
    });
    await vi.waitFor(()=>expect(action.disabled).toBe(false));
  }finally{Object.assign(globalThis,{CustomEvent:oldCustomEvent});}
});

it('migrated archive has its own selector-only trusted click and checked outbox choices, no AppApi mutation',async()=>{
  const dom=new JSDOM('<!doctype html><section id="companyMigratedArchives">'+
    '<div data-migrated-row="11111111-1111-4111-8111-111111111111">'+
    '<input type="checkbox" data-migrated-source="11111111-1111-4111-8111-111111111111" checked>'+
    '<select data-migrated-input="33333333-3333-4333-8333-333333333333"><option value="discard">Descartar</option></select>'+
    '</div><button data-archive-migrated>Arquivar</button></section>');
  const oldCustomEvent=globalThis.CustomEvent;
  Object.assign(globalThis,{document:dom.window.document,Element:dom.window.Element,CustomEvent:dom.window.CustomEvent});
  try{
    const listeners:EventListener[]=[];
    const original=dom.window.document.addEventListener.bind(dom.window.document);
    vi.spyOn(dom.window.document,'addEventListener').mockImplementation((name,fn,options)=>{
      if(name==='click'&&options===true)listeners.push(fn as EventListener);
      original(name,fn,options);
    });
    vi.resetModules();
    await import('../src/preload/index.js');
    const exposed=harness.exposed.mock.calls.at(-1)![1] as Record<string,unknown>;
    expect(Object.keys(exposed).some(key=>/archiveMigratedTrustedClick|archiveMigratedSources/.test(key))).toBe(false);
    const button=dom.window.document.querySelector<HTMLButtonElement>('button[data-archive-migrated]')!;
    const listener=listeners.find(fn=>String(fn).includes('#companyMigratedArchives'))!;
    expect(listener).toBeDefined();
    button.click();
    listener({isTrusted:false,target:button} as never);
    expect(harness.invoke).not.toHaveBeenCalled();
    listener({isTrusted:true,target:button} as never);
    expect(harness.invoke).toHaveBeenCalledWith('marksCompany:archiveMigratedTrustedClick', {items:[{
      sourceSessionId:'11111111-1111-4111-8111-111111111111',
      outbox:[{ id:'33333333-3333-4333-8333-333333333333',action:'discard' }]
    }]});
    await vi.waitFor(()=>expect(button.disabled).toBe(false));
    harness.invoke.mockClear();
    const select=dom.window.document.querySelector<HTMLSelectElement>('select')!;
    select.innerHTML='<option value="keep">Manter pendente</option>'; select.value='keep';
    listener({isTrusted:true,target:button} as never);
    expect(harness.invoke).not.toHaveBeenCalled();
  }finally{Object.assign(globalThis,{CustomEvent:oldCustomEvent});}
});
