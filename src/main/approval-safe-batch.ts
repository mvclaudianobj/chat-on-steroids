/** A batch is human-triggered only; never part of a COO/agent/remote action. */
import { suspiciousApprovalCard } from './approval-suspicious.js';
import { approvalCommandPrefix } from './approval-command-prefix.js';

/** Batch never widens to unknown binaries, network, publication or writes. */
function routineTool(lines:readonly string[]):boolean{
 const tools=lines.map(line=>/^Tool:\s*([a-z_]+)$/i.exec(line.trim())).filter(Boolean);
 const commands=lines.map(line=>/^cmd:\s*(.+)$/i.exec(line.trim())).filter(Boolean);
 if(tools.length!==1||tools[0]![1]!=='exec_command'||commands.length!==1)return false;
 const command=commands[0]![1]!.trim();
 // Git's apparently read-only subcommands also accept write-capable flags,
 // such as `git diff --output=/path`. Reuse the literal-command allowlist.
 return command.length<=200 && (
  !!approvalCommandPrefix(command) || /^(?:npm run (?:lint|test|verify:privacy)|npm test)$/.test(command)
 );
}
import type { ApprovalCardFacts } from './approval-wait.js';
export type BatchCandidate={sessionId:string;conversationId:string;card:ApprovalCardFacts};
export function eligibleApprovalBatch(rows:readonly BatchCandidate[]):BatchCandidate[]{
 const seen=new Set<string>();
 return rows.filter(row=>{
  const card=row.card;
  if(!row.sessionId||!row.conversationId||!card||!card.allow||card.complete!==true||!card.raw||
    !card.lines.length||card.lines.length>=8||card.lines.some(line=>line.length>=300)||
    !routineTool(card.lines)||suspiciousApprovalCard(card))return false;
  const key=JSON.stringify([row.sessionId,row.conversationId,card.id]);
  if(seen.has(key))return false;seen.add(key);return true;
 });
}
/** All-or-nothing before filing; later changes to an individual card are refused independently. */
export function batchStillCurrent(before:BatchCandidate[],after:readonly BatchCandidate[]):BatchCandidate[]{
 const live=new Map(after.map(row=>[JSON.stringify([row.sessionId,row.conversationId,row.card.id]),row]));
 return before.filter(row=>{
  const next=live.get(JSON.stringify([row.sessionId,row.conversationId,row.card.id]));
  return !!next&&JSON.stringify(row.card)===JSON.stringify(next.card);
 });
}
/** The native confirmation is not perpetual authority. The owner frame can
 * change during the awaited candidate refresh, or between two card decisions. */
export function applyApprovalBatch(rows:readonly BatchCandidate[], authorized:()=>boolean,
  cardFor:(conversationId:string)=>ApprovalCardFacts|null,
  approve:(row:BatchCandidate)=>boolean):number{
  let approved=0;
  for(const row of rows){
    if(!authorized())break;
    const current=cardFor(row.conversationId);
    if(!current||current.id!==row.card.id||current.raw!==row.card.raw||
      JSON.stringify(current.lines)!==JSON.stringify(row.card.lines)||
      suspiciousApprovalCard(current))continue;
    if(!authorized())break;
    if(approve(row))approved++;
  }
  return approved;
}

/**
 * CEO "approve all": every pending card whose Allow ChatGPT left enabled, routine or not. Only the
 * native-confirmed IPC may call this; it is never reachable by an agent, the COO or the remote API.
 */
export function eligibleCeoApproveAll(rows:readonly BatchCandidate[]):BatchCandidate[]{
 const seen=new Set<string>();
 return rows.filter(row=>{
  const card=row.card;
  if(!row.sessionId||!row.conversationId||!card||!card.id||!card.allow||!card.lines.length)return false;
  const key=JSON.stringify([row.sessionId,row.conversationId,card.id]);
  if(seen.has(key))return false;seen.add(key);return true;
 });
}
/** Counts shown in the native confirmation, so the CEO sees what the click covers. */
export function ceoApproveAllSummary(rows:readonly BatchCandidate[]):{total:number;suspicious:number;incomplete:number}{
 return {total:rows.length,
  suspicious:rows.filter(row=>!!suspiciousApprovalCard(row.card)).length,
  incomplete:rows.filter(row=>row.card.complete!==true).length};
}
/** Same freshness rules as the safe batch (frame, id, exact words), without the routine/suspicious filters. */
export function applyCeoApproveAll(rows:readonly BatchCandidate[], authorized:()=>boolean,
  cardFor:(conversationId:string)=>ApprovalCardFacts|null,
  approve:(row:BatchCandidate)=>boolean):number{
  let approved=0;
  for(const row of rows){
    if(!authorized())break;
    const current=cardFor(row.conversationId);
    if(!current||current.id!==row.card.id||current.raw!==row.card.raw||
      JSON.stringify(current.lines)!==JSON.stringify(row.card.lines)||!current.allow)continue;
    if(!authorized())break;
    if(approve(row))approved++;
  }
  return approved;
}
