vi.mock('../src/main/linux-secret-service.js', () => ({ readUnlockedSafeStorageItems: async () => [] }));
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const harness=vi.hoisted(()=>{
  const handlers=new Map<string,(event:unknown,payload:unknown)=>Promise<unknown>>();
  const contents={mainFrame:{},isDestroyed:()=>false,send:vi.fn()};
  const electron={
    ipcMain:{handle:vi.fn((key:string,cb:(event:unknown,payload:unknown)=>Promise<unknown>)=>{handlers.set(key,cb);})},
    ipcRenderer:{invoke:vi.fn(async(key:string,payload:unknown)=>{
      const handler=handlers.get(key);
      if(!handler)throw new Error('Unregistered IPC action: '+key);
      return handler({sender:contents,senderFrame:contents.mainFrame},payload);
    }),on:vi.fn(),removeListener:vi.fn()},
    contextBridge:{exposeInMainWorld:vi.fn()},
    webUtils:{getPathForFile:vi.fn()},
    dialog:{showOpenDialog:vi.fn()},
  };
  return {handlers,contents,electron};
});
const installHarness = vi.hoisted(() => ({
  ready: false, writeFails: false, calls: [] as string[],
  blocked: false, vaultGate: null as Promise<void> | null, vaultReached: vi.fn(),
  install: vi.fn(async () => { installHarness.calls.push('remote-install'); })
}));
vi.mock('electron',()=>harness.electron);
vi.mock('../src/main/markspanel-auth.js',()=>({markspanelAccessBlocked:()=>installHarness.blocked}));
vi.mock('../src/main/platform.js',async(original)=>{
  const actual=await original<typeof import('../src/main/platform.js')>();
  return {...actual,requireMarksFeature:vi.fn()};
});
vi.mock('../src/main/projects.js',()=>({listProjects:vi.fn(async()=>[]),addRemoteProject:vi.fn()}));
vi.mock('../src/main/marks-vault.js',async(original)=>{
  const existing=await original<typeof import('../src/main/marks-vault.js')>();
  return {...existing,
    vaultStatus:vi.fn(async()=>({ready:installHarness.ready,count:0,created:installHarness.ready})),
    putVaultLocal:vi.fn(async()=>{
      installHarness.calls.push('vault-write');
      if(installHarness.writeFails)throw new Error('simulated vault write failure');
      if(installHarness.vaultGate) { installHarness.vaultReached(); await installHarness.vaultGate; }
    })};
});
vi.mock('../src/main/remote/hosts.js',async(original)=>{
  const existing=await original<typeof import('../src/main/remote/hosts.js')>();
  return {...existing,installMasterKeyWithPassword:installHarness.install};
});

import { registerRemoteHostsIpc } from '../src/main/remote/hosts-ipc.js';
import { listRemoteHosts, remoteHostsFileForTests } from '../src/main/remote/hosts.js';
let dir:string;

beforeEach(async()=>{
  installHarness.ready=false;
  installHarness.writeFails=false;
  installHarness.blocked=false;
  installHarness.vaultGate=null;
  installHarness.calls=[];
  installHarness.install.mockClear();
  dir=await mkdtemp(path.join(os.tmpdir(),'marks-host-preload-ipc-'));
  remoteHostsFileForTests(path.join(dir,'remote-hosts.json'));
  harness.handlers.clear();
  registerRemoteHostsIpc(()=>({isDestroyed:()=>false,webContents:harness.contents}) as never);
});
afterEach(async()=>{await rm(dir,{recursive:true,force:true});});

it('routes create, impact, trash, remove and restore through the real preload filter into registered IPC handlers',async()=>{
  vi.resetModules();
  await import('../src/preload/index.js');
  const api=vi.mocked(harness.electron.contextBridge.exposeInMainWorld).mock.calls.at(-1)![1] as {
    remoteHosts:(action:string,payload?:unknown)=>Promise<{ok:boolean;data?:any;error?:string}>;
  };
  const create=await api.remoteHosts('save',{name:'Lab',type:'ssh',host:'test.example',port:22,user:'worker'});
  expect(create.ok).toBe(true);
  const id=create.data.id as string;
  expect(await listRemoteHosts()).toMatchObject([{id,name:'Lab'}]);
  const impact=await api.remoteHosts('impact',{id});
  expect(impact).toMatchObject({ok:true,data:{profile:{id},projects:0,passwordSaved:null}});
  expect((await api.remoteHosts('trash')).data).toEqual([]);
  expect((await api.remoteHosts('delete',{id})).ok).toBe(true);
  expect(await listRemoteHosts()).toEqual([]);
  expect((await api.remoteHosts('trash')).data).toMatchObject([{profile:{id}}]);
  const restored=await api.remoteHosts('restore',{id});
  expect(restored).toMatchObject({ok:true,data:{id}});
  expect(await listRemoteHosts()).toMatchObject([{id,name:'Lab'}]);
  expect((await api.remoteHosts('trash')).data).toEqual([]);
  expect(await api.remoteHosts('malicious')).toMatchObject({ok:false,error:'Unknown remote action'});
  expect(harness.handlers.has('remoteHosts:malicious')).toBe(false);
});

it('rejects a reserved Company host name in the main IPC, with a readable error',async()=>{
  const handler=harness.handlers.get('remoteHosts:save')!;
  for(const name of ['marks1','MARKS-CTO','mArKs33']){
    const result=await handler({sender:harness.contents,senderFrame:harness.contents.mainFrame},
      {name,type:'ssh',host:'server.example',port:22,user:'tester'}) as {ok:boolean,error?:string};
    expect(result).toMatchObject({ok:false,error:expect.stringContaining('reserved for Company employees')});
  }
  expect(await listRemoteHosts()).toEqual([]);
});

const legacy={id:'11111111-1111-4111-8111-111111111111',name:'marks3',
  type:'ssh' as const,host:'fixture.invalid',port:22,user:'synthetic'};
async function ipcApi() {
  vi.resetModules();
  await import('../src/preload/index.js');
  return vi.mocked(harness.electron.contextBridge.exposeInMainWorld).mock.calls.at(-1)![1] as {
    remoteHosts:(action:string,payload?:unknown)=>Promise<{ok:boolean;data?:unknown;error?:string}>;
  };
}
it('IPC install with remember persists existing legacy profile identity before remote change',async()=>{
  await writeFile(path.join(dir,'remote-hosts.json'),JSON.stringify([legacy]));
  installHarness.ready=true;
  const api=await ipcApi();
  const result=await api.remoteHosts('install',{name:legacy.name,password:'fixture-password',remember:true,operationId:'11111111-1111-4111-8111-111111111111'});
  expect(result).toMatchObject({ok:true,data:true});
  expect(installHarness.calls).toEqual(['vault-write','remote-install']);
  expect(installHarness.install).toHaveBeenCalledWith(expect.objectContaining({id:legacy.id,name:legacy.name}),
    'fixture-password', {}, '11111111-1111-4111-8111-111111111111');
  expect(await listRemoteHosts()).toEqual([legacy]);
});
it('does not install an SSH key after MarksPanel proof is lost while saving a remembered password',async()=>{
  await writeFile(path.join(dir,'remote-hosts.json'),JSON.stringify([legacy]));
  installHarness.ready=true;
  let release!: () => void;
  let entered!: () => void;
  installHarness.vaultGate=new Promise<void>(resolve=>{release=resolve;});
  const reached=new Promise<void>(resolve=>{entered=resolve;});
  installHarness.vaultReached.mockImplementationOnce(()=>entered());
  const operation=(await ipcApi()).remoteHosts('install',{name:legacy.name,password:'fixture-password',remember:true,operationId:'11111111-1111-4111-8111-111111111111'});
  await reached;
  installHarness.blocked=true;
  release();
  const response=await operation;
  expect(response).toMatchObject({ok:false});
  expect(installHarness.calls).toEqual(['vault-write']);
  expect(installHarness.install).not.toHaveBeenCalled();
});
it('IPC install with remember refuses locked Cofre before any remote change',async()=>{
  await writeFile(path.join(dir,'remote-hosts.json'),JSON.stringify([legacy]));
  const result=await (await ipcApi()).remoteHosts('install',{name:legacy.name,password:'fixture-password',remember:true,operationId:'11111111-1111-4111-8111-111111111111'});
  expect(result).toMatchObject({ok:false});
  expect(installHarness.calls).toEqual([]);
  expect(await listRemoteHosts()).toEqual([legacy]);
});
it('IPC install with remember refuses a vault write failure before remote change',async()=>{
  await writeFile(path.join(dir,'remote-hosts.json'),JSON.stringify([legacy]));
  installHarness.ready=true;
  installHarness.writeFails=true;
  const result=await (await ipcApi()).remoteHosts('install',{name:legacy.name,password:'fixture-password',remember:true,operationId:'11111111-1111-4111-8111-111111111111'});
  expect(result).toMatchObject({ok:false});
  expect(installHarness.calls).toEqual(['vault-write']);
  expect(await listRemoteHosts()).toEqual([legacy]);
});
it('IPC install without remember still permits one-time password with Cofre locked',async()=>{
  await writeFile(path.join(dir,'remote-hosts.json'),JSON.stringify([legacy]));
  const result=await (await ipcApi()).remoteHosts('install',{name:legacy.name,password:'fixture-password',remember:false,operationId:'11111111-1111-4111-8111-111111111111'});
  expect(result).toMatchObject({ok:true,data:true});
  expect(installHarness.calls).toEqual(['remote-install']);
  expect(await listRemoteHosts()).toEqual([legacy]);
});
