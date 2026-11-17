import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { installInAppDialog, chooseInAppConfirm } from './helpers/inapp-confirm.js';

vi.mock('../src/renderer/workspace-terminal.js',()=>({createWorkspaceTerminal:()=>({
  update:()=>undefined,show:()=>undefined,newTab:()=>true,hide:()=>undefined
})}));
vi.mock('../src/renderer/i18n.js',()=>({t:(value:string,args:unknown[]=[])=>value.replace(/\{(\d+)\}/g,(_,i)=>String(args[Number(i)]??'')),
  onLanguageChange:()=>undefined,ui:()=>undefined}));
import { initRemoteHostsUi } from '../src/renderer/remote-hosts.js';

const original={document:globalThis.document,window:globalThis.window};
let dom:JSDOM;
const hosts=[{id:'11111111-1111-4111-8111-111111111111',name:'marks2',type:'ssh',host:'old.example',port:22,user:'root'}];
let calls:Array<{action:string;payload:any}>;
let trashed:boolean;
let pendingApprovals: Array<{id:string;chat:string;host:string;command:string}>;
let approvalsChanged: ()=>void;
let operationChanged: (event:{profileId:string;state:string;address:'external'|'internal';deadlineAt?:number})=>void;
let installReply: (() => Promise<{ok:boolean}>) | null;
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
beforeEach(async()=>{
  calls=[];
  trashed=false; pendingApprovals=[]; approvalsChanged=()=>undefined; operationChanged=()=>undefined;
  installReply=null;
  dom=new JSDOM('<!doctype html><div id="remoteHosts"><input id="remoteName"><select id="remoteType"><option value="ssh">SSH</option></select><input id="remoteAddress"><input id="remoteInternalAddress"><select id="remotePreferredAddress"><option value="external">External</option><option value="internal">Internal</option></select><input id="remotePort"><input id="remoteUser"><input id="remotePassword"><input id="remoteFolder"><button id="remoteSave">Save</button><button id="remoteNew"></button><h2 id="remoteFormTitle"></h2><button id="remoteUnlock"></button><button id="remotePreview"></button><button id="remoteImport"></button><button id="remoteTerminalClose"></button><p id="remoteMessage"></p><span id="remoteOperationState"></span><span id="remoteOperationDeadline"></span><button id="remoteOperationCancel" hidden></button><div id="remoteRows"></div><div id="remoteTrashRows"></div><div id="remotePreviewRows"></div><div id="remotePending"></div><div id="remoteTerminalMount"></div></div>',{url:'http://localhost'});
  installInAppDialog(dom);
  Object.assign(globalThis,{document:dom.window.document,window:dom.window});
  const api={
    remoteHosts:async(action:string,payload?:any)=>{
      calls.push({action,payload});
      if(action==='list')return {ok:true,data:hosts};
      if(action==='trash')return {ok:true,data:trashed?[{profile:hosts[0],removedAt:Date.now()}]:[]};
      if(action==='pending')return {ok:true,data:pendingApprovals};
      if(action==='impact')return {ok:true,data:{profile:hosts[0],projects:2,passwordSaved:true}};
      if(action==='save')return {ok:true,data:payload};
      if(action==='install' && installReply)return installReply();
      if(action==='restore'){trashed=false;return {ok:true};}
      return {ok:true};
    },
    onRemoteApprovalsChanged:(listener:()=>void)=>{approvalsChanged=listener;return ()=>undefined;},
    onRemoteHostOperation:(listener:typeof operationChanged)=>{operationChanged=listener;return ()=>undefined;},
    onRemoteCredentialNeeded:()=>()=>undefined,
    onRemoteMasterKeyNeeded:()=>()=>undefined
  };
  initRemoteHostsUi(api as any);
  await tick();
});
afterEach(()=>{Object.assign(globalThis,original);dom.window.close();});
const input=(id:string)=>dom.window.document.getElementById(id) as HTMLInputElement;
function edit():void{
  const edit=Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('#remoteRows button'))
    .find(node=>node.textContent==='Edit host')!;
  edit.click();
}
it('shows editing identity and a visible New host / Cancel editing control',()=>{
  edit();
  expect(input('remoteFormTitle').textContent).toContain('marks2');
  expect(input('remoteNew').hidden).toBe(false);
  input('remoteNew').click();
  expect(input('remoteName').value).toBe('');
  expect(input('remoteNew').hidden).toBe(true);
  expect(input('remoteFormTitle').textContent).toBe('New host');
});
it('preserves a host draft and cursor when changing tabs and returning',async()=>{
  edit(); input('remoteName').value='draft name'; input('remoteName').focus();
  dom.window.document.dispatchEvent(new dom.window.CustomEvent('chatmarks:tab-shown',{detail:'chat'}));
  dom.window.document.dispatchEvent(new dom.window.CustomEvent('chatmarks:tab-shown',{detail:'remote-hosts'}));
  await tick();
  expect(input('remoteName').value).toBe('draft name');
  expect(input('remoteNew').hidden).toBe(false);
  expect(dom.window.document.activeElement).toBe(input('remoteName'));
});
it('returns to create mode after a successful save without reusing the edited id',async()=>{
  edit();
  input('remoteName').value='marks2 new label';
  input('remoteSave').click();await tick();await tick();
  expect(calls.find(row=>row.action==='save')?.payload.id).toBe(hosts[0]!.id);
  expect(input('remoteName').value).toBe('');
  expect(input('remoteNew').hidden).toBe(true);
});
it('requires explicit confirmation for an edited address and cancel leaves profile unchanged',async()=>{
  edit();input('remoteName').value='server2';input('remoteAddress').value='changed.example';input('remoteSave').click();await tick();
  const dialog=dom.window.document.querySelector<HTMLDialogElement>('dialog.plugin-dialog')!;
  expect(dialog).not.toBeNull();
  expect(dom.window.document.activeElement?.textContent).toBe('Cancel');
  expect(await chooseInAppConfirm(dom,false)).toContain('marks2');
  await tick();
  expect(calls.some(row=>row.action==='save')).toBe(false);
  expect(input('remoteNew').hidden).toBe(false);
  input('remoteSave').click();await tick();
  await chooseInAppConfirm(dom,true);await tick();
  expect(calls.find(row=>row.action==='save')?.payload.host).toBe('changed.example');
});
it('canceling dangerous removal preserves host, then confirmation removes only after inspection',async()=>{
  const remove=()=>Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('#remoteRows button'))
    .find(node=>node.textContent==='Remove host')!;
  remove().click();await tick();
  expect(dom.window.document.activeElement?.textContent).toBe('Cancel');
  expect(await chooseInAppConfirm(dom,false)).toContain('2 linked project');
  await tick();
  expect(calls.some(row=>row.action==='delete')).toBe(false);
  remove().click();await tick();
  await chooseInAppConfirm(dom,true);await tick();
  expect(calls.some(row=>row.action==='delete')).toBe(true);
});
it('offers Undo removal for the original stable profile id',async()=>{
  trashed=true;
  dom.window.document.dispatchEvent(new dom.window.CustomEvent('chatmarks:tab-shown',{detail:'remote-hosts'}));
  await tick();await tick();
  const undo=Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('#remoteTrashRows button'))
    .find(button=>button.textContent==='Undo removal');
  expect(undo).toBeDefined();
  undo!.click();await tick();await tick();
  expect(calls.find(row=>row.action==='restore')?.payload).toEqual({id:hosts[0]!.id});
});

it('warns on a legacy Company host and rejects new reserved names in the UI',async()=>{
  const row=dom.window.document.querySelector('#remoteRows .setting')!;
  expect(row.textContent).toContain('Rename this host');
  input('remoteName').value='MARKS-CoO';
  input('remoteAddress').value='server.example';
  input('remotePort').value='22';
  input('remoteUser').value='tester';
  input('remoteSave').click();await tick();
  expect(input('remoteMessage').textContent).toContain('reserved for Company employees');
  expect(calls.filter(row=>row.action==='save')).toHaveLength(0);
});
it('has translated core recovery and editing controls in all 12 non-English locales',async()=>{
  for(const locale of ['es','fr','de','pt-BR','pt-PT','ru','tr','vi','zh-CN','zh-TW','ja','ko']){
    const catalog=JSON.parse(await readFile(new URL(`../src/renderer/locales/${locale}.json`,import.meta.url),'utf8')) as Record<string,string>;
    for(const key of ['New host','Editing {0}','Cancel editing / New host','Undo removal',
      'Recently removed hosts (7 days)','Confirm address change','Reuse original ID',
      'This name is reserved for Company employees. Use, for example, server1.',
      'Rename this host: its name is reserved for Company employees.'])
      expect(catalog[key],`${locale}: ${key}`).toBeTruthy();
  }
});

it('keeps typed host fields editable during approval pushes until explicit Review click',async()=>{
  dom.window.document.dispatchEvent(new dom.window.CustomEvent('chatmarks:tab-shown',{detail:'remote-hosts'}));
  edit(); input('remoteAddress').value='still-typing.example'; input('remoteAddress').focus();
  pendingApprovals=[{id:'request-one',chat:'test',host:'fake.example',command:'echo synthetic'}];
  approvalsChanged(); await tick();
  expect(input('remoteAddress').value).toBe('still-typing.example');
  expect(dom.window.document.activeElement).toBe(input('remoteAddress'));
  expect(dom.window.document.querySelector<HTMLDialogElement>('#remoteApprovalBanner')!.open).toBe(false);
  expect(dom.window.document.querySelector('#remotePending')?.textContent).toContain('Review pending remote approvals');
  const review=dom.window.document.querySelector<HTMLButtonElement>('#remotePending button')!;
  review.click();
  expect(dom.window.document.querySelector<HTMLDialogElement>('#remoteApprovalBanner')!.open).toBe(true);
});
it('saves both addresses and the preferred route without overwriting the form during a passive refresh',async()=>{
  input('remoteName').value='different-host';
  input('remoteAddress').value='outside.example';
  input('remoteInternalAddress').value='inside.example';
  input('remotePreferredAddress').value='internal';
  input('remoteUser').value='worker'; input('remotePort').value='22';
  input('remoteAddress').focus();
  approvalsChanged(); await tick();
  expect(input('remoteAddress').value).toBe('outside.example');
  input('remoteSave').click();await tick();await tick();
  expect(calls.find(row=>row.action==='save')?.payload).toMatchObject({
    host:'outside.example',internalHost:'inside.example',preferredAddress:'internal'
  });
});

it('cancel during installation prevents any subsequent key preparation or password retry',async()=>{
  let resolveInstall!: (value:{ok:boolean})=>void;
  installReply=()=>new Promise(resolve=>{resolveInstall=resolve;});
  const install=Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>('#remoteRows button'))
    .find(node=>node.textContent==='Install master key on this host')!;
  install.click();await tick();
  await chooseInAppConfirm(dom,true);await tick();
  expect(calls.filter(row=>row.action==='install')).toHaveLength(1);
  input('remoteOperationCancel').click();await tick();
  expect(calls.some(row=>row.action==='cancel')).toBe(true);
  resolveInstall({ok:false});await tick();await tick();
  expect(calls.filter(row=>row.action==='install')).toHaveLength(1);
  expect(calls.some(row=>row.action==='prepareKey')).toBe(false);
  expect(input('remoteOperationState').textContent).toContain('cancelled');
});

it('shows a live process deadline and clears it when the operation completes',()=>{
  operationChanged({profileId:hosts[0]!.id,state:'running',address:'external',deadlineAt:Date.now()+30_000});
  expect(input('remoteOperationDeadline').textContent).toMatch(/Deadline in 30s/);
  operationChanged({profileId:hosts[0]!.id,state:'completed',address:'external'});
  expect(input('remoteOperationDeadline').textContent).toBe('');
});
