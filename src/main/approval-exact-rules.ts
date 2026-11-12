/** CEO-native, durable exact tool/command/workdir approvals. Never grants broad/full access. */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { readDurable, writeDurableNow } from './durable.js';
import { suspiciousApprovalCard } from './approval-suspicious.js';
import type { ApprovalCardFacts } from './approval-wait.js';
import { approvalCommandPrefix } from './approval-command-prefix.js';

const KEY='approval-exact-rules';
const ruleSchema=z.object({id:z.string().uuid(),tool:z.literal('exec_command'),command:z.string().min(2).max(300),
  workdir:z.string().min(2).max(1200),scope:z.enum(['repo','worktree']),projectId:z.string().uuid(),
  createdAt:z.number().int().nonnegative()}).strict();
export type ApprovalExactRule=z.infer<typeof ruleSchema>;
const repoCmd=/^git\s+(?:(?:status|diff|show|log|rev-parse|ls-files|ls-tree)(?:\s+(?:--?[\w.:@/=-]+|[\w.:@/=-]+))*)$/;
const taskCmd=/^(?:npm\s+(?:run\s+(?:typecheck|lint|test|verify:privacy|verify:release|build)|test)(?:\s+--\s+[\w.:@/=-]+(?:\s+[\w.:@/=-]+)*)?|node\s+scripts\/verify-[a-z0-9-]+\.mjs)$/;
const simple=(text:string):boolean=>text.length<=300 && !/[;&|`$<>\\\n\r]/.test(text) && (repoCmd.test(text)||taskCmd.test(text)) && !!approvalCommandPrefix(text);
const field=(lines:readonly string[],name:string):string|null=>{
  const values=lines.map(line=>new RegExp(`^${name}:\\s*(.+)$`,'i').exec(line.trim())).filter((match):match is RegExpExecArray=>!!match);
  return values.length===1?values[0]![1]!.trim():null;
};
export interface ExactRuleScope {projectId:string;approvedRoots:readonly string[]}
export async function exactRuleFromCard(card:ApprovalCardFacts,context:ExactRuleScope):Promise<Omit<ApprovalExactRule,'id'|'createdAt'>|null>{
 if(!card.allow||card.complete!==true||!card.raw||card.lines.length<3||card.lines.length>=8||
   card.lines.some(line=>line.length>=300)||suspiciousApprovalCard(card))return null;
 const tool=field(card.lines,'Tool')?.toLowerCase();const command=field(card.lines,'cmd');
 const location=field(card.lines,'workdir');
 if(tool!=='exec_command'||!command||!simple(command)||!location||!path.isAbsolute(location)||
   !card.raw.includes(command)||!card.raw.includes(location)||!z.string().uuid().safeParse(context.projectId).success)return null;
 const absolute=path.resolve(location);
 if(absolute!==location||absolute.split(path.sep).includes('..'))return null;
 const stat=await fs.lstat(absolute).catch(()=>null);
 if(!stat?.isDirectory()||stat.isSymbolicLink())return null;
 const real=await fs.realpath(absolute).catch(()=>null);if(real!==absolute)return null;
 if(!context.approvedRoots.some(root=>absolute===root||absolute.startsWith(`${root}${path.sep}`)))return null;
 const scope=absolute.split(path.sep).includes('.wt')?'worktree':'repo';
 return {tool:'exec_command',command,workdir:absolute,scope,projectId:context.projectId};
}
let queue:Promise<unknown>=Promise.resolve();
let cache:ApprovalExactRule[]=[];
let ready=false;
const revoked=new Set<string>();
function serial<T>(work:()=>Promise<T>):Promise<T>{const run=queue.then(work);queue=run.catch(()=>undefined);return run;}
export function resetApprovalExactRulesForTests():void{queue=Promise.resolve();cache=[];ready=false;revoked.clear();}
async function load():Promise<ApprovalExactRule[]>{
 if(ready)return cache;
 const raw=await readDurable<unknown>(KEY);
 const parsed=z.array(ruleSchema).max(100).safeParse(raw??[]);
 if(!parsed.success)throw Error('Approval rule ledger unavailable');
 cache=parsed.data;ready=true;return cache;
}
export async function approvalExactRules():Promise<ApprovalExactRule[]>{return serial(async()=>[...await load()]);}
export async function saveExactRuleNative(card:ApprovalCardFacts,context:ExactRuleScope,stillCurrent:()=>boolean):Promise<ApprovalExactRule>{
 const candidate=await exactRuleFromCard(card,context);
 if(!candidate||!stillCurrent())throw Error('Approval rule is ineligible');
 return serial(async()=>{
  const rules=await load();
  if(!stillCurrent()||!await exactRuleFromCard(card,context))throw Error('Approval changed');
  const existing=rules.find(row=>row.projectId===candidate.projectId&&row.workdir===candidate.workdir&&row.command===candidate.command&&row.tool===candidate.tool);
  if(existing)return existing;
  if(rules.length>=100)throw Error('Too many approval rules');
  const row=ruleSchema.parse({...candidate,id:randomUUID(),createdAt:Date.now()});
  await writeDurableNow(KEY,[...rules,row]);cache=[...rules,row];return row;
 });
}
export async function revokeExactRuleNative(id:string):Promise<boolean>{
 return serial(async()=>{
  const rules=await load(),old=rules.find(row=>row.id===id);
  if(!old)return false;
  revoked.add(id);const next=rules.filter(row=>row.id!==id);
  await writeDurableNow(KEY,next);cache=next;return true;
 });
}
export async function matchExactRule(card:ApprovalCardFacts,context:ExactRuleScope):Promise<ApprovalExactRule|null>{
 const candidate=await exactRuleFromCard(card,context);if(!candidate)return null;
 return serial(async()=>{
  const rules=await load();
  return rules.find(row=>!revoked.has(row.id)&&row.projectId===candidate.projectId&&row.workdir===candidate.workdir&&
    row.scope===candidate.scope&&row.tool===candidate.tool&&row.command===candidate.command)??null;
 });
}
/** Synchronous pre-click fence: revocation is set before the async ledger write. */
export function exactRuleStillActive(id:string):boolean{return !revoked.has(id)&&cache.some(row=>row.id===id);}
