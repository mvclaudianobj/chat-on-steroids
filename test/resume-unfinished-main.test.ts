import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionSummary } from '../src/shared/session.js';

const fake=vi.hoisted(()=>({
  sessions:[] as SessionSummary[],
  wait:new Map<string,number>(),
  jobs:new Map<string,{stage:string;canRetry:boolean;destinationSend:{state:string}}>(),
  continuations:new Map<string,{token:string;from:string;to:string|null;state:string;handoffId:string|null;destinationSend:{state:string}}>(),
  opens:0,
  retries:vi.fn(async()=>({})),
  cancels:vi.fn(async()=>true),
  replaces:vi.fn(async()=> 'new-ticket'),
  adopts:vi.fn(async()=>true),
  savedBrief:vi.fn(async():Promise<string|null>=> 'saved handoff text'),
  summaryUsable:vi.fn(async()=> true),
  queues:vi.fn(()=>({id:'queued'})),
  wake:vi.fn()
}));
vi.mock('../src/main/config.js',()=>({getConfig:()=>({ui:{tabsToKeepOpen:3}})}));
vi.mock('../src/main/session/store.js',()=>({
  indexedSessions:async()=>fake.sessions,
  getSession:async(id:string)=>fake.sessions.find(row=>row.id===id)??null
}));
vi.mock('../src/main/session/input.js',()=>({listInputs:async()=>[]}));
vi.mock('../src/main/goal.js',()=>({goalObjectiveFor:()=>'',goalArmedFor:()=>false}));
vi.mock('../src/main/wait-manager.js',()=>({waitManager:{waitFor:(id:string)=>{
  const until=fake.wait.get(id);return until?{wakeAt:until,conversationId:id}:null;
}}}));
vi.mock('../src/main/bridge.js',()=>({
  recoveryStoppedChats:async()=>[],observedChatTabCount:()=>fake.opens,chatTabObserved:()=>false,
  resumeJobFor:(id:string)=>fake.jobs.get(id)??null,
  retrySessionResume:fake.retries,queueResume:fake.queues,
  cancelResumeNow:fake.cancels,adoptLocalBriefResume:fake.adopts,openLocalBriefResume:fake.replaces
}));
vi.mock('../src/main/session/continuation.js',()=>({
  continuationForSession:(id:string)=>fake.continuations.get(id)??null,
  accountMigrationContinuationForSession:()=>null,
  savedBriefForNewChat:fake.savedBrief,
  savedSummaryUsable:fake.summaryUsable
}));
vi.mock('../src/main/recovery-coordinator.js',()=>({localRecoveryBrief:async()=> 'durable local brief'}));
vi.mock('../src/main/browser-wake.js',()=>({wakeBrowserWork:fake.wake}));

const {unfinishedAtStartup,resumeUnfinishedOne,unfinishedTabSlots,resetUnfinishedResumeForTests}=await import('../src/main/resume-unfinished.js');
const id='11111111-1111-4111-8111-111111111111';
function session(partial:Partial<SessionSummary>={}):SessionSummary {
  return {id,title:'marks2 — [TEST] unfinished',conversationId:id,chatIds:[id],
    startedAt:1,updatedAt:10,endedAt:null,events:2,userMessages:1,
    toolCalls:0,lastToolCallAt:null,lastAssistantFinalAt:null,
    processExitNonzero:0,toolRejected:0,toolInternalErrors:0,errors:0,
    estimatedTokens:0,contextTokens:0,lastHandoffId:null,lastHandoffAt:null,
    lastTurnOutcome:'interrupted',agents:[],origin:null,...partial};
}
beforeEach(()=>{
  resetUnfinishedResumeForTests();
  fake.sessions=[session()];fake.wait.clear();fake.jobs.clear();fake.continuations.clear();
  fake.opens=0;vi.clearAllMocks();
});
describe('startup recovery main-process fences',()=>{
  it('never presents archived sessions, even if an old continuation still exists',async()=>{
    fake.sessions=[session({archivedAt:33})];
    fake.jobs.set(id,{stage:'failed',canRetry:true,destinationSend:{state:'not-attempted'}});
    expect(await unfinishedAtStartup()).toEqual([]);
    await expect(resumeUnfinishedOne(id,'resume',async()=>undefined)).rejects.toThrow(/no longer eligible/i);
  });
  it('never opens a chat while the history wait owns it',async()=>{
    fake.wait.set(id,Date.now()+60_000);
    const open=vi.fn(async()=>undefined);
    expect((await unfinishedAtStartup())[0]?.reason).toBe('history-wait');
    await expect(resumeUnfinishedOne(id,'resume',open)).rejects.toThrow(/History limit/);
    expect(open).not.toHaveBeenCalled();
  });
  it('honors the configured tab ceiling before any browser effect',async()=>{
    fake.opens=3;
    const open=vi.fn(async()=>undefined);
    await expect(resumeUnfinishedOne(id,'resume',open)).rejects.toThrow(/tab limit/i);
    expect(open).not.toHaveBeenCalled();
  });
  it('reserves a slot after a launch until the browser acknowledges the new tab',async()=>{
    await resumeUnfinishedOne(id,'resume',async()=>undefined);
    expect(unfinishedTabSlots()).toBe(2);
  });
  it('retries the existing continuation token, never opening a second source tab',async()=>{
    fake.jobs.set(id,{stage:'failed',canRetry:true,destinationSend:{state:'not-attempted'}});
    fake.continuations.set(id,{token:'saved-token',from:id,to:null,state:'awaiting-chat',handoffId:'brief',destinationSend:{state:'not-attempted'}});
    const open=vi.fn(async()=>undefined);
    await resumeUnfinishedOne(id,'retry',open);
    expect(fake.retries).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
  });
  it('recreates only a provably unsent continuation from its exact saved brief',async()=>{
    fake.jobs.set(id,{stage:'failed',canRetry:true,destinationSend:{state:'not-attempted'}});
    fake.continuations.set(id,{token:'saved-token',from:id,to:null,state:'awaiting-chat',handoffId:'brief',destinationSend:{state:'not-attempted'}});
    const open=vi.fn(async()=>undefined);
    await resumeUnfinishedOne(id,'recreate',open);
    expect(fake.cancels).toHaveBeenCalledWith(id,{token:'saved-token',from:id});
    expect(fake.savedBrief).toHaveBeenCalledWith(id,'brief');
    expect(fake.replaces).toHaveBeenCalledWith(id,id,'saved handoff text',null);
    expect(open).not.toHaveBeenCalled();
    fake.continuations.set(id,{token:'changed',from:id,to:'other-destination',state:'claimed',handoffId:'brief',destinationSend:{state:'sent'}});
    fake.jobs.set(id,{stage:'failed',canRetry:false,destinationSend:{state:'not-attempted'}});
    fake.cancels.mockClear();fake.replaces.mockClear();
    await expect(resumeUnfinishedOne(id,'recreate',open)).rejects.toThrow(/safely recreated/);
    expect(fake.cancels).not.toHaveBeenCalled();
    expect(fake.replaces).not.toHaveBeenCalled();
  });
  it('does not cancel an open ticket when its saved handoff is no longer fresh',async()=>{
    fake.jobs.set(id,{stage:'opening',canRetry:false,destinationSend:{state:'not-attempted'}});
    fake.continuations.set(id,{token:'saved-token',from:id,to:null,state:'awaiting-chat',handoffId:'brief',destinationSend:{state:'not-attempted'}});
    fake.savedBrief.mockResolvedValueOnce(null);
    await expect(resumeUnfinishedOne(id,'recreate',async()=>undefined)).rejects.toThrow(/no longer safe to reuse/i);
    expect(fake.cancels).not.toHaveBeenCalled();
    expect(fake.replaces).not.toHaveBeenCalled();
  });
  it('does not open a new chat if the saved handoff becomes stale after ticket cancellation',async()=>{
    fake.jobs.set(id,{stage:'opening',canRetry:false,destinationSend:{state:'not-attempted'}});
    fake.continuations.set(id,{token:'saved-token',from:id,to:null,state:'awaiting-chat',handoffId:'brief',destinationSend:{state:'not-attempted'}});
    fake.summaryUsable.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    fake.savedBrief.mockImplementationOnce(async()=>await fake.summaryUsable()?'saved handoff text':null);
    expect((await unfinishedAtStartup())[0]).toMatchObject({ recreate: true, reason: 'resume-pending' });
    const open=vi.fn(async()=>undefined);
    await expect(resumeUnfinishedOne(id,'recreate',open)).rejects.toThrow(/became stale/i);
    expect(fake.savedBrief).toHaveBeenCalledWith(id,'brief');
    expect(fake.summaryUsable).toHaveBeenCalledTimes(3);
    expect(fake.cancels).toHaveBeenCalledOnce();
    expect(fake.replaces).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });
});
