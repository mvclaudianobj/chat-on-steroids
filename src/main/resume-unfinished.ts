/** Human-controlled recovery of work stranded by a restart or a failed continuation.
 * A renderer may request a retry but cannot supply a new chat id or a resume token.
 * The current session and the durable continuation are reloaded before every effect. */
import { getConfig } from './config.js';
import { indexedSessions, getSession } from './session/store.js';
import { listInputs } from './session/input.js';
import { goalObjectiveFor } from './goal.js';
import { waitManager } from './wait-manager.js';
import { recoveryStoppedChats, observedChatTabCount, chatTabObserved, resumeJobFor, retrySessionResume, queueResume, cancelResumeNow, adoptLocalBriefResume, openLocalBriefResume, recreateFailedResume } from './bridge.js';
import { continuationForSession, accountMigrationContinuationForSession, savedBriefForNewChat, savedSummaryUsable } from './session/continuation.js';
import { localRecoveryBrief } from './recovery-coordinator.js';
import { wakeBrowserWork } from './browser-wake.js';
import { unfinishedResumeRows, resumeWave, type UnfinishedResumeRow } from '../shared/unfinished-resume.js';

const flights = new Set<string>();
const MAX_CONCURRENT = 3;
let opening = 0;
// A browser launch can return before the extension reports its tab. Keep that
// slot reserved across later batches, or a slow browser would exceed the cap.
const recentOpens=new Map<string,{conversationId:string|null;at:number}>();
const OPEN_OBSERVATION_MS=120_000;
function pendingTabReservations():number{
  let count=0;
  for(const [id,row] of recentOpens) {
    if(Date.now()-row.at>=OPEN_OBSERVATION_MS || (row.conversationId && chatTabObserved(row.conversationId)))
      recentOpens.delete(id);
    else count++;
  }
  return count;
}
function reserveOpening(id:string,conversationId:string|null):void{
  recentOpens.set(id,{conversationId,at:Date.now()});
}
/** Test-only cleanup of ephemeral launch reservations, never persistent authority. */
export function resetUnfinishedResumeForTests():void{
  if(nextBatch)clearTimeout(nextBatch);
  nextBatch=null;pendingBatch.clear();recentOpens.clear();flights.clear();opening=0;draining=false;
}

export async function unfinishedAtStartup(): Promise<UnfinishedResumeRow[]> {
  const [sessions, inputs] = await Promise.all([indexedSessions(), listInputs()]);
  const pending = new Set(inputs.filter(row => !!row.sessionId && !row.cancelledByUser && !row.deliveredAt).map(row=>row.sessionId!));
  const stoppedConversations = new Set(await recoveryStoppedChats(inputs));
  const waiting = new Map<string,number>();
  const stopped = new Set<string>();
  const jobs = new Map<string,{stage:string;canRetry:boolean;canRecreate?:boolean;destinationUnsent:boolean;pickup?:UnfinishedResumeRow['pickup']}>();
  const objectives = new Map<string,string>();
  for (const session of sessions) {
    if (!session.conversationId || session.archivedAt || session.endedAt !== null) continue;
    const held = waitManager.waitFor(session.id);
    if (held && held.conversationId === session.conversationId) waiting.set(session.id,held.wakeAt);
    if (stoppedConversations.has(session.conversationId)) stopped.add(session.id);
    const job = resumeJobFor(session.id);
    if (job && job.stage !== 'done') jobs.set(session.id,{stage:job.stage,canRetry:!!job.canRetry,
      ...(job.canRecreate !== undefined ? { canRecreate: !!job.canRecreate } : {}),
      ...(job.pickup ? { pickup: job.pickup } : {}),
      destinationUnsent:job.destinationSend.state==='not-attempted'});
    const objective = goalObjectiveFor(session.conversationId);
    if(objective) objectives.set(session.id,objective);
  }
  return unfinishedResumeRows(sessions,{waiting,pending,stopped,jobs,objectives});
}

export function unfinishedTabSlots(): number {
  // CoS browser uses the same configured limit; a conservative shared limit
  // also applies to Chrome/Edge batch requests. In-flight opens reserve slots.
  return Math.max(0,(getConfig().ui.tabsToKeepOpen??16)-observedChatTabCount()-opening-pendingTabReservations());
}

async function currentUnfinished(id:string):Promise<UnfinishedResumeRow> {
  const row=(await unfinishedAtStartup()).find(item=>item.id===id);
  const source=await getSession(id);
  if(!row || !source || source.endedAt !== null || !!source.archivedAt || !source.conversationId)
    throw new Error('This chat is no longer eligible for resume');
  if(waitManager.waitFor(id)) throw new Error('History limit is still waiting for its scheduled wake');
  return row;
}

async function resumeExact(id:string, mode:'resume'|'retry'|'recreate',
  openChat:(id:string)=>Promise<void>):Promise<void> {
  if(flights.has(id))throw new Error('This chat already has a resume request');
  if(opening>=MAX_CONCURRENT)throw new Error('Three chats are already being opened');
  if(unfinishedTabSlots()<=0)throw new Error('Browser tab limit reached; close a tab before resuming');
  flights.add(id);opening++;
  try{
    const row=await currentUnfinished(id);
    const source=await getSession(id);
    if(!source?.conversationId)throw new Error('Missing chat');
    const entry=continuationForSession(id);
    if(mode==='recreate'){
      if(!entry && row.recreate){
        const failed=resumeJobFor(id);
        if(!failed || failed.stage!=='failed' || !failed.handoffId || !failed.canRecreate ||
            !await recreateFailedResume(id,failed.token))
          throw new Error('This saved briefing is no longer safe to recreate');
        reserveOpening(id,null);
        return;
      }
      if(!row.recreate||!entry || accountMigrationContinuationForSession(id) ||
        entry.from!==source.conversationId || entry.to || entry.destinationSend.state!=='not-attempted')
        throw new Error('This continuation cannot be safely recreated');
      // A saved handoff is the authoritative brief for this ticket. Reuse its exact
      // validated text; only a ticket with no captured handoff needs a fresh local
      // recovery extraction. A stale/unsafe saved brief is not silently replaced.
      const brief=entry.handoffId
        ? await savedBriefForNewChat(id,entry.handoffId)
        : await localRecoveryBrief(id,'manual-recreate');
      if(!brief)throw new Error('This saved briefing is no longer safe to reuse');
      // A pending summary ticket may take the brief without losing the same token.
      if(entry.state==='awaiting-summary' && !entry.handoffId){
        if(!await adoptLocalBriefResume(id,entry.token,brief))throw new Error('The original resume ticket changed');
      } else if(entry.state==='awaiting-chat'){
        if(entry.handoffId && !await savedSummaryUsable(id,entry.handoffId))
          throw new Error('The saved briefing became stale before the original ticket could be cancelled');
        if(!await cancelResumeNow(id,{token:entry.token,from:entry.from}))
          throw new Error('The original resume ticket is no longer safe to replace');
        const latest=await getSession(id);
        if(!latest||latest.conversationId!==source.conversationId||latest.archivedAt)
          throw new Error('Chat changed during the recreation');
        if(entry.handoffId && !await savedSummaryUsable(id,entry.handoffId))
          throw new Error('The saved briefing became stale before the new chat could be opened');
        if(!await openLocalBriefResume(id,entry.from,brief,latest.projectId??null))
          throw new Error('A new continuation could not be created');
      } else throw new Error('This continuation is not waiting for recreation');
      reserveOpening(id,null);
      return;
    }
    if(entry){
      if(entry.from!==source.conversationId||accountMigrationContinuationForSession(id))
        throw new Error('Another migration owns this chat');
      if(mode==='retry' && row.retry){ await retrySessionResume(id);reserveOpening(id,null);return; }
      if(entry.state==='awaiting-chat' && !entry.to && entry.destinationSend.state==='not-attempted'){
        if(!queueResume(id,entry.token))throw new Error('The pending resume cannot be queued');
        reserveOpening(id,null);
        return;
      }
      if(mode==='retry') throw new Error('This resume is not eligible for retry');
      // Opening the source chat can supply a missing summary; never create a second destination.
    } else if(mode==='retry')throw new Error('There is no pending continuation to retry');
    const refreshed=await getSession(id);
    if(!refreshed||refreshed.conversationId!==source.conversationId||refreshed.archivedAt)
      throw new Error('Chat changed before opening');
    await openChat(id);
    reserveOpening(id,source.conversationId);
    wakeBrowserWork();
  }finally{flights.delete(id);opening--;}
}

export async function resumeUnfinishedOne(
  id:string, mode:'resume'|'retry'|'recreate', openChat:(id:string)=>Promise<void>
):Promise<boolean>{
  if(unfinishedTabSlots()<=0)throw new Error('Browser tab limit reached; close a tab before resuming');
  await resumeExact(id,mode,openChat);
  pendingBatch.delete(id);
  return true; // Requested/opened, never a claim that the provider resumed generation.
}

export async function resumeAllUnfinished(
  openChat:(id:string)=>Promise<void>
):Promise<{attempted:number;succeeded:number;failures:number;deferred:number;openedIds:string[];queuedIds:string[]}>{
  pendingTabReservations(); // Expire old launch reservations before forming a new batch.
  for(const row of await unfinishedAtStartup())if(row.reason!=='history-wait'&&!recentOpens.has(row.id))
    pendingBatch.add(row.id);
  const result=await drainPendingBatch(openChat);
  return {...result,deferred:pendingBatch.size,queuedIds:[...pendingBatch]};
}

// A user's single 'Resume all' click owns the remaining waves. No startup auto-resume:
// later waves run only for ids explicitly queued by that click, revalidating identity and waits.
const pendingBatch=new Set<string>();
let nextBatch:ReturnType<typeof setTimeout>|null=null;
let draining=false;
async function drainPendingBatch(openChat:(id:string)=>Promise<void>):Promise<{
  attempted:number;succeeded:number;failures:number;openedIds:string[]
}> {
  if(draining)return {attempted:0,succeeded:0,failures:0,openedIds:[]};
  draining=true;
  const openedIds:string[]=[];
  try {
    const current=await unfinishedAtStartup();
    const valid=new Set(current.filter(row=>row.reason!=='history-wait').map(row=>row.id));
    for(const id of pendingBatch)if(!valid.has(id))pendingBatch.delete(id);
    const eligible=current.filter(row=>pendingBatch.has(row.id));
    const slots=opening>=MAX_CONCURRENT?0:unfinishedTabSlots();
    const result=await resumeWave(eligible,slots,async row=>{
      try{await resumeExact(row.id,row.retry?'retry':'resume',openChat);openedIds.push(row.id);}
      finally{pendingBatch.delete(row.id);}
    },Math.max(1,MAX_CONCURRENT-opening));
    return {...result,openedIds};
  } finally {
    draining=false;
    if(nextBatch){clearTimeout(nextBatch);nextBatch=null;}
    if(pendingBatch.size) {
      nextBatch=setTimeout(()=>{nextBatch=null;void drainPendingBatch(openChat).catch(()=>undefined);},15_000);
      nextBatch.unref?.();
    }
  }
}
