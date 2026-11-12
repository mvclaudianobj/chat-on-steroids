import { expect,it } from 'vitest';
import { eligibleApprovalBatch,batchStillCurrent,applyApprovalBatch,eligibleCeoApproveAll,ceoApproveAllSummary,applyCeoApproveAll } from '../src/main/approval-safe-batch.js';
const make=(index:number,command='git status --short')=>({sessionId:`session-${index}`,conversationId:`conversation-${index}`,
  card:{id:`card-${index}`,allow:true,complete:true,raw:`cmd: ${command}`,lines:['Chat Marks Core','Tool: exec_command',`cmd: ${command}`]}});
it('never adds suspicious, incomplete or unidentifiable requests to approve-all',()=>{
 const a=make(1),b=make(2,'git diff --stat');
 const dangerous=make(3,'git push origin main');
 const external=make(5,'curl -I https://example.org');
 const incomplete={...make(4),card:{...make(4).card,complete:false}};
 const rows=eligibleApprovalBatch([a,b,dangerous,incomplete,external,a]);
 expect(rows.map(row=>row.sessionId)).toEqual(['session-1','session-2']);
});
it('rejects changed commands even when the card ID is reused',()=>{
 const before=eligibleApprovalBatch([make(1),make(2)]);
 const after=[make(1,'git diff --stat'),make(2)];
 expect(batchStillCurrent(before,after).map(row=>row.sessionId)).toEqual(['session-2']);
});
it('stops approving further cards when the CEO window frame is revoked during a refreshed batch',()=>{
 const candidates=eligibleApprovalBatch([make(1),make(2)]);
 let stillOwner=true;const approved:string[]=[];
 const count=applyApprovalBatch(candidates,()=>stillOwner,
   conversationId=>candidates.find(row=>row.conversationId===conversationId)?.card??null,
   row=>{approved.push(row.sessionId);stillOwner=false;return true;});
 expect(count).toBe(1);
 expect(approved).toEqual(['session-1']);
 stillOwner=false;
 expect(applyApprovalBatch(candidates,()=>stillOwner,()=>candidates[0]!.card,()=>true)).toBe(0);
});
it('rejects Git write-capable flags hidden inside read-only subcommands',()=>{
 const rows=eligibleApprovalBatch([
  make(1,'git status --short'),make(2,'git diff --stat'),
  make(3,'git diff --output=/tmp/approval-overwrite'),
  make(4,'git log --output=/tmp/approval-overwrite'),
  make(5,'git diff --ext-diff'),
  make(6,'git show --output=/tmp/approval-overwrite')
 ]);
 expect(rows.map(row=>row.sessionId)).toEqual(['session-1','session-2']);
});

it('CEO approve-all covers suspicious and incomplete cards, but never a card whose Allow is disabled',()=>{
 const routine=make(1),push=make(2,'git push origin main');
 const incomplete={...make(3),card:{...make(3).card,complete:false}};
 const blocked={...make(4),card:{...make(4).card,allow:false}};
 const rows=eligibleCeoApproveAll([routine,push,incomplete,blocked,routine]);
 expect(rows.map(row=>row.sessionId)).toEqual(['session-1','session-2','session-3']);
 expect(ceoApproveAllSummary(rows)).toEqual({total:3,suspicious:1,incomplete:1});
});
it('CEO approve-all skips a card that changed after the confirmation and stops when the frame is revoked',()=>{
 const rows=eligibleCeoApproveAll([make(1),make(2,'git push origin main'),make(3)]);
 const changed={...rows[1]!.card,raw:'cmd: other'};
 const approved:string[]=[];
 const count=applyCeoApproveAll(rows,()=>true,id=>id==='conversation-2'?changed:rows.find(row=>row.conversationId===id)!.card,row=>{approved.push(row.sessionId);return true;});
 expect(count).toBe(2);expect(approved).toEqual(['session-1','session-3']);
 let owner=true;const seen:string[]=[];
 expect(applyCeoApproveAll(rows,()=>owner,id=>rows.find(row=>row.conversationId===id)!.card,row=>{seen.push(row.sessionId);owner=false;return true;})).toBe(1);
 expect(seen).toEqual(['session-1']);
});
