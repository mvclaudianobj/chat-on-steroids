import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getCompany, initCompanyStore, mutateCompany, resetCompanyStoreForTests } from '../src/main/company-store.js';
import { createSession, renameSession, initSessionStore, resetSessionStoreForTests } from '../src/main/session/store.js';
import { registerCompanyIpc } from '../src/main/company-ipc.js';
import { companyApprovalOwner } from '../src/main/company-coo-approval.js';
import { companyChatSuggestions } from '../src/main/company-live.js';
import { indexedSessions } from '../src/main/session/store.js';
import { companyPendingChatBindings, companySeatBindingStatus } from '../src/renderer/company-live-presentation.js';
import { initCompanyLocalGrants, resetCompanyLocalGrantsForTests, readLocalCompanyGrants } from '../src/main/company-local-grants.js';

const native = vi.hoisted(() => ({
  handler: null as null | ((event: unknown, payload: unknown) => Promise<{ok:boolean;data?:unknown;error?:string}>),
  response: 0,
  prompts: [] as string[],
  details: [] as string[],
  dispatches: 0,
  dialogGate: null as Promise<{response:number}> | null,
  dialogEntered: null as (() => void) | null
}));
vi.mock('electron',()=>({
  ipcMain:{handle:(_name:string,fn:typeof native.handler)=>{native.handler=fn;}},
  dialog:{showMessageBox:async(_window:unknown,options:{message:string;detail?:string})=>{
    native.prompts.push(options.message);native.details.push(options.detail??'');native.dialogEntered?.();
    return native.dialogGate ?? {response:native.response};
  }}
}));
vi.mock('../src/main/company-broker.js',()=>({
  createCompanyBroker:()=>({
    dispatch:async()=>{native.dispatches++;throw new Error('Broker denied synthetic owner grant');},
    refresh:async()=>{throw new Error('No broker-bound ticket');},
    review:async()=>{throw new Error('No broker-bound ticket');}
  })
}));
vi.mock('../src/main/company-observability.js',()=>({
  createCompanyObserver:()=>({snapshot:async()=>({at:Date.now(),demo:false,seats:[],events:[],attention:0,statusCounts:{}})})
}));

const frame={};
const contents={isDestroyed:()=>false,mainFrame:frame};
const window={isDestroyed:()=>false,webContents:contents};
const event={sender:contents,senderFrame:frame};
let home='';
const invoke=async(payload:unknown,eventOverride:unknown=event)=>{
  if(!native.handler)throw new Error('Unregistered company handler');
  return native.handler(eventOverride,payload);
};
it('rejects the obsolete direct bindChat IPC without opening native consent', async () => {
  native.prompts=[];
  const result = await invoke({ action: 'bindChat', payload: {
    principal: 'marks-coo', sessionId: '11111111-1111-4111-8111-111111111111'
  } });
  expect(result.ok).toBe(false);
  expect(native.prompts).toEqual([]);
});
beforeAll(()=>registerCompanyIpc(()=>window as never));
beforeEach(async()=>{
  home=await mkdtemp(path.join(os.tmpdir(),'company-live-ipc-'));
  initCompanyStore(home);
  initSessionStore(home);
  initCompanyLocalGrants(home);
  contents.mainFrame=frame;
  native.response=0;native.prompts=[];native.details=[];native.dispatches=0;
  native.dialogGate=null;native.dialogEntered=null;
});
afterEach(async()=>{resetCompanyStoreForTests();resetSessionStoreForTests();resetCompanyLocalGrantsForTests();await rm(home,{recursive:true,force:true});});

it('shows exact proposed seat/chat title, activity and short ids in the native CEO dialog before persisting',async()=>{
  const id='55555555-5555-4555-8555-555555555555',conversationId='66666666-6666-4666-8666-666666666666';
  await createSession({reservedId:id,title:'marks3 — [LIVE3] Synthetic CEO review',conversationId});
  const command={action:'confirmChatBindings',payload:{entries:[{seat:'marks3',sessionId:id,conversationId}]}};
  expect((await invoke(command)).ok).toBe(false);
  expect((await getCompany()).confirmedChatBindings).toEqual({});
  const shown=native.details.at(-1)??'';
  expect(shown).toContain('marks3');
  expect(shown).toContain('marks3 — [LIVE3] Synthetic CEO review');
  expect(shown).toContain('last activity');
  expect(shown).toContain(id.slice(0,8));
  expect(shown).toContain(conversationId.slice(0,8));
  native.response=1;
  const granted=await invoke(command);
  expect(granted.ok).toBe(true);
  expect((await getCompany()).confirmedChatBindings.marks3).toMatchObject({sessionId:id,conversationId,confirmedBy:'ceo'});
  expect((await invoke({action:'confirmChatBindings',payload:{entries:[{seat:'marks3',sessionId:id,conversationId:'changed'}]}})).ok).toBe(false);
});

it('refuses a CEO confirmation when a newer titled session appears during the native dialog without conversationId',async()=>{
  const id='55555555-5555-4555-8555-555555555555',conversationId='66666666-6666-4666-8666-666666666666';
  await createSession({reservedId:id,title:'marks3 — [BEFORE] synthetic',conversationId});
  let release!: (decision:{response:number})=>void;
  native.dialogGate=new Promise(resolve=>{release=resolve;});
  let entered!:()=>void;
  const opened=new Promise<void>(resolve=>{entered=resolve;});native.dialogEntered=entered;
  const request=invoke({action:'confirmChatBindings',payload:{entries:[{seat:'marks3',sessionId:id,conversationId}]}});
  await opened;
  await createSession({reservedId:'99999999-9999-4999-8999-999999999999',title:'marks3 — [DURING] new',conversationId:null});
  release({response:1});
  const result=await request;
  expect(result.ok).toBe(false);
  expect((await getCompany()).confirmedChatBindings).toEqual({});
});

it('keeps the dialog-open cutoff: a session born untitled during consent and titled afterward suspends ownership',async()=>{
  const id='55555555-5555-4555-8555-555555555555',conversationId='66666666-6666-4666-8666-666666666666';
  await createSession({reservedId:id,title:'marks3 — [BEFORE] synthetic',conversationId});
  await new Promise(resolve=>setTimeout(resolve,5));
  let release!: (decision:{response:number})=>void;
  native.dialogGate=new Promise(resolve=>{release=resolve;});
  let entered!:()=>void;
  const opened=new Promise<void>(resolve=>{entered=resolve;});native.dialogEntered=entered;
  const request=invoke({action:'confirmChatBindings',payload:{entries:[{seat:'marks3',sessionId:id,conversationId}]}});
  await opened;
  await new Promise(resolve=>setTimeout(resolve,5));
  const later='99999999-9999-4999-8999-999999999999';
  await createSession({reservedId:later,title:'New chat',conversationId:null});
  release({response:1});
  expect((await request).ok).toBe(true);
  await renameSession(later,'marks3 — [LATE] renamed after consent');
  const current=await getCompany();
  const sessions=await indexedSessions();
  expect(current.confirmedChatBindings.marks3?.confirmedAt).toBeLessThan(sessions.find(row=>row.id===later)!.startedAt);
  expect(current.cooHostApproval.epoch).toBeGreaterThan(0);
  const strict={...current,suggestedChatBindings:companyChatSuggestions(current,sessions,true)};
  expect(companyApprovalOwner(strict,conversationId)).toBeNull();
});

it('lets the COO own a card only after the CEO confirms the exact pair through IPC, and suspends it for a new chat',async()=>{
  // Production: titles suggested marks1..N, the CEO never confirmed, every card was refused.
  const id='77777777-7777-4777-8777-777777777777',conversationId='88888888-8888-4888-8888-888888888888';
  await createSession({reservedId:id,title:'marks2 — [FILA] implementar',conversationId});
  const live=async()=>{const company=await getCompany();return {...company,suggestedChatBindings:companyChatSuggestions(company,await indexedSessions())};};
  let view=await live();
  expect(companySeatBindingStatus(view,'marks2')).toBe('pending');
  expect(companySeatBindingStatus(view,'marks1')).toBe('none');
  const pending=companyPendingChatBindings(view);
  expect(pending).toEqual([{seat:'marks2',sessionId:id,conversationId}]);
  // A suggestion alone owns nothing.
  expect(companyApprovalOwner(view,conversationId)).toBeNull();
  native.response=0;
  expect((await invoke({action:'confirmChatBindings',payload:{entries:pending}})).ok).toBe(false);
  expect(companyApprovalOwner(await live(),conversationId)).toBeNull();
  native.response=1;
  const confirmed=await invoke({action:'confirmChatBindings',payload:{entries:pending}});
  expect(confirmed.ok).toBe(true);
  expect(native.details.at(-1)).toContain('marks2 → marks2 — [FILA] implementar');
  // Persisted on disk, not only in the reply: a fresh store read sees it.
  resetCompanyStoreForTests();initCompanyStore(home);
  view=await live();
  expect(view.confirmedChatBindings.marks2).toMatchObject({sessionId:id,conversationId,confirmedBy:'ceo'});
  expect(companySeatBindingStatus(view,'marks2')).toBe('confirmed');
  expect(companyPendingChatBindings(view)).toEqual([]);
  expect(companyApprovalOwner(view,conversationId)).toEqual({kind:'owned',requestId:null,seat:'marks2'});
  // A newer chat titled for the same seat suspends the confirmation until the CEO confirms again.
  const next='99999999-9999-4999-8999-999999999999',nextChat='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await new Promise(resolve=>setTimeout(resolve,5));
  await createSession({reservedId:next,title:'marks2 — [OUTRA] tarefa',conversationId:nextChat});
  view=await live();
  expect(companySeatBindingStatus(view,'marks2')).toBe('pending');
  expect(companyApprovalOwner(view,conversationId)).toBeNull();
  expect(companyApprovalOwner(view,nextChat)).toBeNull();
  // The CEO can keep the seat on the earlier chat instead: one seat, another candidate, same native dialog.
  expect(view.chatCandidates).toBeUndefined();
  const listed=(await invoke({action:'get'})).data as {chatCandidates:Record<string,Array<{sessionId:string}>>};
  expect(listed.chatCandidates.marks2!.map(row=>row.sessionId)).toEqual([next,id]);
  native.response=1;
  // A chat that is not titled for the seat cannot be linked to it.
  expect((await invoke({action:'confirmChatBindings',payload:{entries:[{seat:'marks3',sessionId:id,conversationId}]}})).ok).toBe(false);
  const relinked=await invoke({action:'confirmChatBindings',payload:{entries:[{seat:'marks2',sessionId:id,conversationId}]}});
  expect(relinked.ok).toBe(true);
  view=await live();
  expect(companySeatBindingStatus(view,'marks2')).toBe('confirmed');
  expect(companyApprovalOwner(view,conversationId)).toEqual({kind:'owned',requestId:null,seat:'marks2'});
  expect(companyApprovalOwner(view,nextChat)).toBeNull();
  // Revoking needs the same native CEO confirmation.
  native.response=0;
  expect((await invoke({action:'revokeConfirmedChatBinding',payload:{seat:'marks2'}})).ok).toBe(false);
  expect((await getCompany()).confirmedChatBindings.marks2).toBeDefined();
  native.response=1;
  expect((await invoke({action:'revokeConfirmedChatBinding',payload:{seat:'marks2'}})).ok).toBe(true);
  expect((await getCompany()).confirmedChatBindings).toEqual({});
});

it('asks explicit native consent for durable grants but denies unproven broker chair even after approval', async () => {
  const request = { action: 'localGrantRequest', payload: { mode: 'agent', scope: 'company-local-read',
    subject: { kind: 'worker', ownerId: '11111111-1111-4111-8111-111111111111',
      runId: '22222222-2222-4222-8222-222222222222', workerId: 'worker-1', conversationId: 'synthetic-chat' },
    requestId: '33333333-3333-4333-8333-333333333333' } };
  expect((await invoke(request)).ok).toBe(false);
  native.response = 1;
  const refused = await invoke(request);
  expect(refused.ok).toBe(false);
  expect(refused.error).toMatch(/attested/);
  expect(native.prompts).toEqual([]); // No native prompt for an unattested broker identity.
  expect((await readLocalCompanyGrants()).grants).toEqual([]);
  expect((await invoke({ action: 'localGrants' })).ok).toBe(true);
  expect(await invoke({ action: 'localGrantRevoke', payload: { id: request.payload.requestId } }))
    .toMatchObject({ ok: false, error: 'Unknown local grant ID' });
});

it('does not restore a revoked worker grant from consent already pending in a native dialog', async () => {
  // Main-only attestation is synthetic here; production has no external attestation.
  const subject = { kind:'worker' as const, ownerId:'11111111-1111-4111-8111-111111111111',
    runId:'22222222-2222-4222-8222-222222222222',workerId:'worker-1',conversationId:'synthetic-chat' };
  const proof = { local:true as const, verified:true as const, subject };
  const payload = { mode:'agent' as const, scope:'company-local-read' as const, subject,
    requestId:'33333333-3333-4333-8333-333333333333' };
  registerCompanyIpc(()=>window as never,async()=>proof);
  try {
    native.response=1;
    const first=await invoke({action:'localGrantRequest',payload});
    expect(first.ok).toBe(true);
    const id=(first.data as {id:string}).id;
    expect((await readLocalCompanyGrants()).grants).toHaveLength(1);
    const repeated = await invoke({action:'localGrantRequest',payload:{...payload,
      requestId:'55555555-5555-4555-8555-555555555555'}});
    expect(repeated).toMatchObject({ok:true,data:{authorized:true,id}});
    expect(native.prompts).toHaveLength(1); // Persistent exact-scope grant: no second dialog.
    let release!: (value:{response:number})=>void;
    native.dialogGate=new Promise(resolve=>{release=resolve;});
    let arrived!:()=>void;
    const opened=new Promise<void>(resolve=>{arrived=resolve;});
    native.dialogEntered=arrived;
    const pending=invoke({action:'localGrantRequest',payload:{...payload,scope:'company-local-triage',
      requestId:'44444444-4444-4444-8444-444444444444'}});
    await opened;
    const [revokedA, revokedB] = await Promise.all([
      invoke({action:'localGrantRevoke',payload:{id}}),
      invoke({action:'localGrantRevoke',payload:{id}})
    ]);
    expect([revokedA, revokedB]).toEqual([
      expect.objectContaining({ok:true,data:true}),
      expect.objectContaining({ok:true,data:true})
    ]);
    expect((await readLocalCompanyGrants()).audit.filter(row =>
      row.action === 'revoke' && row.reason === id)).toHaveLength(1);
    expect((await readLocalCompanyGrants()).grants).toHaveLength(0);
    release({response:1});
    const stale=await pending;
    expect(stale.ok).toBe(false);
    expect(stale.error).toMatch(/authorization changed/i);
    expect((await readLocalCompanyGrants()).grants).toHaveLength(0);
  } finally {
    native.dialogGate=null;native.dialogEntered=null;
    registerCompanyIpc(()=>window as never);
  }
});

describe('Company activation through the actual main IPC boundary with synthetic broker',()=>{
  it('requires main frame and native CEO confirmation before creating any backup or live state',async()=>{
    await mutateCompany('demo',undefined);
    expect((await invoke({action:'activateReal',consent:true},{sender:{},senderFrame:frame})).ok).toBe(false);
    expect((await invoke({action:'activateReal'})).ok).toBe(false);
    expect((await invoke({action:'activateReal',consent:true})).ok).toBe(false);
    expect((await getCompany()).demo).toBe(true);
    expect(await readdir(path.join(home,'company'))).toEqual(['company.json']);
    native.response=1;
    const stale=invoke({action:'activateReal',consent:true});
    contents.mainFrame={};
    expect((await stale).ok).toBe(false);
    expect((await getCompany()).demo).toBe(true);
    contents.mainFrame=frame;
    const result=await invoke({action:'activateReal',consent:true});
    expect(result.ok).toBe(true);
    expect((await getCompany())).toMatchObject({demo:false,requests:[],meetings:[]});
    expect(native.prompts).toEqual(expect.arrayContaining([expect.stringContaining('EMPTY real company')]));
  });
  it('can restore an untouched demo with fresh native consent; refuses after real work or broker denial',async()=>{
    await mutateCompany('demo',undefined);
    native.response=1;
    await invoke({action:'activateReal',consent:true});
    native.response=0;
    expect((await invoke({action:'restoreDemo',consent:true})).ok).toBe(false);
    expect((await getCompany()).demo).toBe(false);
    native.response=1;
    expect((await invoke({action:'restoreDemo',consent:true})).ok).toBe(true);
    expect((await getCompany()).demo).toBe(true);
    await invoke({action:'activateReal',consent:true});
    const created=await mutateCompany('create',{title:'Real candidate',project:'Fixture',owner:'marks-coo',
      origin:'ceo',acceptance:'Review task',engine:'chatgpt',model:'test',tokenBudget:100,timeBudgetMinutes:5,dueAt:null});
    const id=created.requests[0]!.id;
    const assigned=await invoke({action:'prepare',payload:{id,seat:'marks2'}});
    expect(assigned.ok).toBe(true);
    expect((await getCompany()).requests[0]).toMatchObject({status:'assigned',seat:'marks2'});
    const denied=await invoke({action:'dispatch',payload:{id,consent:true}});
    expect(denied).toMatchObject({ok:false,error:'Broker denied synthetic owner grant'});
    expect(native.dispatches).toBe(1);
    expect((await getCompany()).requests[0]).toMatchObject({status:'assigned'});
    expect((await getCompany()).requests[0]?.execution).toBeUndefined();
    expect((await invoke({action:'restoreDemo',consent:true})).ok).toBe(false);
  });
});
