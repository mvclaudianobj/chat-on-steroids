import { beforeEach, expect, it, vi } from 'vitest';

const fixtures=vi.hoisted(()=>({
  session:{conversationId:'11111111-2222-4333-8444-555555555555',
    projectId:'22222222-3333-4444-8555-666666666666',endedAt:null as number|null,
    activeTurnId:'turn-A',slot:1 as const,slotAuthorityEpoch:'slot-epoch-A',
    origin:{kind:'worker',agentId:'marks2'}},
  live:{conversationId:'11111111-2222-4333-8444-555555555555',
    projectId:'22222222-3333-4444-8555-666666666666',ended:false,turnId:'turn-A',
    slot:1 as const,slotAuthorityEpoch:'slot-epoch-A'},
  seat:'marks2' as string|null,revision:1,profileExists:true,correlated:true,
  ledger:null as unknown, revocations:null as unknown
}));

vi.mock('../src/main/durable.js',()=>({
  readDurable:vi.fn(async(key:string)=>key==='approval-project-revocations'
    ? fixtures.revocations : fixtures.ledger),
  writeDurableNow:vi.fn(async(key:string,rows:unknown)=>{
    if(key==='approval-project-revocations') fixtures.revocations=structuredClone(rows);
    else fixtures.ledger=structuredClone(rows);
  }),
  writeDurableNowIf:vi.fn(async(_key:string,rows:unknown,guard:()=>boolean,sync:boolean)=>{
    if(!sync||!guard())return false;
    fixtures.ledger=structuredClone(rows);return true;
  })
}));

vi.mock('../src/main/session/correlation.js',()=>({requestCorrelation:vi.fn((id:string)=>
  fixtures.correlated&&/^workflow-grant-000[12]$/.test(id)?{requestId:id,sessionId:'session-project-123',
    conversationId:fixtures.session.conversationId,tool:'exec_command',messageId:'message-001',
    observedAt:Date.now()}:null)}));
vi.mock('../src/main/linux-secret-service.js',()=>({secretServiceAvailable:vi.fn(async()=>false)}));

vi.mock('../src/main/session/store.js',()=>({
  getSession:vi.fn(async()=>fixtures.session),indexedSessions:vi.fn(async()=>[]),
  peekSessionApprovalIdentity:vi.fn(()=>fixtures.live),sessionIdentityRevision:vi.fn(()=>fixtures.revision)
}));
vi.mock('../src/main/projects.js',()=>({listProjects:vi.fn(async()=>
  fixtures.profileExists?[{id:fixtures.session.projectId,ungrouped:false}]:[])}));
vi.mock('../src/main/company-store.js',()=>({
  getCompany:vi.fn(async()=>({})),
  companyAuthoritySnapshot:vi.fn(()=>({revision:fixtures.revision,snapshot:{
    confirmedChatBindings:{marks2:{sessionId:'session-project-123',
      conversationId:fixtures.session.conversationId,confirmedBy:'ceo'}},
    cooHostApproval:{riskTerms:[]},
    company:{seats:['marks2']}
  }}))
}));
vi.mock('../src/main/company-live.js',()=>({companyChatSuggestions:vi.fn(()=>({}))}));
vi.mock('../src/main/approval-blanket.js',()=>({
  confirmedBlanketSeatProof:vi.fn((_snapshot:unknown,_suggested:unknown,identity:{sessionId:string;conversationId:string})=>
    fixtures.seat?{seat:fixtures.seat,sessionId:identity.sessionId,conversationId:identity.conversationId}:null),
  confirmedBlanketSeatProofCurrent:vi.fn((snapshot:{revision:number}|null,proof:{seat:string},_identity:unknown,
    revision:number,sessionRevision:number)=>!!snapshot&&snapshot.revision===revision&&fixtures.revision===sessionRevision&&fixtures.seat===proof.seat)
}));

import { resolveProjectApprovalScope } from '../src/main/approval-project-scope.js';
import { consumeProjectApproval, rememberProjectApproval,
  resetProjectApprovalGrantsForTests } from '../src/main/approval-project-grants.js';
import { noteApprovalMcpIngress, noteApprovalMcpDispatch, noteApprovalMcpHandlerRan,
  resetApprovalMcpProofForTests } from '../src/main/approval-mcp-proof.js';

const card={id:'native-card-1',nativeRequestId:'provider-call-ABCD',
  lines:['Chat Marks Core','Tool: exec_command','cmd: git status'],
  raw:'Chat Marks Core Tool: exec_command cmd: git status',complete:true,allow:true,
  structuredTool:{connector:'chat-marks-core',tool:'exec_command',command:'git status'}};
const sessionId='session-project-123';
const conversationId='11111111-2222-4333-8444-555555555555';

beforeEach(()=>{
  fixtures.session.projectId='22222222-3333-4444-8555-666666666666';
  fixtures.session.conversationId=conversationId;
  fixtures.session.endedAt=null;fixtures.session.activeTurnId='turn-A';
  fixtures.session.origin={kind:'worker',agentId:'marks2'};
  fixtures.live.projectId=fixtures.session.projectId;
  fixtures.live.conversationId=conversationId;
  fixtures.live.turnId='turn-A';fixtures.live.ended=false;
  fixtures.live.slot=1;fixtures.live.slotAuthorityEpoch='slot-epoch-A';
  fixtures.seat='marks2';fixtures.revision=1;fixtures.profileExists=true;fixtures.correlated=true;
  fixtures.ledger=null;fixtures.revocations=null;resetProjectApprovalGrantsForTests();
  resetApprovalMcpProofForTests();
  noteApprovalMcpIngress('workflow-grant-0001',card.nativeRequestId,'core',1,'default',
    'exec_command',{cmd:'git status'});
  noteApprovalMcpDispatch('workflow-grant-0001','core','exec_command',{cmd:'git status'},'default');
  noteApprovalMcpHandlerRan('workflow-grant-0001');
});

it('fences a confirmed Company seat grant when project, turn or binding revision changes',async()=>{
  const resolved=await resolveProjectApprovalScope(sessionId,conversationId,card);
  expect(resolved?.scope).toMatchObject({projectId:fixtures.session.projectId,agent:'seat-marks2',
    connector:'chat-marks-core',tool:'exec_command',action:'git-status'});
  expect(resolved?.current()).toBe(true);
  fixtures.live.projectId='33333333-3333-4333-8333-333333333333';
  expect(resolved?.current()).toBe(false);
  fixtures.live.projectId=fixtures.session.projectId;
  fixtures.live.turnId='turn-B';
  expect(resolved?.current()).toBe(false);
  fixtures.live.turnId='turn-A';
  fixtures.revision++;
  expect(resolved?.current()).toBe(false);
});

it('refuses missing projects, absent native request identity, retired workers and session mismatch',async()=>{
  fixtures.profileExists=false;
  expect(await resolveProjectApprovalScope(sessionId,conversationId,card)).toBeNull();
  fixtures.profileExists=true;
  expect(await resolveProjectApprovalScope(sessionId,conversationId,{...card,nativeRequestId:undefined})).toBeNull();
  fixtures.session.endedAt=Date.now();
  expect(await resolveProjectApprovalScope(sessionId,conversationId,card)).toBeNull();
  fixtures.session.endedAt=null;
  expect(await resolveProjectApprovalScope(sessionId,'different-chat-1234',card)).toBeNull();
});

it('P1: React may claim read while MCP actually executed a different command; no reusable scope',async()=>{
  resetApprovalMcpProofForTests();
  noteApprovalMcpIngress('workflow-grant-0001',card.nativeRequestId,'core',1,'default',
    'exec_command',{cmd:'git diff'});
  noteApprovalMcpDispatch('workflow-grant-0001','core','exec_command',{cmd:'git diff'},'default');
  noteApprovalMcpHandlerRan('workflow-grant-0001');
  expect(await resolveProjectApprovalScope(sessionId,conversationId,card)).toBeNull();
  fixtures.correlated=false;
  expect(await resolveProjectApprovalScope(sessionId,conversationId,card)).toBeNull();
});

it('P1: no tool-call correlation leaves the native card on manual approval',async()=>{
  fixtures.correlated=false;
  expect(await resolveProjectApprovalScope(sessionId,conversationId,card)).toBeNull();
});

it('P1: two independently confirmed native MCP invocations create and consume one durable grant',async()=>{
  const original = await resolveProjectApprovalScope(sessionId,conversationId,card);
  expect(original?.current()).toBe(true);
  const grant = await rememberProjectApproval(original!.scope,[],false,original!.current);
  expect(grant.uses).toBe(0);
  const second = {...card,id:'native-card-2',nativeRequestId:'provider-call-XYZ2',
    structuredTool:{...card.structuredTool,command:'git status --short'}};
  // First native invocation has finished and supplies no authority for B.
  expect(await resolveProjectApprovalScope(sessionId,conversationId,second)).toBeNull();
  noteApprovalMcpIngress('workflow-grant-0002',second.nativeRequestId,'core',1,'default',
    'exec_command',{cmd:'git status --short'});
  noteApprovalMcpDispatch('workflow-grant-0002','core','exec_command',{cmd:'git status --short'},'default');
  noteApprovalMcpHandlerRan('workflow-grant-0002');
  const current = await resolveProjectApprovalScope(sessionId,conversationId,second);
  expect(current?.scope).toEqual(original!.scope);
  expect(await consumeProjectApproval(current!.scope,second,current!.current))
    .toMatchObject({grantId:grant.id});
  expect(await consumeProjectApproval(current!.scope,second,current!.current)).toBeNull();
  resetApprovalMcpProofForTests();
  expect(current!.current()).toBe(false);
});
