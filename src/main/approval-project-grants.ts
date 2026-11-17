/** CEO-authored, durable consent for one project / agent / connector / tool / action. */
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readDurable, writeDurableNow, writeDurableNowIf } from './durable.js';
import { suspiciousApprovalCardReasons, type SuspiciousApprovalReason } from './approval-suspicious.js';
import { cardApprovalKind } from './approval-grant-identity.js';
export { cardApprovalKind } from './approval-grant-identity.js';
import type { ApprovalCardFacts } from './approval-wait.js';
import { withdrawGlobalApprovalGrantAnswers, withdrawProjectApprovalGrantAnswers } from './approval-wait.js';

const KEY = 'approval-project-grants';
// Independent write-ahead deny ledger. A revocation is durable here BEFORE the
// mutable grants ledger is rewritten, so its old snapshot cannot revive a grant.
const REVOCATIONS_KEY = 'approval-project-revocations';
const uuid = z.string().uuid();
const name = z.string().regex(/^[a-z][a-z0-9_.-]{0,79}$/);
const category = z.enum(['destructive', 'remote_execution', 'external_host', 'secrets',
  'permissions', 'publication', 'outside_workspace', 'ceo_term']);
// Old grants remain readable and visible for revocation, but lack of slot/profile
// identity means `same()` can never use them for authorization after this upgrade.
const storedScopeSchema = z.object({ projectId: uuid, agent: name, connector: name, tool: name, action: name,
  slot: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  setupProfileId: z.string().min(1).max(64).optional() }).strict();
const scopeSchema = storedScopeSchema.extend({
  slot: z.union([z.literal(1), z.literal(2), z.literal(3)]), setupProfileId: z.string().min(1).max(64)
}).strict();
export type ProjectApprovalScope = z.infer<typeof storedScopeSchema>;
const grantSchema = storedScopeSchema.extend({
  id: uuid, createdAt: z.number().int().nonnegative(), lastUsedAt: z.number().int().nonnegative().nullable(),
  uses: z.number().int().nonnegative(), revokedAt: z.number().int().nonnegative().nullable(),
  suspiciousCategories: z.array(category).max(8),
  /** Hashed native provider requests, never card text or raw request IDs. */
  // Refuse new claims at the explicit storage budget; NEVER evict a consumed ID.
  usedRequests: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(20_000)
}).strict();
export type ProjectApprovalGrant = z.infer<typeof grantSchema>;
export type ProjectApprovalView = Omit<ProjectApprovalGrant, 'usedRequests'> & { scopeType?: 'project' | 'until-restart' };

const MAX = 200;
let queue: Promise<unknown> = Promise.resolve();
let cache: ProjectApprovalGrant[] | null = null;
let durableRevocations: Set<string> | null = null;
const revoked = new Set<string>();
// Includes revocations whose tombstone OR primary ledger write has not been
// acknowledged. Never discard an earlier failed A when a later B is requested.
const pendingRevocations = new Set<string>();
interface UntilRestartGrant extends ProjectApprovalGrant { scopeType: 'until-restart' }
const untilRestartGrants = new Map<string, UntilRestartGrant>();
/** A CEO's explicit app-wide approval. This authority is deliberately memory-only. */
export interface GlobalUntilRestartApproval {
  id: string;
  createdAt: number;
  uses: number;
  lastUsedAt: number | null;
  scopeType: 'global-until-restart';
}
interface GlobalUntilRestartApprovalState extends GlobalUntilRestartApproval {
  conversationId: string;
  cardId: string;
}
let globalUntilRestartApprovalState: GlobalUntilRestartApprovalState | null = null;
let broken = false;
function serial<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work);
  queue = result.catch(() => undefined);
  return result;
}
function validate(rows: unknown): ProjectApprovalGrant[] {
  const parsed = z.array(grantSchema).max(MAX).safeParse(rows);
  if (!parsed.success) throw new Error('Project approval ledger invalid');
  return parsed.data;
}
async function load(allowRevocationRetry = false): Promise<ProjectApprovalGrant[]> {
  if ((broken || pendingRevocations.size > 0) && !allowRevocationRetry)
    throw new Error('Project approval ledger unavailable');
  // A failed write has an uncertain on-disk outcome: reconcile from strict
  // storage on retry, not from the last optimistic in-memory projection.
  if (cache && durableRevocations && !broken) return cache;
  try {
    const rows = validate(await readDurable<unknown>(KEY, { strict: true }) ?? []);
    const storedRevocations = await readDurable<unknown>(REVOCATIONS_KEY, { strict: true });
    let denied: string[];
    if (storedRevocations === null) {
      // One-way migration: pre-guard grants are not grandfathered into an
      // authority ledger they never used. Mark them denied before allowing any
      // new grant. Also initialize the guard on a fresh installation before
      // its first grant can be written to the primary ledger.
      denied = rows.map(row => row.id);
      await writeDurableNow(REVOCATIONS_KEY, denied);
    } else {
      denied = z.array(uuid).parse(storedRevocations);
    }
    if (new Set(denied).size !== denied.length) throw new Error('Project revocation ledger invalid');
    durableRevocations = new Set(denied);
    cache = rows;
    return rows;
  } catch (error) {
    broken = true;
    throw error;
  }
}
async function persist(rows: ProjectApprovalGrant[], beforeCommit?: () => boolean): Promise<boolean> {
  try {
    // The authority check and rename must run in the same main-thread turn.
    // A cancelled write is NOT a disk error and must never enter the cache.
    if (beforeCommit) {
      // Never let a throwing authorization callback become a retryable write.
      const safeCommit = (): boolean => {
        try { return !broken && pendingRevocations.size === 0 && beforeCommit(); }
        catch { return false; }
      };
      if (!await writeDurableNowIf(KEY, rows, safeCommit, true)) return false;
    } else await writeDurableNow(KEY, rows);
    cache = rows;
    return true;
  }
  catch (error) { broken = true; throw error; }
}
function same(a: ProjectApprovalScope, b: z.infer<typeof storedScopeSchema>): boolean {
  return a.projectId === b.projectId && a.agent === b.agent && a.connector === b.connector &&
    a.tool === b.tool && a.action === b.action && a.slot === b.slot && a.setupProfileId === b.setupProfileId;
}
function publicView(row: ProjectApprovalGrant, scopeType: 'project' | 'until-restart' = 'project'): ProjectApprovalView {
  const { usedRequests: _private, ...view } = row;
  return { ...view, scopeType, suspiciousCategories: [...view.suspiciousCategories] };
}

function sameRuntimeAction(a: ProjectApprovalScope, b: ProjectApprovalScope): boolean {
  return a.connector === b.connector && a.tool === b.tool && a.action === b.action &&
    a.slot === b.slot && a.setupProfileId === b.setupProfileId;
}

export function approvalGrantScope(projectId: string, agent: string, card: ApprovalCardFacts,
  owner: { slot: 1 | 2 | 3; setupProfileId: string } = { slot: 1, setupProfileId: 'default' }): ProjectApprovalScope | null {
  const kind = cardApprovalKind(card);
  const parsed = scopeSchema.safeParse({projectId,agent,...kind,...owner});
  return kind && parsed.success ? parsed.data : null;
}
export async function projectApprovalGrants(): Promise<ProjectApprovalView[]> {
  return serial(async () => [
    ...(await load()).filter(row => row.revokedAt === null && !revoked.has(row.id) && !durableRevocations?.has(row.id))
      .map(row => publicView(row,'project')),
    ...[...untilRestartGrants.values()].map(row => publicView(row,'until-restart'))
  ].sort((a, b) => b.createdAt - a.createdAt));
}
/** Called only AFTER a trusted CEO gesture, native dialog and live main-process scope proof. */
export async function rememberProjectApproval(scope: ProjectApprovalScope,
  suspicious: readonly SuspiciousApprovalReason[], includeSuspicious: boolean,
  stillCurrent: () => boolean): Promise<ProjectApprovalView> {
  const valid = scopeSchema.parse(scope);
  if (!stillCurrent()) throw new Error('Approval scope changed');
  return serial(async () => {
    const rows = await load();
    if (!stillCurrent()) throw new Error('Approval scope changed');
    const existing = rows.find(row => row.revokedAt === null && !revoked.has(row.id) &&
      !durableRevocations?.has(row.id) && same(row, valid));
    const allowed = includeSuspicious ? [...new Set(suspicious.map(reason => category.parse(reason)))] : [];
    if (existing) {
      const updated = grantSchema.parse({...existing,
        suspiciousCategories: [...new Set([...existing.suspiciousCategories, ...allowed])]});
      const next = rows.map(row => row.id === existing.id ? updated : row);
      if (!stillCurrent()) throw new Error('Approval scope changed');
      if (!await persist(next, stillCurrent)) throw new Error('Approval scope changed');
      return publicView(updated);
    }
    if (rows.length >= MAX) throw new Error('Too many saved approvals');
    const createdAt = Date.now();
    const grant = grantSchema.parse({...valid,id:randomUUID(),createdAt,lastUsedAt:null,uses:0,
      revokedAt:null,suspiciousCategories:allowed,usedRequests:[]});
    if (!stillCurrent()) throw new Error('Approval scope changed');
    if (!await persist([...rows,grant], stillCurrent)) throw new Error('Approval scope changed');
    return publicView(grant);
  });
}

/** Process-lifetime rule: exact structured action + slot/profile; never written to disk. */
export async function rememberUntilRestartApproval(scope: ProjectApprovalScope,
  suspicious: readonly SuspiciousApprovalReason[], includeSuspicious: boolean,
  stillCurrent: () => boolean): Promise<ProjectApprovalView> {
  const valid = scopeSchema.parse(scope);
  if (!stillCurrent()) throw new Error('Approval scope changed');
  return serial(async () => {
    if (!stillCurrent()) throw new Error('Approval scope changed');
    const allowed = includeSuspicious ? [...new Set(suspicious.map(reason => category.parse(reason)))] : [];
    for (const [id, row] of untilRestartGrants)
      if (sameRuntimeAction(row,valid)) untilRestartGrants.delete(id);
    const createdAt = Date.now();
    const grant = grantSchema.parse({...valid,id:randomUUID(),createdAt,lastUsedAt:null,uses:0,
      revokedAt:null,suspiciousCategories:allowed,usedRequests:[]});
    if (!stillCurrent()) throw new Error('Approval scope changed');
    const transient: UntilRestartGrant = {...grant,scopeType:'until-restart'};
    untilRestartGrants.set(grant.id,transient);
    return publicView(transient,'until-restart');
  });
}

/** Process-lifetime global consent. Caller must have recorded the native CEO consent first. */
export function rememberGlobalUntilRestartApproval(stillCurrent: () => boolean,
  conversationId: string, cardId: string): GlobalUntilRestartApproval {
  if (!stillCurrent()) throw new Error('Approval scope changed');
  const next: GlobalUntilRestartApproval = {
    id: randomUUID(), createdAt: Date.now(), uses: 0, lastUsedAt: null,
    scopeType: 'global-until-restart'
  };
  if (!stillCurrent()) throw new Error('Approval scope changed');
  if (globalUntilRestartApprovalState)
    withdrawGlobalApprovalGrantAnswers(globalUntilRestartApprovalState.id);
  globalUntilRestartApprovalState = { ...next, conversationId, cardId };
  return { ...next };
}

export function globalUntilRestartApproval(): GlobalUntilRestartApproval | null {
  const current=globalUntilRestartApprovalState;
  return current ? {id:current.id,createdAt:current.createdAt,uses:current.uses,
    lastUsedAt:current.lastUsedAt,scopeType:current.scopeType} : null;
}

export function globalUntilRestartApprovalStillActive(id: string): boolean {
  return globalUntilRestartApprovalState?.id === id;
}

/** Main-process-only source identity for auditing a native revocation. */
export function globalUntilRestartApprovalSource(id: string): {conversationId:string;cardId:string}|null {
  const current=globalUntilRestartApprovalState;
  return current?.id===id?{conversationId:current.conversationId,cardId:current.cardId}:null;
}

/** Count only when a freshly audited token is actually filed for a live card. */
export function noteGlobalUntilRestartApprovalUse(id: string, stillCurrent: () => boolean): boolean {
  const current = globalUntilRestartApprovalState;
  if (!current || current.id !== id || !stillCurrent()) return false;
  globalUntilRestartApprovalState = { ...current, uses: current.uses + 1, lastUsedAt: Date.now() };
  return true;
}

/** Revocation is synchronous so pending browser claims lose authority immediately. */
export function revokeGlobalUntilRestartApproval(id: string): boolean {
  if (!globalUntilRestartApprovalState || globalUntilRestartApprovalState.id !== id) return false;
  globalUntilRestartApprovalState = null;
  withdrawGlobalApprovalGrantAnswers(id);
  return true;
}

export function resetGlobalUntilRestartApprovalForTests():void {
  const current=globalUntilRestartApprovalState;
  if(current)revokeGlobalUntilRestartApproval(current.id);
}

export interface ProjectApprovalMatch { grantId: string; scope: ProjectApprovalScope; requestHash: string }
export type ProjectGrantMissReason = 'no-tool' | 'scope-mismatch' | 'suspicious-not-opted' |
  'already-used' | 'storage-unavailable' | 'inactive-grant' | 'request-unsafe' |
  'native-proof-missing' | 'native-tool-mismatch';
/** Observability only; NEVER use this explanation as authorization evidence. */
export async function projectGrantMissReason(scope: ProjectApprovalScope | null,
  card: ApprovalCardFacts): Promise<ProjectGrantMissReason> {
  if (!cardApprovalKind(card)) return 'no-tool';
  if (!scope) return 'scope-mismatch';
  if (card.raw && (card.raw.length > 16_000 || card.lines.join('\n').length > 16_000)) return 'request-unsafe';
  try {
    return await serial(async () => {
      const rows = await load();
      const scoped = rows.filter(row => same(row,scope));
      if (!scoped.length) return 'scope-mismatch';
      const hash = createHash('sha256').update(JSON.stringify([scope.projectId,scope.agent,
        scope.connector,scope.tool,scope.action,card.nativeRequestId])).digest('hex');
      if (scoped.some(row => row.usedRequests.includes(hash))) return 'already-used';
      const active = scoped.find(row => row.revokedAt === null && !revoked.has(row.id) &&
        !durableRevocations?.has(row.id));
      if (!active) return 'inactive-grant';
      if (suspiciousApprovalCardReasons(card).some(reason => !active.suspiciousCategories.includes(reason)))
        return 'suspicious-not-opted';
      return 'request-unsafe';
    });
  } catch { return 'storage-unavailable'; }
}
/** One durable claim for ONE new native request; no two chats share a token or request identity. */
export async function consumeProjectApproval(scope: ProjectApprovalScope, card: ApprovalCardFacts,
  stillCurrent: () => boolean, authenticatedRisks: readonly SuspiciousApprovalReason[] = []): Promise<ProjectApprovalMatch | null> {
  const valid = scopeSchema.safeParse(scope);
  const kind = cardApprovalKind(card);
  if (!valid.success || !card.allow || !kind || kind.connector !== scope.connector || kind.tool !== scope.tool ||
      kind.action !== scope.action || !stillCurrent()) return null;
  const reasons = [...new Set([...suspiciousApprovalCardReasons(card), ...authenticatedRisks])];
  // Oversized text cannot be classified completely and is never auto-approved.
  if ((card.raw?.length ?? 0) > 16_000 ||
      card.lines.join('\n').length > 16_000) return null;
  const hash = createHash('sha256').update(JSON.stringify([scope.projectId, scope.agent,
    scope.connector, scope.tool, scope.action, card.nativeRequestId])).digest('hex');
  return serial(async () => {
    const rows = await load();
    // A consumed request remains consumed across revocation/recreation of a grant.
    if (rows.some(row => same(row, valid.data) && row.usedRequests.includes(hash))) return null;
    const match = rows.find(row => row.revokedAt === null && !revoked.has(row.id) &&
      !durableRevocations?.has(row.id) &&
      same(row, valid.data) && reasons.every(reason => row.suspiciousCategories.includes(reason)) &&
      row.usedRequests.length < 20_000);
    if (match) {
      if (!stillCurrent()) return null;
      const next = grantSchema.parse({...match,uses:match.uses+1,lastUsedAt:Date.now(),
        usedRequests:[...match.usedRequests,hash]});
      if (!stillCurrent() || revoked.has(match.id)) return null;
      if (!await persist(rows.map(row => row.id === match.id ? next : row),
        () => stillCurrent() && !revoked.has(match.id) && !durableRevocations?.has(match.id))) return null;
      return {grantId:match.id,scope:valid.data,requestHash:hash};
    }
    const runtime = [...untilRestartGrants.values()].find(row => sameRuntimeAction(row,valid.data) &&
      reasons.every(reason => row.suspiciousCategories.includes(reason)));
    if (!runtime || runtime.usedRequests.includes(hash) || runtime.usedRequests.length >= 20_000 ||
        !stillCurrent() || !projectGrantStillActive(runtime.id,valid.data)) return null;
    const {scopeType: _scopeType, ...stored} = runtime;
    const updated = grantSchema.parse({...stored,uses:runtime.uses+1,lastUsedAt:Date.now(),
      usedRequests:[...runtime.usedRequests,hash]});
    untilRestartGrants.set(runtime.id,{...updated,scopeType:'until-restart'});
    return {grantId:runtime.id,scope:valid.data,requestHash:hash};
  });
}
export function projectGrantStillActive(id: string, scope: ProjectApprovalScope): boolean {
  const transient = untilRestartGrants.get(id);
  if (transient) return transient.revokedAt === null && sameRuntimeAction(transient,scope);
  return !broken && pendingRevocations.size === 0 && !revoked.has(id) && !!durableRevocations &&
    !durableRevocations.has(id) &&
    !!cache?.some(row => row.id === id && row.revokedAt === null && same(row, scope));
}
/** Synchronous revoke fence takes effect before the durable write. */
export async function revokeProjectApproval(id: string): Promise<boolean> {
  if (!uuid.safeParse(id).success) return false;
  if (untilRestartGrants.has(id)) {
    untilRestartGrants.delete(id);
    withdrawProjectApprovalGrantAnswers(id);
    return true;
  }
  revoked.add(id);
  pendingRevocations.add(id);
  return serial(async () => {
    // Revocation is the only operation allowed to repair a previously failed
    // grant write. All other grants/claims remain globally fail-closed.
    const rows = await load(true);
    const grant = rows.find(row => row.id === id && row.revokedAt === null);
    if (!grant) {
      // An earlier queued revocation may already have persisted this ID while
      // this request was waiting. Acknowledge only if BOTH durable projections
      // contain the revocation, never just because it disappeared from a view.
      const alreadyReconciled = rows.some(row => row.id === id && row.revokedAt !== null) &&
        durableRevocations?.has(id) === true;
      if (alreadyReconciled) {
        pendingRevocations.delete(id);
        if (pendingRevocations.size === 0) broken = false;
        return true;
      }
      pendingRevocations.delete(id);
      return false;
    }
    // Every successor snapshot contains ALL still-pending revocations,
    // including those from writes that failed before their atomic rename.
    const toReconcile = new Set(pendingRevocations);
    const allDenied = new Set([...(durableRevocations ?? []), ...toReconcile]);
    try {
      await writeDurableNow(REVOCATIONS_KEY, [...allDenied]);
      durableRevocations = allDenied;
    } catch (error) { broken = true; throw error; }
    // Repair all pending grants in the same durable primary snapshot. If this
    // second write fails, keep *all* pending IDs fenced for a later retry.
    const now = Date.now();
    const next = rows.map(row => toReconcile.has(row.id) && row.revokedAt === null
      ? {...row,revokedAt:now} : row);
    await persist(next);
    if ([...toReconcile].some(pendingId =>
      !durableRevocations?.has(pendingId) ||
      !next.some(row => row.id === pendingId && row.revokedAt !== null))) {
      broken = true;
      throw new Error('Project revocations not fully reconciled');
    }
    for (const pendingId of toReconcile) pendingRevocations.delete(pendingId);
    // A concurrent revocation can arrive while the two writes are awaited.
    // Its pending fence must remain until its own durable reconciliation.
    if (pendingRevocations.size === 0) broken = false;
    return true;
  });
}
export function resetProjectApprovalGrantsForTests(): void {
  cache = null; durableRevocations = null; queue = Promise.resolve();
  revoked.clear(); pendingRevocations.clear(); untilRestartGrants.clear(); globalUntilRestartApprovalState = null; broken = false;
}
