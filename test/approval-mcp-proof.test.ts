import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  owner: null as null | {requestId:string;sessionId:string;conversationId:string;messageId:string;
    tool:string;observedAt:number}
}));
vi.mock('../src/main/session/correlation.js', () => ({
  requestCorrelation: vi.fn((id:string) => id === state.owner?.requestId ? state.owner : null)
}));
vi.mock('../src/main/company-store.js', () => ({ companyAuthoritySnapshot: vi.fn(() => null) }));

import { approvalMcpProof, approvalMcpProofReason, finishApprovalMcpDispatch, invalidateApprovalMcpDispatch, noteApprovalMcpHandlerRan, noteApprovalMcpDispatch,
  noteApprovalMcpIngress, resetApprovalMcpProofForTests, revokeApprovalMcpProofs } from '../src/main/approval-mcp-proof.js';

const requestId = 'workflow-verified-001';
const invocationId = 'approval-call-0001';
const sessionId = 'session-verified-001';
const conversationId = 'conversation-verified-001';
const scope = {projectId:'11111111-1111-4111-8111-111111111111',agent:'seat-marks2',
  connector:'chat-marks-core',tool:'exec_command',action:'git-status',slot:1 as const};
const card = {id:'card-approved-0001',nativeRequestId:invocationId,allow:true,complete:true,
  lines:['Chat Marks Core (marcos)','Permitir que o ChatGPT use Chat Marks Core (marcos)?'],
  raw:'Chat Marks Core (marcos) Permitir que o ChatGPT use Chat Marks Core (marcos)?',
  structuredTool:{connector:'chat-marks-core',tool:'exec_command',command:'git status'}};

beforeEach(() => {
  resetApprovalMcpProofForTests();
  state.owner = {requestId,sessionId,conversationId,messageId:'message-001',
    tool:'read_file',observedAt:Date.now()};
});

describe('independent native MCP approval proof', () => {
  it('only matches an independently admitted unique invocation, correct surface and actual dispatched argv', () => {
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',{cmd:'git status'});
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git status'},null);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('matched');
    expect(approvalMcpProofReason({...scope,agent:'seat-marks3'},card,sessionId,conversationId,2))
      .toBe('native-proof-missing');
    finishApprovalMcpDispatch(requestId);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
  });

  it('restarting a dedicated Slot 2 listener revokes Slot 2 approval evidence but preserves Slot 1', () => {
    const slot1Request = 'workflow-slot1-proof-001';
    const slot1Invocation = 'approval-slot1-call-001';
    state.owner = { requestId: slot1Request, sessionId, conversationId, messageId: 'message-001',
      tool: 'read_file', observedAt: Date.now() };
    noteApprovalMcpIngress(slot1Request, slot1Invocation, 'core', 1, null, 'exec_command', { cmd: 'git status' });
    noteApprovalMcpDispatch(slot1Request, 'core', 'exec_command', { cmd: 'git status' }, null);
    noteApprovalMcpHandlerRan(slot1Request);

    const slot2Request = 'workflow-slot2-proof-001';
    const slot2Invocation = 'approval-slot2-call-001';
    state.owner = { requestId: slot2Request, sessionId, conversationId, messageId: 'message-001',
      tool: 'read_file', observedAt: Date.now() };
    noteApprovalMcpIngress(slot2Request, slot2Invocation, 'core', 2, 'profile-2', 'exec_command', { cmd: 'git status' });
    noteApprovalMcpDispatch(slot2Request, 'core', 'exec_command', { cmd: 'git status' }, 'profile-2');
    noteApprovalMcpHandlerRan(slot2Request);

    revokeApprovalMcpProofs(2);
    state.owner = { requestId: slot1Request, sessionId, conversationId, messageId: 'message-001',
      tool: 'read_file', observedAt: Date.now() };
    expect(approvalMcpProofReason(scope, { ...card, nativeRequestId: slot1Invocation }, sessionId, conversationId, 1)).toBe('matched');
    state.owner = { requestId: slot2Request, sessionId, conversationId, messageId: 'message-001',
      tool: 'read_file', observedAt: Date.now() };
    expect(approvalMcpProofReason(scope, { ...card, nativeRequestId: slot2Invocation }, sessionId, conversationId, 2)).toBe('native-proof-missing');
  });

  it('refuses React read while the actual MCP tool is exec and rejects a different action', () => {
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',{cmd:'git diff'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git diff'},null);
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-tool-mismatch');
    const claimedRead = {...scope,tool:'read_file',action:'read'};
    const reactRead = {...card,structuredTool:{connector:'chat-marks-core',tool:'read_file',
      action:'read'}};
    expect(approvalMcpProofReason(claimedRead,reactRead,sessionId,conversationId,1))
      .toBe('native-tool-mismatch');
  });

  it('fails closed for missing correlation, workflow reuse, replay and unsupported commands', () => {
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',{cmd:'git status'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git status'},null);
    noteApprovalMcpHandlerRan(requestId);
    state.owner=null;
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
    state.owner={requestId,sessionId,conversationId,messageId:'message-001',tool:'exec_command',observedAt:Date.now()};
    noteApprovalMcpIngress(requestId,'approval-call-0002','core',1,null,'exec_command',{cmd:'git status'});
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
    resetApprovalMcpProofForTests();
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',{cmd:'git status && rm -rf /tmp/x'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git status && rm -rf /tmp/x'},null);
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
  });

  it('P1-01: same git-status action with different full argv never produces a proof', () => {
    const desired = {...card,structuredTool:{...card.structuredTool,command:'git status --short'}};
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',{cmd:'git status --short'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git status --porcelain'},null);
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProofReason(scope,desired,sessionId,conversationId,1)).toBe('native-proof-missing');
    resetApprovalMcpProofForTests();
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',{cmd:'git status --porcelain'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git status --porcelain'},null);
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProofReason(scope,desired,sessionId,conversationId,1)).toBe('native-tool-mismatch');
    resetApprovalMcpProofForTests();
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',{cmd:'git status',yield_time_ms:100});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git status',yield_time_ms:200},null);
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
  });

  it('P1-02: dispatched is not authorized; later authority refusal invalidates even a running handler', () => {
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',{cmd:'git status'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git status'},null);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
    invalidateApprovalMcpDispatch(requestId);
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
    resetApprovalMcpProofForTests();
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',{cmd:'git status'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git status'},null);
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('matched');
    invalidateApprovalMcpDispatch(requestId);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
  });

  it('refuses a missing per-call ID even with an authenticated x-request-id and refuses a hidden risk', () => {
    noteApprovalMcpIngress(requestId,12,'core',1,null,'exec_command',{cmd:'git status'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git status'},null);
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',{cmd:'git status'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'git status'},null);
    noteApprovalMcpHandlerRan(requestId);
    state.owner={requestId,sessionId,conversationId,messageId:'message-001',tool:'exec_command',observedAt:Date.now()};
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('matched');
    expect(approvalMcpProofReason(scope,card,sessionId,'other-conversation',1)).toBe('native-proof-missing');
  });

  it('never generalizes a command across unverified workdir or a hidden destructive argv', () => {
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',
      {cmd:'git status',workdir:'/other/repository'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',
      {cmd:'git status',workdir:'/other/repository'},null);
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProofReason(scope,card,sessionId,conversationId,1)).toBe('native-proof-missing');
    resetApprovalMcpProofForTests();
    noteApprovalMcpIngress(requestId,invocationId,'core',1,null,'exec_command',
      {cmd:'rm -rf /tmp/synthetic'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',
      {cmd:'rm -rf /tmp/synthetic'},null);
    noteApprovalMcpHandlerRan(requestId);
    const dishonest = {...scope,action:'rm--rf'};
    expect(approvalMcpProofReason(dishonest,card,sessionId,conversationId,1))
      .toBe('native-tool-mismatch');
  });

  it('returns authenticated risk facts for a clipped card and binds a saved grant to its setup profile', () => {
    const destructiveScope={...scope,action:'rm'};
    const incomplete={...card,complete:false,recognized:false,surfaceKind:'unknown' as const,raw:'',
      structuredTool:{connector:'chat-marks-core',tool:'exec_command',command:'rm -rf /tmp/example'}};
    noteApprovalMcpIngress(requestId,invocationId,'core',1,'profile-business','exec_command',
      {cmd:'rm -rf /tmp/example'});
    noteApprovalMcpDispatch(requestId,'core','exec_command',{cmd:'rm -rf /tmp/example'},'profile-business');
    noteApprovalMcpHandlerRan(requestId);
    expect(approvalMcpProof({...destructiveScope,setupProfileId:'profile-business'},incomplete,
      sessionId,conversationId,1)).toMatchObject({reason:'matched',risks:['destructive']});
    expect(approvalMcpProof({...destructiveScope,setupProfileId:'profile-personal'},incomplete,
      sessionId,conversationId,1).reason).toBe('native-tool-mismatch');
  });
});
