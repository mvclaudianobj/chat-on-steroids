/** Main-owned, local-only company state; never executes requests or calls external services. */
import { createHash, randomUUID } from 'node:crypto';
import { companyChatLinkEligibility } from './company-chat-link-eligibility.js';
import { RESUME_SEAT_NATIVE_PROOF } from './resume-seat-transfer-proof.js';
import { renameSync } from 'node:fs';
import { promises as fs, constants } from 'node:fs';
import path from 'node:path';
import { companySnapshotSchema, companyRoleSchema, companyRoleAssignmentSchema, companyRolePromptSchema, companyChiefSchema, companyDisplayAliasSchema, companySeats, demoCompany, emptyCompany, resolveCompanyRole, companyChangePrincipals, assertCompanySeparation, type CompanyRole, type CompanySnapshot, type CompanyRequest, type CooHostApprovalAudit, type CooHostApprovalMode } from '../shared/company.js';

let root = '';
let queue: Promise<void> = Promise.resolve();
let authoritySnapshot: CompanySnapshot | null = null;
let authorityRevision = 0;
let pendingMutations = 0;
function sameCooAuthorityState(a: CompanySnapshot, b: CompanySnapshot): boolean {
  return a.demo===b.demo && a.cooHostApproval.enabled===b.cooHostApproval.enabled && a.cooHostApproval.epoch===b.cooHostApproval.epoch &&
    JSON.stringify(a.company.roleAssignments)===JSON.stringify(b.company.roleAssignments) &&
    JSON.stringify(a.company.seats)===JSON.stringify(b.company.seats) &&
    JSON.stringify(a.chatBindings)===JSON.stringify(b.chatBindings) &&
    JSON.stringify(a.confirmedChatBindings)===JSON.stringify(b.confirmedChatBindings) &&
    JSON.stringify(a.requests)===JSON.stringify(b.requests) && JSON.stringify(a.delegation)===JSON.stringify(b.delegation);
}
const companySubscribers = new Set<() => void>();
export function onCompanySaved(listener: () => void): () => void {
  companySubscribers.add(listener);
  return () => { companySubscribers.delete(listener); };
}
export function initCompanyStore(userData: string): void { root = path.join(userData, 'company'); authoritySnapshot = null; authorityRevision++; pendingMutations = 0; }
/** Startup readiness only; the scheduler must not read Company before IPC initializes its path. */
export function companyStoreInitialized(): boolean { return root.length > 0; }
export function resetCompanyStoreForTests(): void { root = ''; queue = Promise.resolve(); authoritySnapshot = null; authorityRevision++; pendingMutations = 0; }
/** A synchronous, fail-closed view of the last persisted Company state. */
export function companyAuthoritySnapshot(): { snapshot: CompanySnapshot; revision: number } | null {
  return pendingMutations === 0 && authoritySnapshot
    ? { snapshot: companySnapshotSchema.parse(authoritySnapshot), revision: authorityRevision }
    : null;
}

async function directory(): Promise<string> {
  if (!root) throw new Error('Company storage not initialized');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(root)).isDirectory() || (await fs.lstat(root)).isSymbolicLink()) throw new Error('Invalid company directory');
  return root;
}
async function load(): Promise<CompanySnapshot> {
  let location: string;
  try { location = path.join(await directory(), 'company.json'); }
  catch (error) { authoritySnapshot = null; authorityRevision++; throw error; }
  try {
    const info = await fs.lstat(location);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 2_000_000) throw new Error('Invalid company state file');
    const snapshot=companySnapshotSchema.parse(JSON.parse(await fs.readFile(location, 'utf8')));
    if (authoritySnapshot && !sameCooAuthorityState(authoritySnapshot,snapshot)) {
      authoritySnapshot=null;
      authorityRevision++;
    }
    return snapshot;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const empty=emptyCompany();
      if (authoritySnapshot && !sameCooAuthorityState(authoritySnapshot,empty)) {
        authoritySnapshot=null;
        authorityRevision++;
      }
      return empty;
    }
    // An unreadable or malformed persisted file invalidates any previously hydrated view.
    authoritySnapshot = null;
    authorityRevision++;
    throw new Error('Company state could not be read');
  }
}
async function save(value: CompanySnapshot, assertAuthorized?: () => void): Promise<void> {
  const target = path.join(await directory(), 'company.json');
  const next = companySnapshotSchema.parse(value);
  const tmp = path.join(root, `.${randomUUID()}.tmp`);
  try { await fs.writeFile(tmp, JSON.stringify(next), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    // A serialized mutation can be queued before proof loss and reach disk later.
    // Revalidate at the final atomic publish boundary, not just at admission.
    assertAuthorized?.();
    // Atomic synchronous publish closes the event-loop gap between proof check
    // and the irreversible rename: no monitor callback can revoke mid-publish.
    renameSync(tmp, target);
    const authorityChanged=!authoritySnapshot || !sameCooAuthorityState(authoritySnapshot,next);
    authoritySnapshot = next;
    if (authorityChanged) authorityRevision++;
    for (const listener of companySubscribers) { try { listener(); } catch { /* persisted authority is independent of a view */ } }
  }
  finally { await fs.rm(tmp, { force: true }); }
}
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const job = queue.then(fn); queue = job.then(() => undefined, () => undefined); return job;
}
function serializedMutation<T>(fn: () => Promise<T>): Promise<T> {
  pendingMutations++;
  const job = serialized(fn);
  return job.finally(() => { pendingMutations = Math.max(0, pendingMutations - 1); });
}
export function getCompany(): Promise<CompanySnapshot> { return serialized(async () => {
  const snapshot = await load();
  if (pendingMutations === 0) authoritySnapshot = companySnapshotSchema.parse(snapshot);
  return snapshot;
}); }
/** One durable Company activity alert per exact employee chat crossing its warning line. */
export function recordCompanyContextAlert(sessionId: string, conversationId: string, tokens: number, warning: number): Promise<boolean> {
  return serializedMutation(async () => {
    const current = await load();
    if (current.demo || !sessionId || !conversationId || !Number.isSafeInteger(tokens) || tokens < warning) return false;
    const key = `COO context alert ${sessionId} ${conversationId}`;
    if (current.activities.some(activity => activity.message.startsWith(key))) return false;
    current.activities.unshift({ id: randomUUID(), at: Date.now(), actor: 'api', kind: 'company',
      message: `${key}: employee chat is at about ${Math.floor(tokens / 1000)}k estimated tokens; warning is ${Math.floor(warning / 1000)}k. Review before the next assignment.`.slice(0, 400) });
    current.activities = current.activities.slice(0, 1000);
    await save(current);
    return true;
  });
}
export async function resolveRole(role: CompanyRole, now = Date.now()): Promise<string> {
  const snapshot = await getCompany();
  return resolveCompanyRole(snapshot.company.roleAssignments, role, now);
}

/** Exact chat delegation record. No broker identity or completion is created by this path. */
export interface LiveDelegation {
  id?: string; sourceKey: string; seat: string; title: string; sessionId: string | null;
  delegatedBy: 'ceo' | 'marks-coo' | 'unattested' | 'api'; at: number;
  status?: CompanyRequest['status']; branch?: string; sha?: string; batchId?: string;
}
export function recordLiveDelegation(fields: LiveDelegation, assertAuthorized?: () => void): Promise<CompanySnapshot> {
  return serializedMutation(async () => {
    assertAuthorized?.();
    const current = await load();
    assertAuthorized?.();
    if (current.demo) throw new Error('Real Company required for live delegation');
    if (!current.company.seats.includes(fields.seat)) throw new Error('Unconfigured employee seat');
    const title = fields.title.trim().slice(0,160);
    if (!title || fields.at > Date.now()+60_000 || fields.at < 0) throw new Error('Invalid delegation');
    const present = current.requests.find(row=>row.live?.sourceKey===fields.sourceKey || row.id===fields.id);
    if (present && (present.live?.sourceKey!==fields.sourceKey || present.seat!==fields.seat))
      throw new Error('Delegation identity already belongs to another ticket');
    if (present) {
      // A historical scan cannot overwrite a human's completed or reviewed disposition.
      let changed=false;
      // Reconciliation cannot downgrade a ticket already explicitly reviewed or completed.
      if (fields.status && !['done','review','needs-ceo'].includes(present.status) && present.status!==fields.status) {
        present.status=fields.status;present.updatedAt=Date.now();
        present.history.push({at:present.updatedAt,actor:fields.delegatedBy,note:`Live status: ${fields.status}`});
        changed=true;
      }
      if (fields.branch && present.live && !present.live.branch){present.live.branch=fields.branch;changed=true;}
      if (fields.sha && present.live && !present.live.sha){present.live.sha=fields.sha;changed=true;}
      if (present.history.length>300) present.history=present.history.slice(-300);
      if (changed) await save(current, assertAuthorized);
      return current;
    }
    const now=Date.now();
    const id=fields.id??randomUUID();
    const status=fields.status??'assigned';
    const request:CompanyRequest={id,title,project:'Live Company',origin:fields.delegatedBy,owner:'marks-coo',
      seat:fields.seat as CompanyRequest['seat'],engine:'chatgpt',model:'observed chat',acceptance:'Review this delegated task against its instructions.',
      tokenBudget:0,timeBudgetMinutes:0,tokensUsed:0,minutesUsed:0,dueAt:null,status,
      raci:{responsible:fields.seat as `marks${number}`,accountable:'marks-coo',consulted:[],informed:['ceo']},
      live:{sessionId:fields.sessionId,sourceKey:fields.sourceKey,delegatedBy:fields.delegatedBy,
        ...(fields.branch?{branch:fields.branch}:{}),...(fields.sha?{sha:fields.sha}:{}),...(fields.batchId?{batchId:fields.batchId}:{})},
      history:[{at:fields.at,actor:fields.delegatedBy,note:`Observed task for ${fields.seat}; provenance: ${fields.delegatedBy}; not broker authorization`}],
      createdAt:fields.at,updatedAt:now};
    current.requests.unshift(request);
    current.activities.unshift({id:randomUUID(),at:now,actor:fields.delegatedBy,kind:'request',
      requestId:id,message:`Delegated to ${fields.seat}: ${title}`.slice(0,400)});
    current.activities=current.activities.slice(0,1000);
    await save(current, assertAuthorized);return current;
  });
}
export function updateLiveDelegation(id:string,status:CompanyRequest['status'],branch?:string,sha?:string,assertAuthorized?:()=>void):Promise<CompanySnapshot>{
  return serializedMutation(async()=>{
    assertAuthorized?.();
    const company=await load();
    assertAuthorized?.();
    const ticket=company.requests.find(row=>row.id===id && row.live);
    if(!ticket)throw new Error('Live Company ticket not found');
    if(ticket.status===status && (!branch||ticket.live?.branch===branch) && (!sha||ticket.live?.sha===sha))return company;
    ticket.status=status;ticket.updatedAt=Date.now();
    ticket.live!.statusSource='manual';
    if(branch)ticket.live!.branch=branch;
    if(sha)ticket.live!.sha=sha;
    ticket.history.push({at:ticket.updatedAt,actor:'api',note:`Manual API status: ${status}; ${status==='done'?'completion not verified by broker':'no broker receipt'}`});
    ticket.history=ticket.history.slice(-300);
    company.activities.unshift({id:randomUUID(),at:ticket.updatedAt,actor:'api',kind:'request',
      requestId:id,message:`Live ticket ${id}: manual status ${status} (not broker verified)`});
    company.activities=company.activities.slice(0,1000);
    await save(company, assertAuthorized);return company;
  });
}

/** Migration is deliberately separate from sample data insertion and broker admission.
 * The complete demo must reach a private immutable backup before the empty live view is published. */
function blankFromDemo(demo: CompanySnapshot, backupId: string, startedAt: number): CompanySnapshot {
  const live = emptyCompany();
  live.company = { ...demo.company, seats: [...demo.company.seats] };
  live.demoRecovery = { backupId, startedAt };
  return companySnapshotSchema.parse(live);
}
async function backupDirectory(): Promise<string> {
  const destination = path.join(await directory(), 'demo-backups');
  await fs.mkdir(destination, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(destination);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid demo backup directory');
  await fs.chmod(destination, 0o700);
  return destination;
}
async function readDemoBackup(id: string): Promise<CompanySnapshot> {
  const file = path.join(await backupDirectory(), `${id}.json`);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 2_100_000) throw new Error('Invalid demo backup');
    const saved: unknown = JSON.parse(await handle.readFile('utf8'));
    if (!saved || typeof saved !== 'object') throw new Error('Invalid demo backup');
    const record = saved as Record<string, unknown>;
    if (record['version'] !== 1 || record['backupId'] !== id || typeof record['sha256'] !== 'string') throw new Error('Invalid demo backup');
    // Verify the original bytes before migration inserts defaults into legacy demo snapshots.
    if (createHash('sha256').update(JSON.stringify(record['snapshot'])).digest('hex') !== record['sha256'])
      throw new Error('Demo backup integrity check failed');
    const snapshot = companySnapshotSchema.parse(record['snapshot']);
    if (!snapshot.demo) throw new Error('Demo backup integrity check failed');
    return snapshot;
  } finally { await handle.close(); }
}
export function activateRealCompany(assertAuthorized?: () => void): Promise<CompanySnapshot> {
  return serializedMutation(async () => {
    assertAuthorized?.();
    const demo = await load();
    if (!demo.demo) throw new Error('Only a demonstration can be converted to a real company');
    const backupId = randomUUID(), startedAt = Date.now();
    const source = companySnapshotSchema.parse(demo);
    const record = {version:1,backupId,createdAt:startedAt,sha256:createHash('sha256').update(JSON.stringify(source)).digest('hex'),snapshot:source};
    const file = path.join(await backupDirectory(), `${backupId}.json`);
    // A completed file flush precedes replacing company.json, even if the app exits suddenly.
    const handle = await fs.open(file, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); }
    finally { await handle.close(); }
    await readDemoBackup(backupId);
    const live = blankFromDemo(source, backupId, startedAt);
    await save(live, assertAuthorized);
    return live;
  });
}
export function restoreDemoCompany(assertAuthorized?: () => void): Promise<CompanySnapshot> {
  return serializedMutation(async () => {
    assertAuthorized?.();
    const current = await load();
    if (current.demo || !current.demoRecovery) throw new Error('No real company with a demo backup to restore');
    const original = await readDemoBackup(current.demoRecovery.backupId);
    // Roll back only while absolutely no real work/configuration has been authored since transition.
    const pristine = blankFromDemo(original, current.demoRecovery.backupId, current.demoRecovery.startedAt);
    if (JSON.stringify(current) !== JSON.stringify(pristine))
      throw new Error('Real company has changed; backup retained, automatic restore refused');
    await save(original, assertAuthorized);
    return original;
  });
}
export function mutateCompany(action: 'demo' | 'configure' | 'bindChat' | 'chatLinkMenu' | 'accountMigrationRebind' | 'resumeRebind' | 'resumeFallbackSeatTransfer' | 'confirmChatBindings' | 'revokeConfirmedChatBinding' | 'roleAssignment' | 'rolePrompt' | 'displayAlias' | 'separationException' | 'separationExceptionRevoke' | 'create' | 'prepare' | 'move' | 'seat' | 'authorize' | 'report' | 'confirm' | 'confirmDelegated' | 'delegationGrant' | 'delegationRevoke' | 'delegationDeny' | 'delegationTriage' | 'meeting' | 'attendance' | 'minutes' | 'reserve' | 'bind' | 'progress' | 'inviteReserve' | 'inviteDelivered' | 'autoPlanReserve' | 'autoPlanBind' | 'autoPlanConversation' | 'autoPlanReceive' | 'autoReviewerReserve' | 'autoReviewerBind' | 'autoReviewerConversation' | 'autoHandoffReserve' | 'autoHandoffSent' | 'autoReview' | 'autoFinish' | 'autoNeedsCeo' | 'cooHostPolicy' | 'cooHostAudit', payload: unknown, assertAuthorized?: () => void): Promise<CompanySnapshot> {
  return serializedMutation(async () => {
    assertAuthorized?.();
    const current = await load();
    assertAuthorized?.();
    if (action === 'demo') {
      if (current.requests.length || current.meetings.length || current.delegationAudit.length) throw new Error('Example data requires an empty company');
      const demo = demoCompany(); await save(demo, assertAuthorized); return demo;
    }
    const now = Date.now();
    if (action === 'separationException' || action === 'separationExceptionRevoke') {
      if (current.demo) throw new Error('Only live Company changes can receive CEO exceptions');
      const fields = payload as { id: string; reason?: string; expected: ReturnType<typeof companyChangePrincipals> };
      const request = current.requests.find(row => row.id === fields.id && !!row.seat);
      if (!request || request.status === 'done') throw new Error('A current, assigned change is required');
      const effective = companyChangePrincipals(current.company.roleAssignments, request.seat!, now);
      if (JSON.stringify(effective) !== JSON.stringify(fields.expected))
        throw new Error('Role assignments changed during CEO authorization; try again');
      if (action === 'separationException') {
        if (!fields.reason?.trim() || fields.reason.trim().length > 400)
          throw new Error('The CEO must state a reason for this exception');
        if (new Set(Object.values(effective)).size === 3) throw new Error('No conflict requires an exception');
        if (request.separationException) throw new Error('Revoke the existing exception before replacing it');
        request.separationException = { ...effective, approvedBy: 'ceo', at: now, reason: fields.reason.trim() };
      } else {
        if (!request.separationException) throw new Error('No CEO exception to revoke');
        delete request.separationException;
      }
      request.updatedAt = now;
      const note = action === 'separationException' ?
        `CEO authorized separation exception: ${effective.implementer} / ${effective.reviewer} / ${effective.launcher}; ${fields.reason}` :
        'CEO revoked separation exception';
      request.history.push({at:now,actor:'ceo',note:note.slice(0,400)});
      request.history=request.history.slice(-300);
      current.activities.unshift({id:randomUUID(),at:now,actor:'ceo',kind:'company',requestId:request.id,
        message:note.slice(0,400)});
      current.activities=current.activities.slice(0,1000);
      await save(current, assertAuthorized);return current;
    }
    if (action === 'resumeFallbackSeatTransfer') {
      // This is NOT a generic agent/company mutation. Only the main-process
      // isTrusted-click + native dialog path can provide the private proof.
      const fields = payload as {
        nativeProof?: symbol; operation: 'transfer' | 'undo'; principal: string; principals: string[];
        token: string; answerMessageId: string; inputId: string;
        sourceSessionId: string; sourceConversationId: string;
        destinationSessionId: string; destinationConversationId: string;
        expectedCompany: string;
      };
      if (fields.nativeProof !== RESUME_SEAT_NATIVE_PROOF || current.demo ||
          !fields.token || !fields.answerMessageId ||
          !fields.sourceSessionId || !fields.sourceConversationId ||
          fields.destinationSessionId !== fields.inputId || !fields.destinationConversationId ||
          fields.sourceSessionId === fields.destinationSessionId ||
          fields.sourceConversationId === fields.destinationConversationId ||
          (fields.operation !== 'transfer' && fields.operation !== 'undo'))
        throw new Error('Private native CEO confirmation required');
      const fingerprint = JSON.stringify({
        chatBindings: current.chatBindings, confirmedChatBindings: current.confirmedChatBindings
      });
      if (fields.expectedCompany !== fingerprint)
        throw new Error('Company seat bindings changed during confirmation');
      const fromSessionId = fields.operation === 'transfer' ? fields.sourceSessionId : fields.destinationSessionId;
      const toSessionId = fields.operation === 'transfer' ? fields.destinationSessionId : fields.sourceSessionId;
      const toConversationId = fields.operation === 'transfer'
        ? fields.destinationConversationId : fields.sourceConversationId;
      const expectedConversationId = fields.operation === 'transfer'
        ? fields.sourceConversationId : fields.destinationConversationId;
      const actual = [
        ...Object.entries(current.confirmedChatBindings).filter(([seat, binding]) =>
          current.company.seats.includes(seat) && binding.sessionId === fromSessionId &&
          binding.conversationId === expectedConversationId).map(([seat]) => seat),
        ...Object.entries(current.chatBindings).filter(([role, id]) =>
          current.company.roles.some(value => value === role) && id === fromSessionId).map(([role]) => role)
      ].sort();
      if (!Array.isArray(fields.principals) || !fields.principals.length ||
          new Set(fields.principals).size !== fields.principals.length ||
          JSON.stringify(fields.principals) !== JSON.stringify(actual) ||
          fields.principal !== actual.join(', '))
        throw new Error('Original Company bindings are no longer exact');
      if (Object.values(current.confirmedChatBindings).some(binding =>
            binding.sessionId === toSessionId || binding.conversationId === toConversationId) ||
          Object.values(current.chatBindings).some(id => id === toSessionId))
        throw new Error('Destination already belongs to another Company principal');
      const { getSession } = await import('./session/store.js');
      const [source, destination] = await Promise.all([
        getSession(fields.sourceSessionId), getSession(fields.destinationSessionId)
      ]);
      assertAuthorized?.();
      if (!source || !destination || source.conversationId !== fields.sourceConversationId ||
          destination.conversationId !== fields.destinationConversationId ||
          source.origin?.kind === 'worker' || destination.origin?.kind === 'worker' ||
          source.origin?.kind === 'helper' || destination.origin?.kind === 'helper' ||
          (source.projectId ?? null) !== (destination.projectId ?? null) ||
          destination.archivedAt || (fields.operation === 'undo' && source.archivedAt) ||
          (fields.operation === 'transfer' && source.archivedAt))
        throw new Error('The exact rescue A/B pair changed during CEO confirmation');
      for (const principal of actual) {
        const held = current.confirmedChatBindings[principal];
        if (held && current.company.seats.includes(principal))
          current.confirmedChatBindings[principal] = {
            ...held, sessionId: toSessionId, conversationId: toConversationId
          };
        else current.chatBindings[principal] = toSessionId;
      }
      // In-flight low-risk approval must be rechecked under the new session.
      current.cooHostApproval.epoch++;
      current.cooHostApproval.changedAt = now;
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'ceo', kind: 'company',
        message: ('CEO ' + (fields.operation === 'transfer' ? 'transferred' : 'reversed') +
          ' rescue ' + fields.token.slice(0, 12) + ' for ' + fields.principal +
          ': ' + fromSessionId + ' -> ' + toSessionId +
          '; firstAnswer ' + fields.answerMessageId).slice(0, 400) });
      current.activities = current.activities.slice(0, 1000);
      await save(current, assertAuthorized);
      return current;
    }
    if (action === 'accountMigrationRebind' || action === 'resumeRebind') {
      // The app moved this exact session S from chat A to chat B because A belongs to another
      // ChatGPT account (session/account-migration.ts). A CEO confirmation holds by session, so
      // only the bindings naming S *and* A follow it; confirmedBy/confirmedAt stay the CEO's.
      // Any other pairing is left for the CEO, and nothing here creates a new grant.
      const fields = payload as { sessionId: string; from: string; to: string };
      if (current.demo || !fields.sessionId || !fields.from || !fields.to || fields.from === fields.to) return current;
      const seats = Object.entries(current.confirmedChatBindings)
        .filter(([seat, binding]) => current.company.seats.includes(seat) &&
          binding.sessionId === fields.sessionId && binding.conversationId === fields.from)
        .map(([seat]) => seat);
      if (!seats.length) return current;
      if (Object.values(current.confirmedChatBindings).some(binding => binding.conversationId === fields.to))
        throw new Error('One conversation cannot belong to several employees');
      for (const seat of seats) current.confirmedChatBindings[seat] = { ...current.confirmedChatBindings[seat]!, conversationId: fields.to };
      // An in-flight Allow under the previous chat can no longer be admitted.
      current.cooHostApproval.epoch++;
      current.cooHostApproval.changedAt = now;
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'unattested', kind: 'company',
        message: `${action === 'resumeRebind' ? 'Briefing recreation' : 'Account migration'} moved the confirmed chat of ${seats.join(', ')} to its new conversation`.slice(0, 400) });
      current.activities = current.activities.slice(0, 1000);
      await save(current, assertAuthorized); return current;
    }
    if (action === 'chatLinkMenu') {
      if (current.demo) throw new Error('Only live Company chats may be linked');
      const fields = payload as { operation: 'link' | 'unlink'; principal: string; sessionId: string;
        conversationId: string; expected: string; confirmedAt: number };
      const principal = companyChiefSchema.parse(fields.principal);
      const seat = current.company.seats.includes(principal);
      if (!seat && !current.company.roles.includes(principal as CompanyRole))
        throw new Error('Company principal is not configured');
      if (!fields.sessionId || !fields.conversationId ||
          !Number.isSafeInteger(fields.confirmedAt) || fields.confirmedAt < 0 || fields.confirmedAt > now)
        throw new Error('Invalid CEO chat-link confirmation');
      // The native modal names the exact previous occupant(s). A concurrent change
      // invalidates consent instead of silently replacing somebody else's work chat.
      if (JSON.stringify({ chatBindings: current.chatBindings, confirmedChatBindings: current.confirmedChatBindings }) !== fields.expected)
        throw new Error('Company chat ownership changed during confirmation');
      // The dialog's selected session can be rebound/archived while this
      // serialized mutation waits for Company disk reads. Reject that stale
      // CEO consent before publishing the binding to the durable store.
      const { getSession } = await import('./session/store.js');
      const selected = await getSession(fields.sessionId);
      assertAuthorized?.();
      if (companyChatLinkEligibility(selected) !== 'eligible' ||
          selected!.conversationId !== fields.conversationId)
        throw new Error('Chat changed during confirmation');
      const previous = seat ? current.confirmedChatBindings[principal]?.sessionId ?? current.chatBindings[principal] ?? null
        : current.chatBindings[principal] ?? null;
      if (fields.operation === 'unlink') {
        if (previous !== fields.sessionId) throw new Error('Chat is no longer linked to this principal');
        if (seat) { delete current.confirmedChatBindings[principal]; delete current.chatBindings[principal]; }
        else delete current.chatBindings[principal];
      } else if (fields.operation === 'link') {
        // Chat roles and one confirmed seat may coexist; never silently unlink another
        // role or seat merely because the CEO selected one principal in this dialog.
        for (const [other, binding] of Object.entries(current.confirmedChatBindings))
          if (seat && other !== principal && (binding.sessionId === fields.sessionId || binding.conversationId === fields.conversationId))
            throw new Error(`Chat already belongs to seat ${other}; unlink that seat first`);
        if (seat) {
          delete current.chatBindings[principal];
          current.confirmedChatBindings[principal] = {
            sessionId: fields.sessionId, conversationId: fields.conversationId,
            confirmedBy: 'ceo', confirmedAt: fields.confirmedAt
          };
        } else current.chatBindings[principal] = fields.sessionId;
      } else throw new Error('Unsupported link operation');
      current.cooHostApproval.epoch++;
      current.cooHostApproval.changedAt = now;
      const to = fields.operation === 'unlink' ? 'unlinked' : fields.sessionId;
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'ceo', kind: 'company',
        message: `CEO chat link ${principal}: ${previous ?? 'none'} -> ${to}; conversation ${fields.conversationId}`.slice(0, 400) });
      current.activities = current.activities.slice(0, 1000);
      await save(current, assertAuthorized);
      return current;
    }
    if (action === 'bindChat') {
      if (current.demo) throw new Error('Real Company required to link a work chat');
      const fields = payload as {principal:string;sessionId:string|null;expectedSessionId?:string|null};
      const principal = companyChiefSchema.parse(fields.principal);
      if (!current.company.seats.includes(principal) && !current.company.roles.includes(principal as CompanyRole))
        throw new Error('Company principal is not configured');
      if (fields.expectedSessionId !== undefined && (current.chatBindings[principal] ?? null) !== fields.expectedSessionId)
        throw new Error('Company chat binding changed during CEO confirmation');
      if (fields.sessionId === null) delete current.chatBindings[principal];
      else {
        const { getSession } = await import('./session/store.js');
        const selected = await getSession(fields.sessionId);
        assertAuthorized?.();
        if (companyChatLinkEligibility(selected) !== 'eligible')
          throw new Error('Chat changed during confirmation');
        current.chatBindings[principal] = fields.sessionId;
      }
      current.activities.unshift({id:randomUUID(),at:now,actor:'ceo',kind:'company',
        message:`Chat for ${principal}: ${fields.sessionId ?? 'automatic'}`});
      current.activities=current.activities.slice(0,1000);
      await save(current, assertAuthorized);return current;
    }
    if (action === 'confirmChatBindings' || action === 'revokeConfirmedChatBinding') {
      if(current.demo)throw new Error('Real Company required to confirm work chats');
      if(action==='revokeConfirmedChatBinding'){
        const details=payload as {seat:string;expected?:{sessionId:string;conversationId:string;confirmedAt:number}};
        const seat=details.seat;
        if(!current.company.seats.includes(seat))throw new Error('Unknown employee seat');
        if(details.expected && (current.confirmedChatBindings[seat]?.sessionId!==details.expected.sessionId ||
          current.confirmedChatBindings[seat]?.conversationId!==details.expected.conversationId ||
          current.confirmedChatBindings[seat]?.confirmedAt!==details.expected.confirmedAt))
          throw new Error('Company binding changed during CEO confirmation');
        if(!current.confirmedChatBindings[seat])return current;
        delete current.confirmedChatBindings[seat];
        current.activities.unshift({id:randomUUID(),at:now,actor:'ceo',kind:'company',message:`CEO revoked confirmed chat ownership for ${seat}`});
      } else {
        const grant=payload as {entries:Array<{seat:string;sessionId:string;conversationId:string}>;confirmedAt?:number;
          expectedSeatCount?:number; expectedBindings?:Array<{seat:string;sessionId:string|null;conversationId:string|null;confirmedAt:number|null}>};
        const entries=grant.entries;
        // This timestamp is supplied only by main's validated native dialog path, not the renderer.
        const confirmedAt=grant.confirmedAt;
        if(confirmedAt!==undefined&&(!Number.isSafeInteger(confirmedAt)||confirmedAt<0||confirmedAt>now))
          throw new Error('Invalid confirmation cutoff');
        if(!entries.length || entries.length>current.company.seats.length)throw new Error('Invalid confirmation batch');
        if(grant.expectedSeatCount !== undefined && current.company.seatCount !== grant.expectedSeatCount)
          throw new Error('Company seat count changed during CEO confirmation');
        if(grant.expectedBindings?.some(expected => {
          const binding = current.confirmedChatBindings[expected.seat];
          return (binding?.sessionId ?? null) !== expected.sessionId ||
            (binding?.conversationId ?? null) !== expected.conversationId ||
            (binding?.confirmedAt ?? null) !== expected.confirmedAt;
        })) throw new Error('Company binding changed during CEO confirmation');
        const seats=new Set(entries.map(row=>row.seat));
        if(seats.size!==entries.length||entries.some(row=>!current.company.seats.includes(row.seat)||!row.sessionId||!row.conversationId))
          throw new Error('Invalid seat confirmation');
        // The session may have been rebound or archived while native CEO consent
        // was open, or while this serialized Company mutation waited for disk I/O.
        const { getSession } = await import('./session/store.js');
        for (const entry of entries) {
          const selected = await getSession(entry.sessionId);
          assertAuthorized?.();
          if (companyChatLinkEligibility(selected) !== 'eligible' ||
              selected!.conversationId !== entry.conversationId)
            throw new Error('Chat changed during confirmation');
        }
        const merged={...current.confirmedChatBindings};
        for(const entry of entries)merged[entry.seat]={sessionId:entry.sessionId,conversationId:entry.conversationId,confirmedBy:'ceo',confirmedAt:confirmedAt??now};
        if(new Set(Object.values(merged).map(row=>row.conversationId)).size!==Object.keys(merged).length)
          throw new Error('One conversation cannot belong to several employees');
        current.confirmedChatBindings=merged;
        current.activities.unshift({id:randomUUID(),at:now,actor:'ceo',kind:'company',message:`CEO confirmed exact chat ownership for ${entries.map(row=>row.seat).join(', ')}`.slice(0,400)});
      }
      // An in-flight Allow under a previous binding can no longer be admitted.
      current.cooHostApproval.epoch++;
      current.cooHostApproval.changedAt=now;
      current.activities=current.activities.slice(0,1000);
      await save(current, assertAuthorized);return current;
    }
    if (action === 'displayAlias') {
      const fields = payload as { principal: string; alias: string | null };
      const principal = companyChiefSchema.parse(fields.principal);
      const isRole = current.company.roles.includes(principal as CompanyRole);
      if (!isRole && !current.company.seats.includes(principal)) throw new Error('Unknown employee seat');
      const alias = fields.alias === null ? null : companyDisplayAliasSchema.parse(fields.alias);
      const names = isRole ? current.company.roleAliases : current.company.seatAliases;
      if ((names[principal] ?? null) === alias) return current;
      if (alias === null) delete names[principal]; else names[principal] = alias;
      current.activities.unshift({id:randomUUID(),at:now,actor:'ceo',kind:'company',
        message:`Display alias ${principal} ${alias === null ? 'cleared' : 'updated'}`});
      current.activities=current.activities.slice(0,1000);
      await save(current, assertAuthorized);
      return current;
    }
    if (action === 'rolePrompt') {
      const fields = payload as { role: CompanyRole; prompt: string | null };
      const role = companyRoleSchema.parse(fields.role);
      const prompt = fields.prompt === null ? null : companyRolePromptSchema.parse(fields.prompt);
      if ((current.company.rolePrompts[role] ?? null) === prompt) return current;
      if (prompt === null) delete current.company.rolePrompts[role];
      else current.company.rolePrompts[role] = prompt;
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'ceo', kind: 'company',
        message: `Role instructions for ${role} ${prompt === null ? 'restored to default' : 'updated'}` });
      current.activities = current.activities.slice(0, 1000);
      // Role guidance is never included in authorization grants or session bindings.
      await save(current, assertAuthorized);
      return current;
    }
    if (action === 'roleAssignment') {
      const fields = payload as { role: CompanyRole; assignment: CompanySnapshot['company']['roleAssignments'][CompanyRole];
        expectedAssignment?: CompanySnapshot['company']['roleAssignments'][CompanyRole] };
      const role = fields.role;
      const assignment = companyRoleAssignmentSchema.parse(fields.assignment);
      if (!current.company.roles.includes(role)) throw new Error('Unknown Company role');
      for (const holder of [assignment.primary, assignment.substitute]) {
        if (/^marks\d+$/.test(holder) && !current.company.seats.includes(holder))
          throw new Error('Role holder must be a configured employee');
      }
      const previous = current.company.roleAssignments[role];
      if (fields.expectedAssignment && JSON.stringify(previous) !== JSON.stringify(fields.expectedAssignment))
        throw new Error('Role assignment changed during CEO confirmation');
      if (JSON.stringify(previous) === JSON.stringify(assignment)) return current;
      current.company.roleAssignments[role] = assignment;
      if (role === 'marks-coo') {
        // A changed appointment or away window invalidates every pending COO Allow.
        current.cooHostApproval.epoch++;
        current.cooHostApproval.changedAt = now;
      }
      const describe = (entry: typeof assignment) => `${entry.primary} / ${entry.substitute} / ${entry.awayFrom ?? 'available'}–${entry.awayUntil ?? 'available'}`;
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'ceo', kind: 'company',
        message: `Role ${role}: ${describe(previous)} → ${describe(assignment)}`.slice(0, 400) });
      current.activities = current.activities.slice(0, 1000);
      await save(current, assertAuthorized);
      return current;
    }
    if (action === 'cooHostPolicy') {
      if (current.demo) throw new Error('COO host approval requires a real company');
      const fields = payload as { enabled: boolean; riskTerms: string[]; categories?: CompanySnapshot['cooHostApproval']['categories']; mode?: CooHostApprovalMode };
      const terms = [...new Set(fields.riskTerms.map(term => term.trim().toLowerCase()).filter(term => term.length >= 2))];
      const policy = current.cooHostApproval;
      // Every change is a new epoch: an answer authorized under the previous one is never sent.
      // Only an enabling change, which main confirms natively with this exact mode, sets the mode:
      // an enabling payload without one is strict, and a disabling payload keeps the CEO's last
      // confirmed choice whatever it carries.
      const mode = fields.enabled ? fields.mode ?? 'strict' : policy.mode ?? 'strict';
      current.cooHostApproval = { ...policy, enabled: fields.enabled, riskTerms: terms, ...(fields.categories ? { categories: fields.categories } : {}), mode, epoch: policy.epoch + 1, changedAt: now };
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'ceo', kind: 'company',
        message: `COO host approval ${fields.enabled ? 'enabled' : 'revoked'} · mode ${mode} · ${terms.length} risk terms (epoch ${policy.epoch + 1})` });
      current.activities = current.activities.slice(0, 1000);
      await save(current, assertAuthorized); return current;
    } else if (action === 'cooHostAudit') {
      if (current.demo) throw new Error('COO host approval requires a real company');
      const entry = payload as CooHostApprovalAudit;
      const policy = current.cooHostApproval;
      // Only an Allow needs the authority it claims, checked here under the store's own queue.
      if (entry.decision === 'allowed' && (!policy.enabled || policy.epoch !== entry.epoch))
        throw new Error('COO host approval authority changed');
      if (policy.audit.some(row => row.conversationId === entry.conversationId && row.cardId === entry.cardId && row.decision === entry.decision))
        return current;
      policy.audit.unshift(entry);
      policy.audit = policy.audit.slice(0, 300);
      if (entry.decision !== 'clicked')
        current.activities.unshift({ id: randomUUID(), at: now, actor: entry.actor, kind: 'company', ...(entry.requestId ? { requestId: entry.requestId } : {}),
          message: `Host approval ${entry.decision}: ${entry.tool} · ${entry.mode ?? 'strict'} · ${entry.category ?? 'legacy'} · ${entry.command ?? 'approval'} · ${entry.seat ?? entry.conversationId} · ${entry.reason}`.slice(0, 400) });
      current.activities = current.activities.slice(0, 1000);
      await save(current, assertAuthorized); return current;
    } else if (action === 'prepare') {
      if (current.demo) throw new Error('Convert the demonstration before assigning real workers');
      const fields = payload as { id: string; seat: string };
      const request = current.requests.find(row => row.id === fields.id);
      if (!request || request.status !== 'inbox' || request.execution || request.seat) throw new Error('Only a new inbox ticket can be prepared');
      if (!current.company.seats.slice(0,10).includes(fields.seat as `marks${number}`) ||
        current.requests.some(row => row.id !== fields.id && row.seat === fields.seat &&
          (row.status === 'working' || row.execution && ['admitted','running','awaiting-authorization'].includes(row.execution.phase))))
        throw new Error('Selected seat is unavailable for a real worker');
      request.seat = fields.seat as `marks${number}`; request.status = 'assigned'; request.updatedAt = now;
      request.history.push({at:now,actor:'ceo',note:`Prepared configured seat ${fields.seat}; broker admission still requires approval`,from:'inbox',to:'assigned'});
      current.activities.unshift({id:randomUUID(),at:now,actor:'ceo',kind:'seat',requestId:request.id,message:`Ticket assigned to ${fields.seat}; worker not started`});
      await save(current, assertAuthorized); return current;
    }
    if (action.startsWith('auto')) {
      const fields = payload as { id: string; workerId?: string; runId?: string; conversationId?: string;
        reportId?: string; plan?: Array<{ seat: string; title: string; acceptance: string }>;
        minutes?: string; childId?: string; queuedId?: string; receiptId?: string; reason?: string };
      const rootRequest = current.requests.find(row=>row.id===fields.id);
      const workflow = rootRequest?.workflow;
      if (!rootRequest || !workflow || current.demo) throw new Error('No real COO workflow');
      const planner = workflow.planner;
      if (action === 'autoPlanReserve') {
        if (workflow.phase !== 'planning' || planner) throw new Error('COO planner already reserved');
        workflow.planner = { runId:null, workerId:null, conversationId:null, reportId:null };
      } else if (action === 'autoPlanBind') {
        if (workflow.phase !== 'planning' || !planner || planner.runId || planner.workerId) throw new Error('COO planner already bound');
        planner.runId=fields.runId!;planner.workerId=fields.workerId!;
      } else if (action === 'autoPlanConversation') {
        if (!planner?.runId || !planner.workerId || workflow.phase === 'done' ||
            (planner.conversationId && planner.conversationId!==fields.conversationId)) throw new Error('COO worker binding changed');
        planner.conversationId=fields.conversationId!;
      } else if (action === 'autoPlanReceive') {
        if (workflow.phase!=='planning'||!planner?.runId||!planner.workerId||!planner.conversationId||
            planner.reportId||!fields.reportId||fields.plan?.length!==2 || current.company.seatCount<2)
          throw new Error('COO plan is missing a verified report or two workers');
        const allowed=new Set(current.company.seats);
        const seats=fields.plan.map(item=>item.seat);
        if (new Set(seats).size!==2 || seats.some(seat=>!allowed.has(seat)) ||
            fields.plan.some(item=>!item.title.trim()||item.title.length>160||!item.acceptance.trim()||item.acceptance.length>1200 ||
              current.requests.some(row=>row.seat===item.seat && (row.status==='working'||
                row.execution && ['admitted','running','awaiting-authorization'].includes(row.execution.phase)))))
          throw new Error('COO selected duplicate, unavailable or invalid seats');
        const children=fields.plan.map(item=>{
          const child:CompanyRequest={...rootRequest,id:randomUUID(),title:item.title,acceptance:item.acceptance,
            owner:rootRequest.owner,seat:item.seat as CompanyRequest['seat'],parentId:rootRequest.id,
            workflow:undefined,status:'assigned',execution:undefined,cooConfirmation:undefined,separationException:undefined,
            tokensUsed:0,minutesUsed:0,createdAt:now,updatedAt:now,
            raci:{responsible:item.seat as `marks${number}`,accountable:'marks-coo',consulted:[],informed:['ceo']},
            history:[{at:now,actor:'marks-coo',note:`Delegated from ${rootRequest.id}`}]};
          delete child.workflow;delete child.execution;delete child.cooConfirmation;delete child.separationException;
          return child;
        });
        const meetingId=randomUUID();
        current.meetings.unshift({id:meetingId,title:`Planning: ${rootRequest.title}`,kind:'ad-hoc',
          agenda:rootRequest.acceptance,participants:['ceo','marks-coo',...seats as `marks${number}`[]],
          invitations:seats.map(seat=>({seat:seat as `marks${number}`,state:'invited' as const,contribution:'',confirmedAt:null,evidence:null})),
          at:now,durationMinutes:30,minutes:(fields.minutes??'').slice(0,5000),
          decisions:children.map(child=>`${child.seat}: ${child.title}`),brainSync:'pending'});
        planner.reportId=fields.reportId;
        workflow.children=children.map(child=>child.id);workflow.meetingId=meetingId;workflow.phase='running';
        rootRequest.status='working';current.requests.unshift(...children);
      } else if (action === 'autoNeedsCeo') {
        workflow.phase='needs-ceo';workflow.error=(fields.reason??'COO action needs attention').slice(0,240);
        rootRequest.status='needs-ceo';
      } else if (action === 'autoReviewerReserve') {
        if (!['running','reviewing'].includes(workflow.phase) || workflow.reviewer) throw Error('CTO reviewer already reserved');
        const role = resolveCompanyRole(current.company.roleAssignments,'marks-cto',now);
        for (const childId of workflow.children) {
          const child = current.requests.find(row=>row.id===childId);
          if (!child?.seat) throw Error('The implementer is not assigned');
          assertCompanySeparation(current.company.roleAssignments,child.seat,now,child.separationException);
        }
        workflow.reviewer={role,ownerId:randomUUID(),runId:null,workerId:null,conversationId:null};
      } else if (action === 'autoReviewerBind') {
        const reviewer=workflow.reviewer;
        if (!reviewer || reviewer.runId || reviewer.workerId || !fields.runId || !fields.workerId ||
            reviewer.role!==resolveCompanyRole(current.company.roleAssignments,'marks-cto',now))
          throw Error('CTO reviewer identity changed');
        for (const childId of workflow.children) {
          const child=current.requests.find(row=>row.id===childId);
          if (!child?.seat) throw Error('The implementer is not assigned');
          assertCompanySeparation(current.company.roleAssignments,child.seat,now,child.separationException);
        }
        reviewer.runId=fields.runId;reviewer.workerId=fields.workerId;
      } else if (action === 'autoReviewerConversation') {
        const reviewer=workflow.reviewer;
        if (!reviewer?.runId || !reviewer.workerId || !fields.conversationId ||
            reviewer.role!==resolveCompanyRole(current.company.roleAssignments,'marks-cto',now) ||
            reviewer.conversationId && reviewer.conversationId!==fields.conversationId)
          throw Error('CTO reviewer identity changed');
        reviewer.conversationId=fields.conversationId;
      } else if (action === 'autoHandoffReserve' || action === 'autoHandoffSent' || action === 'autoReview') {
        if (!planner?.runId||!planner.workerId||!planner.conversationId||!fields.childId||
            !workflow.children.includes(fields.childId)||!['running','reviewing'].includes(workflow.phase)) throw Error('Invalid COO handoff');
        const child=current.requests.find(row=>row.id===fields.childId&&row.parentId===rootRequest.id);
        if (!child?.execution || child.status!=='review'||child.execution.phase!=='reported') throw Error('Verified worker report required');
        const handoff=workflow.handoffs.find(row=>row.childId===fields.childId);
        const reviewer=workflow.reviewer;
        if (!reviewer?.runId || !reviewer.workerId || !reviewer.conversationId ||
          reviewer.role!==resolveCompanyRole(current.company.roleAssignments,'marks-cto',now))
          throw Error('CTO reviewer is not verified');
        assertCompanySeparation(current.company.roleAssignments,child.seat!,now,child.separationException);
        if (action==='autoHandoffReserve') {
          if (handoff) throw Error('Report was already submitted to CTO');
          workflow.handoffs.push({childId:fields.childId,queuedId:null,state:'reserved',reviewReceiptId:null});
        } else if (action==='autoHandoffSent') {
          if (!handoff||handoff.state!=='reserved'||!fields.queuedId) throw Error('Report submission not reserved');
          handoff.queuedId=fields.queuedId;handoff.state='sent';workflow.phase='reviewing';
        } else {
          if (!handoff||handoff.state!=='sent'||!fields.receiptId||
              workflow.handoffs.some(row=>row.reviewReceiptId===fields.receiptId)) throw Error('CTO review receipt already used');
          handoff.reviewReceiptId=fields.receiptId;handoff.state='approved';
          // Existing report confirmation remains a completion receipt, with independent CTO evidence.
          child.cooConfirmation={actor:'marks-coo',at:now,reportId:child.execution.reportId!,workerId:child.execution.workerId!,evidence:`cto:${reviewer.role}:${fields.receiptId}`};
          child.status='done';child.updatedAt=now;
          child.history.push({at:now,actor:reviewer.role,note:`CTO reviewed broker report ${fields.receiptId}`,from:'review',to:'done'});
        }
      } else if (action === 'autoFinish') {
        if (workflow.children.length!==2 || workflow.handoffs.filter(row=>row.state==='approved').length!==2 ||
            workflow.children.some(id=>!current.requests.some(row=>row.id===id&&row.status==='done'))) throw Error('COO reviews pending');
        for (const childId of workflow.children) {
          const child=current.requests.find(row=>row.id===childId)!;
          assertCompanySeparation(current.company.roleAssignments,child.seat!,now,child.separationException);
        }
        workflow.phase='done';rootRequest.status='done';
      }
      rootRequest.updatedAt=now;
      rootRequest.history.push({at:now,actor:'marks-coo',note:action.slice(0,100)});
      current.activities.unshift({id:randomUUID(),at:now,actor:'marks-coo',kind:'request',requestId:rootRequest.id,message:action});
      await save(current, assertAuthorized);return current;
    }
    if (action === 'delegationGrant' || action === 'delegationRevoke') {
      if (current.demo) throw new Error('Delegation is unavailable for synthetic company data');
      const previousDelegate = current.delegation.delegate;
      const previousScope = current.delegation.scopes[0] ?? null;
      const previousTitle = current.delegation.chiefTitle;
      const previousBinding = current.delegation.binding;
      if (action === 'delegationGrant') {
        const fields = payload as { delegate?: string; chiefTitle?: string; binding?: CompanySnapshot['delegation']['binding']; scope?: string } | undefined;
        if (current.delegation.mode === 'delegated') throw new Error('Delegation already enabled');
        const delegate = fields?.delegate ?? 'marks-coo';
        const seat = current.company.seats.includes(delegate as `marks${number}`);
        if (!seat && delegate !== 'marks-coo') throw new Error('Selected chief not eligible');
        if (seat && (!fields?.binding || !fields.binding.conversationId || fields.binding.seat !== delegate ||
          fields.binding.expiresAt <= now || fields.binding.verifiedAt > now ||
          !current.requests.some(row => row.id === fields.binding!.ownerId && row.seat === delegate &&
            row.status === 'working' && row.execution?.phase === 'running' &&
            row.execution?.mode === 'live' && row.execution.phase === 'running' &&
            row.status === 'working' && row.execution.ownerId === fields.binding!.ownerId &&
            row.execution.runId === fields.binding!.runId && row.execution.workerId === fields.binding!.workerId &&
            row.execution.conversationId === fields.binding!.conversationId &&
            `${row.seat}:${row.id}` === fields.binding!.label)))
          throw new Error('Chief worker binding cannot be verified');
        if (seat && fields?.scope !== 'internal-triage') throw new Error('Worker delegation only supports internal triage');
        if (!seat && fields?.scope && fields.scope !== 'ticket-review') throw new Error('Unsupported chief role scope');
        const chiefTitle = seat ? fields?.chiefTitle : 'operations';
        if (!chiefTitle || !['operations','director','manager','coordinator'].includes(chiefTitle)) throw new Error('Invalid chief title');
        current.delegation = { mode: 'delegated', delegate: delegate as CompanySnapshot['delegation']['delegate'],
          chiefTitle: chiefTitle as CompanySnapshot['delegation']['chiefTitle'], binding: seat ? fields!.binding! : null,
          scopes: [seat ? 'internal-triage' : 'ticket-review'], epoch: current.delegation.epoch + 1, grantedAt: now, revokedAt: null };
      } else {
        if (current.delegation.mode !== 'delegated') throw new Error('Delegation is not active');
        current.delegation = { mode: 'manual', delegate: null, chiefTitle: null, binding: null, scopes: [],
          epoch: current.delegation.epoch + 1, grantedAt: null, revokedAt: now };
      }
      current.delegationAudit.unshift({ id: randomUUID(), at: now, epoch: current.delegation.epoch,
        action: action === 'delegationGrant' ? 'grant' : 'revoke', actor: 'ceo', delegate: action === 'delegationGrant' ? current.delegation.delegate : previousDelegate,
        scope: action === 'delegationGrant' ? current.delegation.scopes[0]! : previousScope,
        chiefTitle: action === 'delegationGrant' ? current.delegation.chiefTitle : previousTitle,
        binding: (() => { const b=action === 'delegationGrant' ? current.delegation.binding : previousBinding;
          return b ? {ownerId:b.ownerId,runId:b.runId,workerId:b.workerId} : null; })(),
        requestId: null, reason: 'explicit-ceo' });
    } else if (action === 'delegationDeny') {
      const fields = payload as { id: string; reason: 'revoked' | 'invalid-identity' | 'policy-mismatch' | 'expired' | 'stale-session' };
      // Only callable by trusted main code; never an IPC action.
      current.delegationAudit.unshift({ id: randomUUID(), at: now, epoch: current.delegation.epoch,
        action: 'decision-denied', actor: 'system', delegate: current.delegation.delegate,
        scope: current.delegation.scopes[0] ?? null, requestId: fields.id, reason: fields.reason });
    } else if (action === 'delegationTriage') {
      const fields = payload as { id: string; seat: string; epoch: number; ownerId: string; runId: string; workerId: string; receiptId: string; receiptTime: number };
      const authority = current.delegation;
      if (authority.mode !== 'delegated' || authority.epoch !== fields.epoch || !authority.scopes.includes('internal-triage') ||
          !authority.binding || authority.delegate !== authority.binding.seat ||
          authority.binding.ownerId !== fields.ownerId || authority.binding.runId !== fields.runId ||
          authority.binding.workerId !== fields.workerId || authority.binding.expiresAt <= now ||
          fields.receiptTime < (authority.grantedAt ?? Number.MAX_SAFE_INTEGER) || fields.receiptTime > now)
        throw new Error('Delegation expired, revoked or wrong session');
      const chiefRequest = current.requests.find(row => row.id === authority.binding!.ownerId);
      if (!chiefRequest || chiefRequest.seat !== authority.binding.seat ||
          `${chiefRequest.seat}:${chiefRequest.id}` !== authority.binding.label ||
          chiefRequest.execution?.mode !== 'live' || chiefRequest.execution?.phase !== 'running' ||
          chiefRequest.execution.runId !== fields.runId || chiefRequest.execution.workerId !== fields.workerId)
        throw new Error('Selected chief session no longer matches the active broker ticket');
      const request = current.requests.find(row => row.id === fields.id);
      if (!request || request.status !== 'inbox' || request.execution || request.seat) throw new Error('Ticket is not in the triage inbox');
      if (!current.company.seats.includes(fields.seat as `marks${number}`) ||
          current.requests.some(row => row.id !== request.id && row.seat === fields.seat &&
            row.execution && ['admitted','running','awaiting-authorization'].includes(row.execution.phase)))
        throw new Error('Invalid or occupied assignment seat');
      if (current.delegationAudit.some(row => row.action === 'decision-approved' && row.requestId === fields.id))
        throw new Error('Delegated triage already recorded');
      request.seat = fields.seat as `marks${number}`;
      request.status = 'assigned'; request.updatedAt = now;
      request.history.push({ at: now, actor: authority.delegate, note: `Internal triage broker receipt ${fields.receiptId}`, from:'inbox', to:'assigned' });
      current.activities.unshift({ id: randomUUID(), at: now, actor: authority.delegate, kind: 'move', requestId: request.id, message: `Internal triage assigned to ${fields.seat}` });
      current.delegationAudit.unshift({ id: randomUUID(), at: now, epoch: authority.epoch,
        action: 'decision-approved', actor: authority.delegate, delegate: authority.delegate, scope: 'internal-triage',
        chiefTitle: authority.chiefTitle, binding: {ownerId:fields.ownerId,runId:fields.runId,workerId:fields.workerId},
        receiptId: fields.receiptId, requestId: fields.id, reason: 'authenticated-coo' });
    } else if (action === 'configure') {
      const { name, seatCount, expectedName, expectedSeatCount } = payload as { name: string; seatCount: number; expectedName?:string; expectedSeatCount?:number };
      if ((expectedName !== undefined && current.company.name !== expectedName) ||
          (expectedSeatCount !== undefined && current.company.seatCount !== expectedSeatCount))
        throw new Error('Company configuration changed during CEO confirmation');
      if (seatCount > 10 && current.company.seatCount <= 10) throw new Error('New configurations support at most ten seats');
      if (seatCount < current.company.seatCount && current.requests.some(r => r.seat && Number(r.seat.slice(5)) > seatCount))
        throw new Error('Reassign occupied seats before reducing capacity');
      current.company.name = name; current.company.seatCount = seatCount; current.company.seats = companySeats(seatCount);
      for(const seat of Object.keys(current.company.seatAliases))if(!current.company.seats.includes(seat))delete current.company.seatAliases[seat];
      for(const seat of Object.keys(current.confirmedChatBindings))if(!current.company.seats.includes(seat))delete current.confirmedChatBindings[seat];
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'ceo', kind: 'company', message: 'Company settings updated.' });
    } else if (action === 'create') {
      const fields = payload as Pick<CompanyRequest, 'title'|'project'|'owner'|'origin'|'acceptance'|'engine'|'model'|'tokenBudget'|'timeBudgetMinutes'|'dueAt'> & { autoRun?: boolean };
      const request: CompanyRequest = {
        ...fields, id: randomUUID(), seat: null, tokensUsed: 0, minutesUsed: 0, status: 'inbox',
        raci: { responsible: fields.owner, accountable: 'ceo', consulted: [], informed: ['marks-coo'] },
        history: [{ at: now, actor: fields.origin, note: 'Request created.' }], createdAt: now, updatedAt: now
      };
      delete (request as CompanyRequest & {autoRun?: boolean}).autoRun;
      if (fields.autoRun) {
        if (current.demo || fields.engine!=='chatgpt' || current.company.seatCount<2 || !fields.tokenBudget || !fields.timeBudgetMinutes)
          throw new Error('Automatic COO work requires real ChatGPT and two seats with positive budgets');
        request.workflow={phase:'planning',planner:null,children:[],meetingId:null,handoffs:[],error:null};
        request.status='working';
      }
      current.requests.unshift(request);
      current.activities.unshift({ id: randomUUID(), at: now, actor: fields.origin, kind: 'request', requestId: request.id, message: `Created ${request.title}` });
    } else if (action === 'meeting') {
      const fields = payload as { title: string; agenda: string; durationMinutes: number; kind?: 'ad-hoc'|'emergency'|'daily'|'weekly' };
      const invites = current.company.seats.map(seat => ({ seat, state: 'invited' as const, contribution: '', confirmedAt: null, evidence: null }));
      current.meetings.unshift({ id: randomUUID(), title: fields.title, kind: fields.kind ?? 'ad-hoc', agenda: fields.agenda, participants: ['ceo','marks-coo', ...current.company.seats], invitations: invites, at: now, durationMinutes: fields.durationMinutes, minutes: '', decisions: [], brainSync: 'pending' });
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'marks-coo', kind: 'meeting', message: `Invited ${invites.length} seats to ${fields.title}; awaiting confirmation.` });
    } else if (action === 'inviteReserve' || action === 'inviteDelivered') {
      const fields = payload as { id: string; seat: string; ownerId: string; runId: string; workerId: string; queuedId?: string };
      const meeting = current.meetings.find(m => m.id === fields.id);
      const invite = meeting?.invitations?.find(row => row.seat === fields.seat);
      if (!meeting || !invite) throw new Error('Meeting invitation not found');
      if (action === 'inviteReserve') {
        if (invite.delivery) throw new Error('Meeting invitation already submitted or pending');
        invite.delivery = { ownerId: fields.ownerId, runId: fields.runId, workerId: fields.workerId, at: now, queuedId: null };
      } else {
        if (!invite.delivery || invite.delivery.queuedId || invite.delivery.ownerId !== fields.ownerId ||
            invite.delivery.runId !== fields.runId || invite.delivery.workerId !== fields.workerId)
          throw new Error('Meeting invitation identity changed');
        invite.delivery.queuedId = fields.queuedId!;
      }
    } else if (action === 'attendance' || action === 'minutes') {
      const fields = payload as { id: string; seat?: string; state?: 'invited'|'accepted'|'declined'|'present'; contribution?: string; evidence?: string; minutes?: string; decisions?: string[] };
      const meeting = current.meetings.find(row => row.id === fields.id);
      if (!meeting) throw new Error('Meeting not found');
      if (action === 'minutes') { meeting.minutes = fields.minutes!; meeting.decisions = fields.decisions!; }
      else {
        const invite = meeting.invitations?.find(row => row.seat === fields.seat);
        if (!invite) throw new Error('Seat not invited');
        if (fields.state === 'present' && invite.state !== 'accepted' && invite.state !== 'present') throw new Error('Presence requires acceptance');
        invite.state = fields.state!; invite.contribution = fields.contribution!; invite.evidence = fields.evidence!;
        invite.confirmedAt = fields.state === 'invited' ? null : now;
      }
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'marks-coo', kind: 'meeting', message: action === 'minutes' ? `Minutes recorded: ${meeting.title}` : `${fields.seat}: ${fields.state} (${meeting.title})` });
    } else if (action === 'reserve' || action === 'bind' || action === 'progress') {
      const fields = payload as { id: string; ownerId?: string; workerId?: string; runId?: string; state?: string; conversationId?: string };
      const request = current.requests.find(r => r.id === fields.id);
      if (!request || !request.seat || !current.company.seats.slice(0, 10).includes(request.seat)) throw new Error('Explicit configured seat required');
      if (action === 'reserve') {
        if (request.status !== 'assigned' || request.execution || current.requests.some(r => r.id !== request.id && r.seat === request.seat &&
            (r.status === 'working' || r.execution && ['admitted','running','awaiting-authorization'].includes(r.execution.phase))))
          throw new Error('Seat occupied or execution already submitted');
        if (request.engine !== 'chatgpt' || !request.tokenBudget || !request.timeBudgetMinutes)
          throw new Error('Real broker requires ChatGPT with positive token and time budgets');
        request.execution = { mode: 'live', phase: 'awaiting-authorization', ownerId: request.id, workerId: null, runId: null,
          reportId: null, result: null, evidence: null, authorizedAt: now };
      } else {
        const execution = request.execution;
        if (!execution || execution.mode !== 'live' || execution.ownerId !== request.id) throw new Error('Execution not reserved');
        if (action === 'bind') {
          if (execution.phase !== 'awaiting-authorization' || execution.workerId || execution.runId) throw new Error('Worker already bound');
          execution.workerId = fields.workerId!; execution.runId = fields.runId!; execution.phase = 'admitted';
        } else {
          if (execution.workerId !== fields.workerId || execution.runId !== fields.runId) throw new Error('Worker identity mismatch');
          if (fields.conversationId !== undefined) {
            if (!fields.conversationId.trim() || fields.conversationId.length > 160 ||
              (execution.conversationId && execution.conversationId !== fields.conversationId))
              throw new Error('Broker worker conversation identity changed');
            execution.conversationId = fields.conversationId;
          }
          if (execution.phase === 'admitted' && fields.state === 'active') { execution.phase = 'running'; request.status = 'working'; }
        }
      }
      request.updatedAt = now;
      request.history.push({ at: now, actor: 'marks-coo', note: action === 'reserve' ? `Reserved ${request.seat} for authorized broker submission` :
        action === 'bind' ? `Broker bound ${fields.workerId} to ${request.seat}` : `Broker state ${fields.state}` });
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'marks-coo', kind: 'request', requestId: request.id, message: request.history.at(-1)!.note });
    } else if (action === 'authorize' || action === 'report' || action === 'confirm' || action === 'confirmDelegated') {
      const fields = payload as { id: string; ownerId?: string; workerId: string; runId: string; conversationId?: string; reportId?: string; result?: string; evidence?: string; outcome?: 'completed'|'failed'; epoch?: number };
      const request = current.requests.find(row => row.id === fields.id);
      if (!request || !request.seat) throw new Error('Ticket has no assigned seat');
      if (action === 'confirmDelegated' && (current.delegation.mode !== 'delegated' ||
        current.delegation.delegate !== 'marks-coo' || !current.delegation.scopes.includes('ticket-review') ||
        current.delegation.epoch !== fields.epoch)) throw new Error('Delegation revoked or changed; decision refused');
      if (action === 'authorize') {
        if (request.execution) throw new Error('Execution already admitted');
        if (request.status !== 'assigned') throw new Error('Ticket must be assigned before authorization');
        if (current.requests.some(row => row.id !== request.id && row.seat === request.seat && row.execution?.phase === 'running')) throw new Error('Seat already running a ticket');
        request.execution = { mode: 'live', phase: 'admitted', ownerId: fields.ownerId!, workerId: fields.workerId, runId: fields.runId, reportId: null, result: null, evidence: null, authorizedAt: now };
        request.status = 'working';
      } else if (action === 'report') {
        const exec = request.execution;
        if (!exec || exec.workerId !== fields.workerId || exec.runId !== fields.runId || exec.mode !== 'live' || !['running','admitted'].includes(exec.phase)) throw new Error('Worker identity mismatch');
        if (fields.conversationId !== undefined) {
          if (!fields.conversationId.trim() || fields.conversationId.length > 160 ||
            (exec.conversationId && exec.conversationId !== fields.conversationId))
            throw new Error('Broker worker conversation identity changed');
          exec.conversationId = fields.conversationId;
        }
        if (exec.reportId) throw new Error('Ticket already reported');
        if (request.tokenBudget > 0 && request.tokensUsed > request.tokenBudget) throw new Error('Token budget exceeded');
        exec.phase = fields.outcome === 'completed' ? 'reported' : 'failed'; exec.reportId = fields.reportId!; exec.result = fields.result!; exec.evidence = fields.evidence!;
        request.status = fields.outcome === 'completed' ? 'review' : 'needs-ceo';
      } else {
        const exec = request.execution;
        if (!exec || exec.mode !== 'live' || exec.phase !== 'reported' || request.status !== 'review' ||
            !exec.ownerId || !exec.runId || !exec.workerId || !exec.reportId || !exec.result?.trim() || !exec.evidence?.trim() ||
            exec.reportId !== fields.reportId || exec.workerId !== fields.workerId || exec.runId !== fields.runId ||
            request.cooConfirmation) throw new Error('COO confirmation requires a matching verified worker report');
        if (!fields.evidence?.trim()) throw new Error('COO review evidence required');
        request.cooConfirmation = { actor: action === 'confirmDelegated' ? 'marks-coo' : 'ceo', at: now, reportId: exec.reportId, workerId: exec.workerId, evidence: fields.evidence };
        request.status = 'done';
        if (action === 'confirm') current.delegationAudit.unshift({ id: randomUUID(), at: now,
          epoch: current.delegation.epoch, action: 'decision-approved', actor: 'ceo', delegate: null,
          scope: 'ticket-review', requestId: request.id, reason: 'explicit-ceo' });
        if (action === 'confirmDelegated') current.delegationAudit.unshift({ id: randomUUID(), at: now,
          epoch: current.delegation.epoch, action: 'decision-approved', actor: 'marks-coo', delegate: 'marks-coo',
          scope: 'ticket-review', requestId: request.id, reason: 'authenticated-coo' });
      }
      request.updatedAt = now;
      const confirmation = action === 'confirm' || action === 'confirmDelegated';
      const decisionActor = action === 'confirm' ? 'ceo' : 'marks-coo';
      request.history.push({ at: now, actor: decisionActor, note: action === 'authorize' ? `Authorized ${request.seat} as ${fields.workerId}` : action === 'report' ? `Worker ${fields.workerId} reported ${fields.outcome}` : `${decisionActor} confirmed report ${fields.reportId} for ${request.seat}`, ...(confirmation ? { from: 'review' as const, to: 'done' as const } : {}) });
      current.activities.unshift({ id: randomUUID(), at: now, actor: decisionActor, kind: 'request', requestId: request.id, message: request.history.at(-1)!.note });
    } else {
      const { id, status, seat } = payload as { id: string; status?: CompanyRequest['status']; seat?: string | null };
      const request = current.requests.find(r => r.id === id);
      if (!request) throw new Error('Request not found');
      if (request.workflow || request.parentId) throw Error('Automated tickets can only be changed by their broker workflow');
      const before = request.status;
      if (action === 'move') {
        if (status === 'working') throw new Error('Working requires verified broker admission');
        if (status === 'done') throw new Error('Only a verified COO confirmation can complete a ticket');
        request.status = status!;
        if (request.status === 'assigned' || request.status === 'review') {
          if (!request.seat) throw new Error('COO must choose the exact seat first');
          if (!request.seat) throw new Error('No free seat; request remains queued');
        }
      } else { if (request.execution) throw new Error('Cannot silently replace an executing worker'); request.seat = seat!; }
      if ((request.status === 'assigned' || request.status === 'review') && !request.seat) throw new Error('Active work needs a seat');
      request.updatedAt = now;
      const note = action === 'move' ? `Moved to ${request.status}` : `Assigned to ${request.seat ?? 'queue'}`;
      request.history.push({ at: now, actor: 'ceo', note, ...(action === 'move' ? { from: before, to: request.status } : {}) });
      current.activities.unshift({ id: randomUUID(), at: now, actor: 'ceo', kind: action as 'move' | 'seat', requestId: id, message: `${request.title}: ${note}` });
    }
    current.activities = current.activities.slice(0, 1000);
    current.delegationAudit = current.delegationAudit.slice(0, 300);
    await save(current, assertAuthorized);
    return current;
  });
}
