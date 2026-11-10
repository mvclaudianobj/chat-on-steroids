/** One conservative board/office/RPG projection. Tickets own assignments;
 * broker observations alone attest current worker activity. */
import { COMPANY_ROLES, companySeatView, type CompanyRequest, type CompanySnapshot } from '../shared/company.js';
import type { CompanyObservabilityView } from '../main/company-observability.js';
import { companyLiveSeatState, type CompanyVisibleSeatState } from './company-live-presentation.js';

export interface OfficeEmployee {
  seat: string;
  role: typeof COMPANY_ROLES[number];
  ticket: CompanyRequest | null;
  state: CompanyVisibleSeatState;
  source: string;
  location: 'desk' | 'rest' | 'meeting';
  restKind: 'rest-free' | 'rest-confirmed' | null;
  sessionId: string | null;
}
const rank:Record<CompanyRequest['status'],number>={working:5,'needs-ceo':4,review:3,assigned:2,inbox:1,done:0};

export function companyOfficeEmployees(snapshot:CompanySnapshot, observations:CompanyObservabilityView|null, now=Date.now()):OfficeEmployee[] {
  const seats=snapshot.company.seats;
  return seats.map((seat,index)=>{
    const requests=snapshot.requests.filter(row=>row.seat===seat).sort((a,b)=>rank[b.status]-rank[a.status]||b.updatedAt-a.updatedAt);
    const ticket=requests[0]??null;
    const live=companyLiveSeatState(observations,seat,snapshot.demo,now);
    const rest=companySeatView(snapshot,seat,now);
    const state=live.state;
    const observed=observations?.seats.find(item=>item.seat===seat);
    const chatBound=!snapshot.demo&&observed?.source==='session'&&!!observed.sessionId;
    // A linked chat with no *verified* current activity may be shown resting;
    // its operational state remains unverified and grants no broker authority.
    const visualIdle=chatBound && state==='unverified';
    const group=ticket?.live?.batchId;
    const coordinating=!!group && now-ticket.createdAt<=300_000 &&
      snapshot.requests.filter(row=>row.live?.batchId===group && row.seat &&
        row.seat!==seat && row.status!=='done').length>0;
    const location=state==='meeting-present'||state==='review'||
      (coordinating && (state==='working'||state==='unverified'))?'meeting':
      state==='working'||state==='approval-wait'||state==='shell-wait'||state==='needs-ceo'?'desk':
      (visualIdle||rest.state==='rest-free'||rest.state==='rest-confirmed')?'rest':'desk';
    const bound=!!ticket?.execution && !snapshot.demo && live.state!=='unverified' && observed?.ticketId===ticket.id &&
      observed.ownerId===ticket.id && observed.runId===ticket.execution.runId && observed.workerId===ticket.execution.workerId &&
      !!observed.sessionId && !observed.error;
    return {seat,role:ticket?.owner??COMPANY_ROLES[index%COMPANY_ROLES.length]!,ticket,
      state,source:live.source,location,restKind:location==='rest'?(rest.state==='rest-confirmed'?'rest-confirmed':'rest-free'):null,
      sessionId:chatBound?observed!.sessionId??null:bound?observed!.sessionId??null:null};
  });
}
