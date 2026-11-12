import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const context=vi.hoisted(()=>({
  handlers:new Map<string,(event:unknown,payload:unknown)=>Promise<unknown>>(),
  dialog:vi.fn(), blocked:false, owner:null as unknown,
  logs:[] as string[]
}));
vi.mock('electron',()=>({
  app:{on:vi.fn()},
  dialog:{showMessageBox:context.dialog}
}));
vi.mock('../src/main/markspanel-ipc-guard.js',()=>({
  registerMarkspanelProtectedIpc:(key:string,fn:(event:unknown,payload:unknown)=>Promise<unknown>)=>context.handlers.set(key,fn)
}));
vi.mock('../src/main/markspanel-auth.js',()=>({markspanelAccessBlocked:()=>context.blocked}));
vi.mock('../src/main/agent-engine/registry.js',()=>({
  engineForChat:async()=>context.owner,recoverAgentEngines:async()=>{},
  createAgentChat:vi.fn(),agentEngine:vi.fn(),listAgentEngines:vi.fn()
}));
vi.mock('../src/main/agent-engine/opencode.js',()=>({shutdownOpenCodeEngine:vi.fn()}));
vi.mock('../src/main/api-chat/automation.js',()=>({
  automationDriver:()=>({startDriver:vi.fn(),stopDriver:vi.fn()})
}));
vi.mock('../src/main/logger.js',()=>({
  logInfo:(text:string)=>context.logs.push(text),
  logWarn:vi.fn()
}));

import { ApprovalGate, CLI_SUSPICIOUS_APPROVAL_TTL_MS } from '../src/main/agent-engine/approval.js';
import { chatAction, registerApiChatIpc } from '../src/main/api-chat/ipc.js';

const sessionId='session-123';
const command='rm -rf /synthetic/review-target';
const action={command,cwd:'/synthetic'};
const frame={};
const contents={mainFrame:frame,isDestroyed:()=>false};
const window={webContents:contents,isDestroyed:()=>false};
let gate:ApprovalGate;
let requested:Promise<unknown>;
const event={sender:contents,senderFrame:frame};
const invoke=(payload:unknown,eventValue:unknown=event)=>
  context.handlers.get('marksApiChat:confirmSuspiciousClick')!(eventValue,payload) as Promise<{ok:boolean;data?:unknown;error?:string}>;
const requestInput=()=>({...action,tool:'exec_command'});

beforeEach(()=>{
  context.handlers.clear();context.dialog.mockReset();context.logs=[];context.blocked=false;
  gate=new ApprovalGate();
  requested=gate.request({turnId:'turn-1',toolCallId:'call-1',tool:'exec_command',
    summary:command,action:requestInput(),engineRequestId:'rpc-1'});
  context.owner={
    id:'codex',
    view:vi.fn(async()=>({pending:gate.view()})),
    approve:vi.fn(async(_sessionId:string,approvalId:string,decision:'approve',proof:unknown)=>{
      if(!gate.answer(approvalId,decision,proof as never))throw Error('This approval is no longer pending');
      return {pending:gate.view()};
    })
  };
  registerApiChatIpc(()=>window as never);
});
afterEach(()=>{gate.stop();});

it('normal API/IPC approve, always and prefix refuse a suspicious card without native consent',async()=>{
  const approvalId=gate.view()!.approvalId;
  for(const decision of ['approve','always','prefix'] as const){
    await expect(chatAction({action:'approve',sessionId,approvalId,decision})).rejects.toThrow('no longer pending');
    expect(gate.has(approvalId)).toBe(true);
  }
  expect(context.dialog).not.toHaveBeenCalled();
  expect(context.logs).toEqual([]);
});

it.each(['codex','claude'])('native %s confirmation displays the complete action and reason, then grants exactly one approvalId',async engine=>{
  (context.owner as {id:string}).id=engine;
  const approvalId=gate.view()!.approvalId;
  context.dialog.mockResolvedValue({response:1});
  const outcome=await invoke({sessionId,approvalId});
  expect(outcome.ok).toBe(true);
  expect(await requested).toBe('approve');
  expect(context.dialog).toHaveBeenCalledOnce();
  const details=context.dialog.mock.calls[0]![1].detail as string;
  expect(details).toContain('destructive');
  expect(details).toContain(command);
  expect(context.logs).toHaveLength(1);
  expect(context.logs[0]).toContain(approvalId);
  expect(context.logs[0]).not.toContain(command);
  expect((await invoke({sessionId,approvalId})).ok).toBe(false);
});

it('denied native confirmation and forged sender never settle or allow an action',async()=>{
  const approvalId=gate.view()!.approvalId;
  context.dialog.mockResolvedValue({response:0});
  expect((await invoke({sessionId,approvalId})).ok).toBe(false);
  expect(gate.has(approvalId)).toBe(true);
  expect((await invoke({sessionId,approvalId},{sender:{},senderFrame:frame})).ok).toBe(false);
  expect(context.dialog).toHaveBeenCalledTimes(1);
  expect(context.logs).toEqual([]);
});

it('expired approval and changed request while native dialog is open both fail closed',async()=>{
  gate.stop();
  gate=new ApprovalGate();
  requested=gate.request({turnId:'turn-1',toolCallId:'call-1',tool:'exec_command',
    summary:command,action,engineRequestId:'rpc-2'},Date.now()-CLI_SUSPICIOUS_APPROVAL_TTL_MS);
  const expired=gate.view()!.approvalId;
  expect((await invoke({sessionId,approvalId:expired})).ok).toBe(false);
  expect(context.dialog).not.toHaveBeenCalled();
  gate.stop();
  gate=new ApprovalGate();
  requested=gate.request({turnId:'turn-1',toolCallId:'call-1',tool:'exec_command',
    summary:command,action,engineRequestId:'rpc-3'});
  const old=gate.view()!.approvalId;
  context.dialog.mockImplementationOnce(async()=>{
    gate.dismiss('rpc-3');
    void gate.request({turnId:'turn-1',toolCallId:'call-2',tool:'exec_command',
      summary:command,action,engineRequestId:'rpc-4'});
    return {response:1};
  });
  expect((await invoke({sessionId,approvalId:old})).ok).toBe(false);
  expect(gate.view()?.toolCallId).toBe('call-2');
  expect(context.logs).toEqual([]);
});
