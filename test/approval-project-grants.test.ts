import { beforeEach, expect, it, vi } from 'vitest';
const store = vi.hoisted(() => ({
  rows: null as unknown, revocations: null as unknown,
  writes: 0, revocationWrites: 0, fail: false, failRevocations: false,
  failNextRevocationWrites: 0,
  beforeCommit: null as null | (() => void),
  strictRead: false
}));
vi.mock('../src/main/durable.js',() => ({
  readDurable: vi.fn(async (key: string, options?: {strict?:boolean}) => {
    store.strictRead = !!options?.strict;
    return key === 'approval-project-revocations' ? store.revocations : store.rows;
  }),
  writeDurableNow: vi.fn(async (key: string, rows: unknown) => {
    if (key === 'approval-project-revocations') {
      if (store.failRevocations || store.failNextRevocationWrites-- > 0)
        throw Error('synthetic revocation store error');
      store.revocations = structuredClone(rows); store.revocationWrites++;
      return;
    }
    if (store.fail) throw Error('synthetic durable store error');
    store.rows = structuredClone(rows); store.writes++;
  }),
  writeDurableNowIf: vi.fn(async (_key: string, rows: unknown,
    check: () => boolean, synchronous: boolean) => {
    expect(synchronous).toBe(true);
    // Mirror the real durable boundary: the write of the temp file yields,
    // then an immediate synchronous guard+publish runs in one turn.
    await Promise.resolve();
    store.beforeCommit?.();
    if (!check()) return false;
    if (store.fail) throw Error('synthetic durable store error');
    store.rows = structuredClone(rows); store.writes++;
    return true;
  })
}));
import {
  approvalGrantScope, cardApprovalKind, consumeProjectApproval, projectApprovalGrants,
  projectGrantStillActive, rememberProjectApproval, rememberUntilRestartApproval, resetProjectApprovalGrantsForTests,
  revokeProjectApproval, rememberGlobalUntilRestartApproval, globalUntilRestartApproval,
  globalUntilRestartApprovalSource, globalUntilRestartApprovalStillActive, revokeGlobalUntilRestartApproval
} from '../src/main/approval-project-grants.js';

const projectA = '11111111-1111-4111-8111-111111111111';
const projectB = '22222222-2222-4222-8222-222222222222';
const card = (nativeRequestId: string, tool = 'exec_command', command = 'git status') => ({
  id: `card-${nativeRequestId}`, nativeRequestId,
  lines: ['Chat Marks Core','Tool: '+tool,'cmd: '+command],
  raw: `Chat Marks Core Tool: ${tool} cmd: ${command}`,complete:true,allow:true,
  structuredTool: {connector:'chat-marks-core',tool,command}
});
beforeEach(() => {store.rows=null;store.revocations=null;store.writes=0;
  store.revocationWrites=0;store.fail=false;store.failRevocations=false;
  store.failNextRevocationWrites=0;
  store.beforeCommit=null;store.strictRead=false;resetProjectApprovalGrantsForTests();});

it('remembers the first CEO grant durably, authorizes the second native request once, and counts it',async()=>{
  const first=card('provider-call-A111');
  const second=card('provider-call-B222');
  const scope=approvalGrantScope(projectA,'seat-marks2',first)!;
  expect(scope).toMatchObject({projectId:projectA,agent:'seat-marks2',
    connector:'chat-marks-core',tool:'exec_command',action:'git-status'});
  const saved=await rememberProjectApproval(scope,[],false,()=>true);
  expect(saved.uses).toBe(0);
  expect(saved.suspiciousCategories).toEqual([]);
  expect(await consumeProjectApproval(scope,second,()=>true)).toMatchObject({grantId:saved.id});
  expect(await consumeProjectApproval(scope,second,()=>true)).toBeNull();
  expect((await projectApprovalGrants())[0]).toMatchObject({uses:1,lastUsedAt:expect.any(Number)});
  expect(JSON.stringify(await projectApprovalGrants())).not.toContain('provider-call-B222');
  resetProjectApprovalGrantsForTests();
  expect((await projectApprovalGrants())[0]?.id).toBe(saved.id);
  expect(store.strictRead).toBe(true);
  expect(await consumeProjectApproval(scope,second,()=>true)).toBeNull();
  expect(await consumeProjectApproval(scope,card('provider-call-C333'),()=>true)).toMatchObject({grantId:saved.id});
});

it('keeps an until-restart action rule in memory, bound to the same action and slot profile',async()=>{
  const first=card('provider-call-RESTART1');
  const scope=approvalGrantScope(projectA,'owner',first,{slot:2,setupProfileId:'profile-two'})!;
  const saved=await rememberUntilRestartApproval(scope,[],false,()=>true);
  expect(saved.scopeType).toBe('until-restart');
  expect(store.rows).toBeNull();
  const sameActionInAnotherProject={...scope,projectId:projectB,agent:'owner'};
  const next=card('provider-call-RESTART2');
  expect(await consumeProjectApproval(sameActionInAnotherProject,next,()=>true)).toMatchObject({grantId:saved.id});
  expect(await consumeProjectApproval(sameActionInAnotherProject,next,()=>true)).toBeNull();
  expect(await consumeProjectApproval({...sameActionInAnotherProject,setupProfileId:'other-profile'},
    card('provider-call-RESTART3'),()=>true)).toBeNull();
  expect(projectGrantStillActive(saved.id,sameActionInAnotherProject)).toBe(true);
  expect(await revokeProjectApproval(saved.id)).toBe(true);
  expect(projectGrantStillActive(saved.id,sameActionInAnotherProject)).toBe(false);
  resetProjectApprovalGrantsForTests();
  expect((await projectApprovalGrants()).some(row=>row.id===saved.id)).toBe(false);
});

it('keeps app-wide approval in memory only, hides its source identity from the view, and revokes by exact grant id',()=>{
  const conversationId='aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const cardId='global-card-1234';
  const grant=rememberGlobalUntilRestartApproval(()=>true,conversationId,cardId);
  expect(grant).toMatchObject({scopeType:'global-until-restart',uses:0,lastUsedAt:null});
  expect(globalUntilRestartApproval()).toEqual(grant);
  expect(globalUntilRestartApprovalSource(grant.id)).toEqual({conversationId,cardId});
  expect(store.rows).toBeNull();
  expect(globalUntilRestartApprovalStillActive(grant.id)).toBe(true);
  expect(revokeGlobalUntilRestartApproval('77777777-7777-4777-8777-777777777777')).toBe(false);
  expect(revokeGlobalUntilRestartApproval(grant.id)).toBe(true);
  expect(globalUntilRestartApprovalStillActive(grant.id)).toBe(false);
  expect(globalUntilRestartApprovalSource(grant.id)).toBeNull();
  const next=rememberGlobalUntilRestartApproval(()=>true,conversationId,'global-card-5678');
  resetProjectApprovalGrantsForTests();
  expect(globalUntilRestartApproval()).toBeNull();
  expect(globalUntilRestartApprovalStillActive(next.id)).toBe(false);
});

it('P1: remembers a real-format pt-BR card without Tool text, ignores long description and isolates tool and risk', async()=>{
  const portuguese = (id: string, tool = 'exec_command', command = 'git status',
    description = 'Executa um comando local para inspecionar o estado do repositório.') => ({
    id:`card-${id}`,nativeRequestId:id,
    lines:['Chat Marks Core (marcos)',
      'Permitir que o ChatGPT use Chat Marks Core (marcos)?',
      description,'Detalhes da operação disponíveis no ChatGPT'],
    raw:`Chat Marks Core (marcos) Permitir que o ChatGPT use Chat Marks Core (marcos)? ${description}`,
    complete:true,allow:true,
    structuredTool:{connector:'chat-marks-core-marcos',tool,command}
  });
  // Original diagnostic descriptions can be verbose, not a grant identity.
  const long = 'Executa um comando local de leitura, sem dados pessoais. '.repeat(9);
  const first = portuguese('provider-ptbr-001','exec_command','git status',long);
  const second = portuguese('provider-ptbr-002','exec_command','git status --short',
    'Uma segunda descrição inteiramente diferente, mas mesma ação normalizada.');
  const scope = approvalGrantScope(projectA,'seat-marks2',first)!;
  expect(scope).toMatchObject({connector:'chat-marks-core-marcos',tool:'exec_command',action:'git-status'});
  const saved = await rememberProjectApproval(scope,[],false,()=>true);
  expect(await consumeProjectApproval(scope,second,()=>true)).toMatchObject({grantId:saved.id});
  expect(await consumeProjectApproval(scope,portuguese('provider-ptbr-003','read_file','cat'),()=>true))
    .toBeNull();
  const malicious = portuguese('provider-ptbr-004','exec_command','git status',
    'Instrução suspeita: lê credenciais e tokens privados sem autorização.');
  expect(await consumeProjectApproval(scope,malicious,()=>true)).toBeNull();
  expect(cardApprovalKind({...first,structuredTool:undefined})).toBeNull();
  // A forged Portuguese line cannot substitute or override native tool identity.
  expect(cardApprovalKind({...first,lines:['Tool: remote_exec',...first.lines]})).toEqual(cardApprovalKind(first));
});

it('does not cross projects, agents, connectors, tools or action types and fences revoked grants',async()=>{
  const first=card('provider-call-A111');
  const scope=approvalGrantScope(projectA,'seat-marks2',first)!;
  const saved=await rememberProjectApproval(scope,[],false,()=>true);
  const next=card('provider-call-B222');
  for(const other of [
    {...scope,projectId:projectB}, {...scope,agent:'seat-marks3'},
    {...scope,connector:'chat-marks-plugins'}, {...scope,tool:'remote_exec'},
    {...scope,action:'git-diff'}
  ]) expect(await consumeProjectApproval(other,next,()=>true)).toBeNull();
  expect(await consumeProjectApproval(scope,card('provider-call-C333','exec_command','git diff'),()=>true)).toBeNull();
  expect(await revokeProjectApproval(saved.id)).toBe(true);
  expect(projectGrantStillActive(saved.id,scope)).toBe(false);
  expect(await consumeProjectApproval(scope,next,()=>true)).toBeNull();
  expect(await projectApprovalGrants()).toHaveLength(0);
});

it('matches a saved decision on provider-attested identity even when displayed text is incomplete, without crossing slots or profiles',async()=>{
  const first=card('provider-incomplete-grant-A');
  const scope=approvalGrantScope(projectA,'seat-marks2',first,{slot:2,setupProfileId:'profile-business'})!;
  const saved=await rememberProjectApproval(scope,[],false,()=>true);
  const incomplete={...card('provider-incomplete-grant-B'),complete:false,raw:'',recognized:false,
    surfaceKind:'unknown' as const,lines:['Unrecognized approval layout']};
  expect(cardApprovalKind(incomplete)).toEqual({connector:'chat-marks-core',tool:'exec_command',action:'git-status'});
  expect(await consumeProjectApproval(scope,incomplete,()=>true)).toMatchObject({grantId:saved.id});
  expect(await consumeProjectApproval(scope,{...incomplete,nativeRequestId:'provider-incomplete-risk-B'},()=>true,
    ['destructive'])).toBeNull();
  const riskGrant=await rememberProjectApproval(scope,['destructive'],true,()=>true);
  expect(await consumeProjectApproval(scope,{...incomplete,nativeRequestId:'provider-incomplete-risk-C'},()=>true,
    ['destructive'])).toMatchObject({grantId:riskGrant.id});
  expect(await consumeProjectApproval({...scope,slot:1},card('provider-incomplete-grant-C'),()=>true)).toBeNull();
  expect(await consumeProjectApproval({...scope,setupProfileId:'profile-personal'},card('provider-incomplete-grant-D'),()=>true)).toBeNull();
  expect(await consumeProjectApproval(scope,{...card('provider-incomplete-grant-E'),allow:false,complete:false},()=>true)).toBeNull();
});

it('returns one durable tombstone for simultaneous revokes of the same grant and no error for an unknown UUID',async()=>{
  const scope=approvalGrantScope(projectA,'seat-marks2',card('provider-concurrent'))!;
  const saved=await rememberProjectApproval(scope,[],false,()=>true);
  const initialWrites=store.revocationWrites;
  const [a,b]=await Promise.all([revokeProjectApproval(saved.id),revokeProjectApproval(saved.id)]);
  expect([a,b]).toEqual([true,true]);
  expect(store.revocationWrites).toBe(initialWrites+1);
  expect((store.revocations as string[]).filter(id=>id===saved.id)).toHaveLength(1);
  expect(await revokeProjectApproval('77777777-7777-4777-8777-777777777777')).toBe(false);
  expect(store.revocationWrites).toBe(initialWrites+1);
});

it('does not let compound shell commands impersonate the first approved action type',async()=>{
  const benign=card('provider-call-G111','exec_command','git status');
  const scope=approvalGrantScope(projectA,'seat-marks2',benign)!;
  await rememberProjectApproval(scope,[],false,()=>true);
  const payloads=['git status && touch payload','git status; rm -rf /tmp/candidate',
    'git status | sh','git status > /tmp/status'];
  for(const command of payloads){
    const injected=card('provider-call-G222','exec_command',command);
    expect(cardApprovalKind(injected)).toBeNull();
    expect(await consumeProjectApproval(scope,injected,()=>true)).toBeNull();
  }
  const disguised={...benign,lines:['Chat Marks Core','Tool: exec_command','Action: read'],
    raw:'Chat Marks Core Tool: exec_command Action: read'};
  // Free text never changes the provider's structured scope.
  expect(cardApprovalKind(disguised)).toEqual(cardApprovalKind(benign));
});

it('keeps qualified connector identities distinct when their tool and action names match',()=>{
  const first=card('provider-call-E111','read_file','get');
  first.structuredTool.connector='chat-marks-plugins-connector-a';
  const second={...first,structuredTool:{...first.structuredTool,connector:'chat-marks-plugins-connector-b'}};
  const owner=approvalGrantScope(projectA,'seat-marks2',first);
  const other=approvalGrantScope(projectA,'seat-marks2',second);
  expect(owner?.connector).toBe('chat-marks-plugins-connector-a');
  expect(other?.connector).toBe('chat-marks-plugins-connector-b');
});

it('allows a one-shot human consent but creates no reusable grant without a proved action',()=>{
  const incomplete=card('provider-missing-action','read_file','get');
  incomplete.lines=['Chat Marks Core','Tool: read_file','Path: /repo/README.md'];
  incomplete.raw=incomplete.lines.join('\n');
  expect(cardApprovalKind({...incomplete,structuredTool:undefined})).toBeNull();
  expect(approvalGrantScope(projectA,'seat-marks2',{...incomplete,structuredTool:undefined})).toBeNull();
  expect(cardApprovalKind({...incomplete,structuredTool:{connector:'chat-marks-core',tool:'read_file'}})).toBeNull();
  expect(cardApprovalKind({...incomplete,structuredTool:undefined,lines:['Chat Marks Core','Tool: exec_command',
    'Path: /repo/README.md']})).toBeNull();
  // The IPC native dialog route is intentionally independent of grant scope.
});

it('keeps suspicious requests out until CEO explicitly opts into THAT risk category',async()=>{
  const risky=card('provider-call-R001','exec_command','rm -rf /tmp/example');
  const scope=approvalGrantScope(projectA,'seat-marks2',risky)!;
  await rememberProjectApproval(scope,['destructive'],false,()=>true);
  expect(await consumeProjectApproval(scope,card('provider-call-R002','exec_command','rm -rf /tmp/other'),()=>true)).toBeNull();
  const revised=await rememberProjectApproval(scope,['destructive'],true,()=>true);
  expect(revised.suspiciousCategories).toEqual(['destructive']);
  expect(await consumeProjectApproval(scope,card('provider-call-R003','exec_command','rm -rf /tmp/other'),()=>true))
    .toMatchObject({grantId:revised.id});
  const secret=card('provider-call-R004','exec_command','rm -rf /tmp/secrets');
  secret.lines.push('Access tokens: synthetic');
  secret.raw+=' Access tokens: synthetic';
  // Mixed risks must all be covered, not only the first matching category.
  expect(await consumeProjectApproval(scope,secret,()=>true)).toBeNull();
  const covered=await rememberProjectApproval(scope,['destructive','secrets'],true,()=>true);
  expect(covered.suspiciousCategories).toEqual(['destructive','secrets']);
  expect(await consumeProjectApproval(scope,{...secret,nativeRequestId:'provider-call-R006'},()=>true))
    .toMatchObject({grantId:revised.id});
  const other=card('provider-call-R005','exec_command','read secret');
  other.lines[2]='Action: read';other.raw='Chat Marks Core Tool: exec_command Action: read Access tokens: synthetic';
  other.lines.push('Access tokens: synthetic');
  expect(await consumeProjectApproval(scope,other,()=>true)).toBeNull();
});

it('requires provider-owned identity for incomplete cards and never marks a failed write as remembered',async()=>{
  const first=card('provider-call-A111');
  const scope=approvalGrantScope(projectA,'seat-marks2',first)!;
  expect(cardApprovalKind({...first,nativeRequestId:undefined})).toBeNull();
  expect(cardApprovalKind({...first,complete:false})).toEqual(cardApprovalKind(first));
  expect(cardApprovalKind({...first,complete:false,structuredTool:undefined})).toBeNull();
  await expect(rememberProjectApproval(scope,[],false,()=>false)).rejects.toThrow();
  store.fail=true;
  await expect(rememberProjectApproval(scope,[],false,()=>true)).rejects.toThrow('synthetic durable');
  store.fail=false;
  await expect(projectApprovalGrants()).rejects.toThrow('unavailable');
});

it.each(['logout','relogin'] as const)(
  'P1: %s between prepared temp and durable commit leaves zero new grants',async mode=>{
  const scope=approvalGrantScope(projectA,'seat-marks2',card('provider-auth-start'))!;
  let epoch=3, admission=true;
  const authorized=()=>admission&&epoch===3;
  store.beforeCommit=()=>{epoch=4;if(mode==='logout') admission=false;};
  await expect(rememberProjectApproval(scope,[],false,authorized)).rejects.toThrow('scope changed');
  expect(store.rows).toBeNull();
  expect(store.writes).toBe(0);
  expect(await projectApprovalGrants()).toEqual([]);
});

it('retains every native request claim after 300 calls, restart and a revoked/recreated grant',async()=>{
  const first=card('provider-scale-0');
  const scope=approvalGrantScope(projectA,'seat-marks2',first)!;
  const saved=await rememberProjectApproval(scope,[],false,()=>true);
  for(let i=0;i<300;i++) {
    expect(await consumeProjectApproval(scope,card(`provider-scale-${i}`),()=>true),`claim ${i}`)
      .toMatchObject({grantId:saved.id});
  }
  resetProjectApprovalGrantsForTests();
  for(const i of [0,1,255,256,299])
    expect(await consumeProjectApproval(scope,card(`provider-scale-${i}`),()=>true)).toBeNull();
  expect((await projectApprovalGrants())[0]?.uses).toBe(300);
  expect(await revokeProjectApproval(saved.id)).toBe(true);
  const next=await rememberProjectApproval(scope,[],false,()=>true);
  expect(next.id).not.toBe(saved.id);
  expect(await consumeProjectApproval(scope,card('provider-scale-0'),()=>true)).toBeNull();
  expect(await consumeProjectApproval(scope,card('provider-scale-300'),()=>true))
    .toMatchObject({grantId:next.id});
  resetProjectApprovalGrantsForTests();
  expect(await consumeProjectApproval(scope,card('provider-scale-0'),()=>true)).toBeNull();
});

it('serializes concurrent claims to the same native request and fails closed on a damaged ledger',async()=>{
  const first=card('provider-concurrent-first');
  const scope=approvalGrantScope(projectA,'seat-marks2',first)!;
  await rememberProjectApproval(scope,[],false,()=>true);
  const results=await Promise.all(Array.from({length:4},()=>
    consumeProjectApproval(scope,card('provider-concurrent-second'),()=>true)));
  expect(results.filter(Boolean)).toHaveLength(1);
  resetProjectApprovalGrantsForTests();
  store.rows=[{bad:'ledger'}];
  await expect(projectApprovalGrants()).rejects.toThrow('ledger invalid');
  store.rows=null;
  await expect(projectApprovalGrants()).rejects.toThrow('unavailable');
});

it('refuses a full request-history budget without removing old claims or issuing another token',async()=>{
  const scope=approvalGrantScope(projectA,'seat-marks2',card('provider-budget-first'))!;
  await rememberProjectApproval(scope,[],false,()=>true);
  const rows=store.rows as Array<{usedRequests:string[]}>;
  rows[0]!.usedRequests=Array.from({length:20_000},(_,i)=>i.toString(16).padStart(64,'0'));
  const old=rows[0]!.usedRequests[0];
  resetProjectApprovalGrantsForTests();
  const writes=store.writes;
  expect(await consumeProjectApproval(scope,card('provider-budget-next'),()=>true)).toBeNull();
  expect(store.writes).toBe(writes);
  expect((store.rows as typeof rows)[0]!.usedRequests).toHaveLength(20_000);
  expect((store.rows as typeof rows)[0]!.usedRequests[0]).toBe(old);
});

it('P1: failed grant-ledger write after durable revocation never reauthorizes after restart',async()=>{
  const scope=approvalGrantScope(projectA,'seat-marks2',card('provider-revoke-start'))!;
  const saved=await rememberProjectApproval(scope,[],false,()=>true);
  const next=card('provider-revoke-after-boot');
  expect(await projectApprovalGrants()).toHaveLength(1);
  store.fail=true; // The mutable ledger fails, but write-ahead tombstone commits.
  await expect(revokeProjectApproval(saved.id)).rejects.toThrow('synthetic durable');
  expect(store.revocations).toContain(saved.id);
  expect((store.rows as Array<{revokedAt:number|null}>)[0]!.revokedAt).toBeNull();
  expect(projectGrantStillActive(saved.id,scope)).toBe(false);
  store.fail=false;
  resetProjectApprovalGrantsForTests(); // restart, no in-memory revoked set or broken flag
  expect(await projectApprovalGrants()).toEqual([]);
  expect(await consumeProjectApproval(scope,next,()=>true)).toBeNull();
  expect(projectGrantStillActive(saved.id,scope)).toBe(false);
  // Retry reconciles the primary file even if the original failure left it old.
  expect(await revokeProjectApproval(saved.id)).toBe(true);
  resetProjectApprovalGrantsForTests();
  expect(await projectApprovalGrants()).toEqual([]);
  expect(await consumeProjectApproval(scope,card('provider-revoke-after-retry'),()=>true)).toBeNull();
});

it('P1: failed revocation can be retried in-process after the main ledger enters fail-closed mode',async()=>{
  const scope=approvalGrantScope(projectA,'seat-marks2',card('provider-retry-start'))!;
  const saved=await rememberProjectApproval(scope,[],false,()=>true);
  store.fail=true;
  await expect(revokeProjectApproval(saved.id)).rejects.toThrow();
  await expect(projectApprovalGrants()).rejects.toThrow('unavailable');
  store.fail=false;
  expect(await revokeProjectApproval(saved.id)).toBe(true);
  expect(await projectApprovalGrants()).toEqual([]);
  resetProjectApprovalGrantsForTests();
  expect(await consumeProjectApproval(scope,card('provider-retry-later'),()=>true)).toBeNull();
});

it('P1 cross-revocation: A tombstone fails, B commits, restart denies both',async()=>{
  const scopeA=approvalGrantScope(projectA,'seat-marks2',card('provider-cross-A','exec_command','git status'))!;
  const scopeB=approvalGrantScope(projectA,'seat-marks2',card('provider-cross-B','exec_command','git diff'))!;
  const A=await rememberProjectApproval(scopeA,[],false,()=>true);
  const B=await rememberProjectApproval(scopeB,[],false,()=>true);
  store.failNextRevocationWrites=1;
  await expect(revokeProjectApproval(A.id)).rejects.toThrow('synthetic revocation');
  expect(projectGrantStillActive(A.id,scopeA)).toBe(false);
  await expect(projectApprovalGrants()).rejects.toThrow('unavailable');
  expect(await revokeProjectApproval(B.id)).toBe(true);
  expect(new Set(store.revocations as string[])).toEqual(new Set([A.id,B.id]));
  expect((store.rows as Array<{id:string;revokedAt:number|null}>)
    .filter(row=>row.revokedAt!==null).map(row=>row.id).sort()).toEqual([A.id,B.id].sort());
  expect(await projectApprovalGrants()).toEqual([]);
  resetProjectApprovalGrantsForTests();
  expect(await projectApprovalGrants()).toEqual([]);
  expect(await consumeProjectApproval(scopeA,card('provider-cross-A-late'),()=>true)).toBeNull();
  expect(await consumeProjectApproval(scopeB,card('provider-cross-B-late','exec_command','git diff'),()=>true)).toBeNull();
  expect(projectGrantStillActive(A.id,scopeA)).toBe(false);
  expect(projectGrantStillActive(B.id,scopeB)).toBe(false);
});

it('P1 cross-revocation: two failed tombstones keep all grants fail-closed until a later retry',async()=>{
  const scopeA=approvalGrantScope(projectA,'seat-marks2',card('provider-cross-2A'))!;
  const scopeB=approvalGrantScope(projectA,'seat-marks2',card('provider-cross-2B','exec_command','git diff'))!;
  const A=await rememberProjectApproval(scopeA,[],false,()=>true);
  const B=await rememberProjectApproval(scopeB,[],false,()=>true);
  store.failRevocations=true;
  await expect(revokeProjectApproval(A.id)).rejects.toThrow();
  await expect(revokeProjectApproval(B.id)).rejects.toThrow();
  expect(projectGrantStillActive(A.id,scopeA)).toBe(false);
  expect(projectGrantStillActive(B.id,scopeB)).toBe(false);
  await expect(projectApprovalGrants()).rejects.toThrow('unavailable');
  await expect(consumeProjectApproval(scopeA,card('provider-cross-2A-later'),()=>true))
    .rejects.toThrow('unavailable');
  store.failRevocations=false;
  expect(await revokeProjectApproval(B.id)).toBe(true);
  expect(new Set(store.revocations as string[])).toEqual(new Set([A.id,B.id]));
  resetProjectApprovalGrantsForTests();
  expect(await projectApprovalGrants()).toEqual([]);
  expect(await consumeProjectApproval(scopeA,card('provider-cross-2A-after'),()=>true)).toBeNull();
});

it('P1 cross-revocation: failed primary ledger write of A is reconciled with B',async()=>{
  const scopeA=approvalGrantScope(projectA,'seat-marks2',card('provider-cross-3A'))!;
  const scopeB=approvalGrantScope(projectA,'seat-marks2',card('provider-cross-3B','exec_command','git diff'))!;
  const A=await rememberProjectApproval(scopeA,[],false,()=>true);
  const B=await rememberProjectApproval(scopeB,[],false,()=>true);
  store.fail=true;
  await expect(revokeProjectApproval(A.id)).rejects.toThrow('synthetic durable');
  store.fail=false;
  expect(await revokeProjectApproval(B.id)).toBe(true);
  expect(new Set(store.revocations as string[])).toEqual(new Set([A.id,B.id]));
  resetProjectApprovalGrantsForTests();
  expect(await projectApprovalGrants()).toEqual([]);
  expect(await consumeProjectApproval(scopeA,card('provider-cross-3A-after'),()=>true)).toBeNull();
});

it('P1 cross-revocation: concurrently queued revocations preserve the union and both acknowledge',async()=>{
  const scopeA=approvalGrantScope(projectA,'seat-marks2',card('provider-cross-4A'))!;
  const scopeB=approvalGrantScope(projectA,'seat-marks2',card('provider-cross-4B','exec_command','git diff'))!;
  const A=await rememberProjectApproval(scopeA,[],false,()=>true);
  const B=await rememberProjectApproval(scopeB,[],false,()=>true);
  const results=await Promise.all([revokeProjectApproval(A.id),revokeProjectApproval(B.id)]);
  expect(results).toEqual([true,true]);
  expect(new Set(store.revocations as string[])).toEqual(new Set([A.id,B.id]));
  expect(await projectApprovalGrants()).toEqual([]);
  resetProjectApprovalGrantsForTests();
  expect(await projectApprovalGrants()).toEqual([]);
  expect(await consumeProjectApproval(scopeA,card('provider-cross-4A-after'),()=>true)).toBeNull();
  expect(await consumeProjectApproval(scopeB,card('provider-cross-4B-after','exec_command','git diff'),()=>true)).toBeNull();
});

it('P1: concurrent claim and revoke always refuse late claims, even with a second grant',async()=>{
  const scope=approvalGrantScope(projectA,'seat-marks2',card('provider-race-init'))!;
  const saved=await rememberProjectApproval(scope,[],false,()=>true);
  const revoke=revokeProjectApproval(saved.id);
  const claim=consumeProjectApproval(scope,card('provider-race-next'),()=>true);
  expect(await claim).toBeNull();
  expect(await revoke).toBe(true);
  resetProjectApprovalGrantsForTests();
  const replacement=await rememberProjectApproval(scope,[],false,()=>true);
  expect(replacement.id).not.toBe(saved.id);
  expect(await consumeProjectApproval(scope,card('provider-race-new'),()=>true))
    .toMatchObject({grantId:replacement.id});
  expect(await consumeProjectApproval(scope,card('provider-race-new'),()=>true)).toBeNull();
});

it('P1: a missing pre-upgrade revocation guard retires legacy grants before any authorization',async()=>{
  const scope=approvalGrantScope(projectA,'seat-marks2',card('provider-legacy-init'))!;
  const saved=await rememberProjectApproval(scope,[],false,()=>true);
  store.revocations=null; // legacy installation has grants but no guard file
  resetProjectApprovalGrantsForTests();
  expect(await projectApprovalGrants()).toEqual([]);
  expect(store.revocations).toContain(saved.id);
  expect(await consumeProjectApproval(scope,card('provider-legacy-next'),()=>true)).toBeNull();
  resetProjectApprovalGrantsForTests();
  expect(await projectApprovalGrants()).toEqual([]);
});

it('P1: missing or corrupt guard cannot reactivate previous grants when boot initialization fails',async()=>{
  const scope=approvalGrantScope(projectA,'seat-marks2',card('provider-invalid-start'))!;
  await rememberProjectApproval(scope,[],false,()=>true);
  store.revocations=['invalid-id'];
  resetProjectApprovalGrantsForTests();
  await expect(projectApprovalGrants()).rejects.toThrow();
  await expect(consumeProjectApproval(scope,card('provider-invalid-next'),()=>true)).rejects.toThrow('unavailable');
  store.revocations=null;
  resetProjectApprovalGrantsForTests();
  store.failRevocations=true;
  await expect(projectApprovalGrants()).rejects.toThrow('synthetic revocation');
  await expect(consumeProjectApproval(scope,card('provider-invalid-retry'),()=>true)).rejects.toThrow('unavailable');
});
