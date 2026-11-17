/** The session catalog is the source of truth for the existing Marks employees.
 * A title/message is only a work label, NEVER proof of broker authorization. */
import { COMPANY_ROLES, type CompanySnapshot, type CompanyRequest } from '../shared/company.js';
import { sessionWorkingAt } from '../shared/session-activity.js';
import type { SessionEvent, SessionSummary } from '../shared/session.js';
import { indexedSessions, readRecentEvents, sessionsRoot } from './session/store.js';
import { getCompany, recordLiveDelegation } from './company-store.js';
import { requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { companyChatLinkEligibility, companyChatSourceEligible } from './company-chat-link-eligibility.js';

export const MARKS_CHAT_NAME = /^(marks(?:[1-9]\d?|-(?:coo|cto|cqo|cio|cpo|cko|cco)))\s*[—–-]\s*/i;
// Real assignments use labels such as [B3-CONT] and [I18N-21484], not only [TAREFA].
// Require both an exact employee recipient and a bracketed task identifier: free text
// naming a worker does not automatically create an assignment.
const TASK = /^(marks(?:[1-9]\d?))\s*[—–-]\s*\[([a-z0-9][a-z0-9_-]{1,47})\]\s*([^\r\n]*)/i;
// Actual CEO instructions also arrive as "[PROJECT-123] marks5, ...".
const HEADED_TASK = /^\[([a-z0-9][a-z0-9_-]{1,47})\]\s+(marks(?:[1-9]\d?))\s*[,：:—–-]\s*([^\r\n]+)/i;
const READY = /PRONTO PARA INTEGRAR:\s*([^\s]+)\s+([0-9a-f]{7,40})/i;
const active = (session:SessionSummary,now:number):boolean =>
  session.endedAt===null && session.browserRecoveryDismissedAt===undefined &&
  (sessionWorkingAt(session,now) || !!session.activeTurnId &&
    now-Math.max(session.lastToolCallAt??0,session.updatedAt)<120_000);
// An employee seat chat is titled exactly "marksN — [TAG] …" (em dash, then a bracketed tag).
// "Marks1 - Preparação" is a person's own chat (a server named marks1), never a seat's.
const SEAT_CHAT_NAME = /^marks([1-9]\d?) — \[/i;
export function marksChatPrincipal(title:string):string|null {
  const trimmed=title.trim();
  const seat=SEAT_CHAT_NAME.exec(trimmed);
  if(seat)return `marks${seat[1]}`;
  const named=MARKS_CHAT_NAME.exec(trimmed)?.[1]?.toLowerCase()??null;
  return named && !/^marks\d/.test(named) ? named : null;
}
/**
 * The principal a session is bound to by persisted CEO state only: a confirmed seat grant (by
 * session) or the CEO's explicit chat for a role. A title never answers here; it can come from a
 * chat's first message. Use this, not `marksChatPrincipal`, for identity, priority and briefs.
 */
export function companyBoundPrincipal(company:CompanySnapshot|null|undefined,sessionId:string):string|null{
  if(!company||company.demo)return null;
  for(const [seat,binding] of Object.entries(company.confirmedChatBindings??{}))
    if(company.company.seats.includes(seat)&&binding.sessionId===sessionId)return seat;
  for(const role of COMPANY_ROLES)if(company.chatBindings?.[role]===sessionId)return role;
  return null;
}
export function companyLiveState(summary:SessionSummary,answer:string,now=Date.now()):
  {state:'working'|'approval-wait'|'review'|'unverified'|'disconnected';branch?:string;sha?:string} {
  const ready=READY.exec(answer);
  if (summary.approvalWaitingAt && summary.approvalWaitingAt>(summary.lastTurnEndAt??0) &&
    now-summary.approvalWaitingAt<300_000)
    return {state:'approval-wait'};
  if(ready && !summary.activeTurnId)return {state:'review',branch:ready[1],sha:ready[2]};
  if(active(summary,now))return {state:'working'};
  return {state:summary.endedAt===null?'unverified':'disconnected'};
}
/** Automatic links choose the newest named chat; a manually bound chat stays until replaced
 * by a newer chat with the same employee name. A missing explicit chat never grants identity. */
/** Most recent activity first; a seat's title proposes candidates, it never grants anything. */
const CANDIDATE_LIMIT=6;
function seatChats(sessions:readonly SessionSummary[],seat:string):SessionSummary[]{
  // Local archive is an explicit revocation of this chat's current seat candidacy.
  // A chat left in the historical catalog must never reappear as a COO approval owner.
  return sessions.filter(s=>companyChatSourceEligible(s)&&marksChatPrincipal(s.title)===seat)
    .sort((a,b)=>b.updatedAt-a.updatedAt||b.startedAt-a.startedAt);
}
export function companySeatCandidates(sessions:readonly SessionSummary[],seat:string):SessionSummary[]{
  return seatChats(sessions,seat).filter(s=>companyChatLinkEligibility(s)==='eligible').slice(0,CANDIDATE_LIMIT);
}
/**
 * The CEO's confirmation for a seat while it still holds: no chat titled for the seat was started
 * after it. It holds by session id, whatever the catalog shows at this instant: a continuation
 * moved to another conversation, a session briefly without a conversation or title, or another
 * chat's activity must not flip the seat (production: marks3 alternated). Only a new session
 * started after the confirmation suspends it, and that one needs the CEO again.
 */
function heldConfirmation(company:CompanySnapshot,sessions:readonly SessionSummary[],seat:string){
  const confirmed=company.company.seats.includes(seat)?company.confirmedChatBindings?.[seat]:undefined;
  if(!confirmed)return null;
  if(seatChats(sessions,seat).some(s=>s.id!==confirmed.sessionId&&s.startedAt>confirmed.confirmedAt))return null;
  const session=sessions.find(s=>s.id===confirmed.sessionId);
  if(session&&!companyChatSourceEligible(session))return null;
  return {confirmed,session:session?.conversationId?session:undefined};
}
export function companyLinkedSessions(company:CompanySnapshot,sessions:readonly SessionSummary[]):Record<string,SessionSummary>{
  const ordered=[...sessions].filter(s=>companyChatLinkEligibility(s)==='eligible')
    .sort((a,b)=>b.startedAt-a.startedAt||b.updatedAt-a.updatedAt);
  const byId=new Map(ordered.map(s=>[s.id,s]));
  const result:Record<string,SessionSummary>={};
  for(const principal of [...company.company.seats,...COMPANY_ROLES]){
    const seat=company.company.seats.includes(principal);
    const held=seat?heldConfirmation(company,sessions,principal):null;
    if(held){if(held.session)result[principal]=held.session;continue;}
    const explicit=company.chatBindings[principal] ? byId.get(company.chatBindings[principal]!) : undefined;
    // A seat whose confirmation a newer session suspended proposes that newer session for the CEO.
    const confirmedAt=seat?company.confirmedChatBindings?.[principal]?.confirmedAt:undefined;
    // A newly titled seat session suspends the previous grant before it has a conversation.
    // Do not project the older chat as current during this incomplete catalog transition.
    if(seat&&confirmedAt!==undefined&&seatChats(sessions,principal).some(s=>
      s.id!==company.confirmedChatBindings?.[principal]?.sessionId&&s.startedAt>confirmedAt&&!s.conversationId))continue;
    const chats=seat?seatChats(ordered,principal):[];
    const newer=confirmedAt===undefined?undefined:
      chats.filter(s=>s.startedAt>confirmedAt).sort((a,b)=>b.startedAt-a.startedAt)[0];
    // A role's chat is only the CEO's explicit binding: a title (it can come from a first message) never names a leader.
    const latest=seat ? newer ?? chats[0] : undefined;
    const selected=latest && (!explicit||latest.startedAt>explicit.startedAt) ? latest : explicit;
    if(selected)result[principal]=selected;
  }
  return result;
}
/** Live catalog projection only; titles can propose ownership, NEVER grant it.
 * An authorization must compare the current proposed pair with the CEO's persisted pair. */
export function companyChatSuggestions(company:CompanySnapshot,sessions:readonly SessionSummary[],forApproval=false):CompanySnapshot['suggestedChatBindings']{
  const linked=companyLinkedSessions(company,sessions);
  return Object.fromEntries(company.company.seats.flatMap(seat=>{
    const session=linked[seat];
    if(session?.conversationId)return [[seat,{sessionId:session.id,conversationId:session.conversationId,
      title:session.title.slice(0,240),updatedAt:session.updatedAt}]];
    // A held confirmation whose session the catalog does not show right now stays the exact
    // confirmed pair; it never becomes another chat.
    const held=heldConfirmation(company,sessions,seat);
    return !forApproval&&held?[[seat,{sessionId:held.confirmed.sessionId,conversationId:held.confirmed.conversationId}]]:[];
  }));
}
/** Every chat titled for each seat, for the CEO to pick a different one than the suggestion. */
export function companyChatCandidates(company:CompanySnapshot,sessions:readonly SessionSummary[]):CompanySnapshot['chatCandidates']{
  return Object.fromEntries(company.company.seats.flatMap(seat=>{
    const rows=companySeatCandidates(sessions,seat).map(session=>({sessionId:session.id,conversationId:session.conversationId!,
      title:session.title.slice(0,240),updatedAt:session.updatedAt}));
    return rows.length?[[seat,rows]]:[];
  }));
}
export function companyDelegationsFromEvents(session:SessionSummary,events:readonly SessionEvent[]) {
  const cooChat=marksChatPrincipal(session.title)==='marks-coo';
  let batchStart=0,lastAt=0;
  return [...events].filter((row):row is Extract<SessionEvent,{kind:'user_message'}>=>row.kind==='user_message'&&!row.automatic)
    .sort((a,b)=>a.time-b.time).flatMap(row=>{
      const text=row.authoredText??row.message.text;
      const task=TASK.exec(text.trimStart());
      const heading=task?null:HEADED_TASK.exec(text.trimStart());
      const seat=task?.[1]??heading?.[2];
      const label=task?.[2]??heading?.[1];
      const title=task?.[3]??heading?.[3];
      if(!seat||!label||!title?.trim())return [];
      // A short sequence in a COO-titled chat groups *visual* collaboration;
      // this does not establish the speaker's identity or meeting attendance.
      if(cooChat){if(!batchStart||row.time-lastAt>90_000)batchStart=row.time;lastAt=row.time;}
      return [{sourceKey:`chat:${session.id}:${row.messageId??row.seq}`,seat:seat.toLowerCase(),
        title:(label.toUpperCase()==='TAREFA'?title.trim():`[${label}] ${title.trim()}`).slice(0,160),sessionId:session.id,
        delegatedBy:'unattested' as const,
        at:row.time, status:'assigned' as const,
        ...(cooChat?{batchId:`coo-chat:${session.id}:${batchStart}`}:{})}];
    });
}
/** A named, tagged chat is evidence of a real *work label*, not CEO/COO authority.
 * This is needed for historic employee chats whose task was recorded in the title
 * rather than as a "marksN — [TAREFA]" user message in another session. */
export function companyTaskFromTitle(session:SessionSummary) {
  if(companyChatLinkEligibility(session)!=='eligible')return null;
  const task=TASK.exec(session.title.trim());
  if(!task)return null;
  return {sourceKey:`title:${session.id}`,seat:task[1]!.toLowerCase(),
    title:`[${task[2]}] ${task[3]?.trim()??''}`.trim().slice(0,160),
    sessionId:session.id,delegatedBy:'unattested' as const,
    at:session.startedAt,status:'assigned' as const};
}

// Reuse bounded message tails until the durable session metadata changes. A new
// profile or a newly recorded message invalidates its own entries. Unlike a full
// session-history scan, an ordinary visible Company refresh is cheap.
const messageCache=new Map<string,{stamp:string;delegations:ReturnType<typeof companyDelegationsFromEvents>}>();
let cachedRoot='';
const MAX_NAMED_SCAN=120;
const MAX_OTHER_SCAN=48;
let inFlight:Promise<CompanySnapshot>|null=null;
/** Called at the normal Company refresh boundary, not by a background scan. */
export function reconcileCompanyChats():Promise<CompanySnapshot>{
  if(inFlight)return inFlight;
  const job=(async()=>{
    let company=await getCompany();
    if(company.demo)return company;
    const root=sessionsRoot();
    if(root!==cachedRoot){messageCache.clear();cachedRoot=root;}
    const all=(await indexedSessions()).filter(s=>companyChatLinkEligibility(s)==='eligible');
    const linked=companyLinkedSessions(company,all);
    const ordered=[...all].sort((a,b)=>b.updatedAt-a.updatedAt);
    // Always include employee/management chats even when 500+ unrelated sessions
    // push them beyond a global 100-session tail. Other recently active chats may
    // contain cross-chat delegations, including CEO chats without a project.
    const named=ordered.filter(s=>marksChatPrincipal(s.title));
    const selected=[...named.slice(0,MAX_NAMED_SCAN),
      ...ordered.filter(s=>!marksChatPrincipal(s.title)).slice(0,MAX_OTHER_SCAN)];
    const finalCache=new Map<string,Awaited<ReturnType<typeof companyLiveState>>>();
    async function live(seat:string){
      if(finalCache.has(seat))return finalCache.get(seat)!;
      const recipient=linked[seat];
      const recent=recipient?await readRecentEvents(recipient.id,12,{kinds:['assistant_message']}):[];
      const newest=recent.filter((e):e is Extract<SessionEvent,{kind:'assistant_message'}>=>e.kind==='assistant_message'&&e.final)
        .sort((a,b)=>b.seq-a.seq)[0];
      const state=recipient?companyLiveState(recipient,newest?.message.text??''):{state:'unverified' as const};
      finalCache.set(seat,state);return state;
    }
    const existing=new Map(company.requests.filter(r=>r.live).map(r=>[r.live!.sourceKey,r]));
    for(const session of selected){
      const stamp=`${session.updatedAt}:${session.events}:${session.userMessages}:${session.title}`;
      let cache=messageCache.get(session.id);
      if(!cache||cache.stamp!==stamp){
        // The recent reader includes canonical messages even when their seq lies
        // outside the tool-event journal's last 300 sequence numbers.
        const events=await readRecentEvents(session.id,120,{kinds:['user_message']});
        cache={stamp,delegations:companyDelegationsFromEvents(session,events)};
        messageCache.delete(session.id);messageCache.set(session.id,cache);
      }
      const fromTitle=companyTaskFromTitle(session);
      const candidates=[...cache.delegations,...(fromTitle?[fromTitle]:[])];
      for(const delegation of candidates){
        if(!company.company.seats.includes(delegation.seat))continue;
        const recipient=linked[delegation.seat];
        // Never project today's state of marksN onto an older chat for marksN.
        // A delegation in a different CEO/COO chat cannot inherit the current
        // state (or branch/SHA) of some newer, unrelated employee conversation.
        const work=recipient?.id===session.id ?
          await live(delegation.seat):{state:'unverified' as const};
        const status:CompanyRequest['status']=work.state==='working'?'working':
          work.state==='approval-wait'?'needs-ceo':work.state==='review'?'review':'assigned';
        const previous=existing.get(delegation.sourceKey);
        // Repeated refreshes must not rewrite each ticket, or downgrade a running
        // ticket just because the chat is temporarily unverified.
        if(previous && (previous.status===status || status==='assigned' || ['done','review','needs-ceo'].includes(previous.status)) &&
          (!work.branch||previous.live?.branch===work.branch) && (!work.sha||previous.live?.sha===work.sha))continue;
        company=await recordLiveDelegation({...delegation,status,
          ...(work.branch?{branch:work.branch}:{}),...(work.sha?{sha:work.sha}:{})}, requireMarkspanelAccess);
        const added=company.requests.find(r=>r.live?.sourceKey===delegation.sourceKey);
        if(added)existing.set(delegation.sourceKey,added);
      }
    }
    while(messageCache.size>300){const first=messageCache.keys().next().value;
      if(first)messageCache.delete(first);else break;}
    return company;
  })();
  inFlight=job;
  void job.finally(()=>{if(inFlight===job)inFlight=null;}).catch(()=>undefined);
  return job;
}
