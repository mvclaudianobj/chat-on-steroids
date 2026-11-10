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
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
beforeEach(async()=>{
  calls=[];
  trashed=false;
  dom=new JSDOM('<!doctype html><div id="remoteHosts"><input id="remoteName"><select id="remoteType"><option value="ssh">SSH</option></select><input id="remoteAddress"><input id="remotePort"><input id="remoteUser"><input id="remotePassword"><input id="remoteFolder"><button id="remoteSave">Save</button><button id="remoteNew"></button><h2 id="remoteFormTitle"></h2><button id="remoteUnlock"></button><button id="remotePreview"></button><button id="remoteImport"></button><button id="remoteTerminalClose"></button><p id="remoteMessage"></p><div id="remoteRows"></div><div id="remoteTrashRows"></div><div id="remotePreviewRows"></div><div id="remotePending"></div><div id="remoteTerminalMount"></div></div>',{url:'http://localhost'});
  installInAppDialog(dom);
  Object.assign(globalThis,{document:dom.window.document,window:dom.window});
  const api={
    remoteHosts:async(action:string,payload?:any)=>{
      calls.push({action,payload});
      if(action==='list')return {ok:true,data:hosts};
      if(action==='trash')return {ok:true,data:trashed?[{profile:hosts[0],removedAt:Date.now()}]:[]};
      if(action==='pending')return {ok:true,data:[]};
      if(action==='impact')return {ok:true,data:{profile:hosts[0],projects:2,passwordSaved:true}};
      if(action==='save')return {ok:true,data:payload};
      if(action==='restore'){trashed=false;return {ok:true};}
      return {ok:true};
    },
    onRemoteApprovalsChanged:()=>()=>undefined,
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
it('resets identity and inputs when leaving and returning to the Hosts tab',async()=>{
  edit();
  dom.window.document.dispatchEvent(new dom.window.CustomEvent('chatmarks:tab-shown',{detail:'chat'}));
  dom.window.document.dispatchEvent(new dom.window.CustomEvent('chatmarks:tab-shown',{detail:'remote-hosts'}));
  await tick();
  expect(input('remoteName').value).toBe('');
  expect(input('remoteNew').hidden).toBe(true);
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
