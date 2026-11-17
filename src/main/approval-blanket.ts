/** Main-process, local-only temporary consent for ChatGPT approval cards. */
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { classifyCooRisk } from './company-coo-risk.js';
import { practicalRisk } from './approval-practical-risk.js';
import { approvalIntent } from './approval-intent.js';
import { approvalCommandPrefix, literalApprovalCommand } from './approval-command-prefix.js';
import { approvalCardView, approvalWaitingChats, withdrawApprovalBlanketGrantAnswers } from './approval-wait.js';
import { cooReadFileOperand, cooReadPathVerified, sensitiveReadPath } from './company-coo-risk.js';
import { readCooCoreCommand } from './company-coo-broad.js';
import { cooApprovalRisk, cooWorkspaceRoot } from './company-coo-approval.js';
import { companyAuthoritySnapshot, getCompany } from './company-store.js';
import { companyChatSuggestions } from './company-live.js';
import { findSessionByConversation, indexedSessions, peekSessionApprovalIdentity, sessionIdentityRevision } from './session/store.js';
import { agentInfoForOwnedConversation, currentRunId, workerPrimeOwner } from './agents.js';
import { listProjects } from './projects.js';
import type { CompanySnapshot } from '../shared/company.js';

export type ApprovalBlanketScope = 'chat' | 'task' | 'four-hours' | 'seat' | 'project';
export interface ApprovalTaskIdentity { sessionId: string; conversationId: string; turnId: string; runId: string | null }
export interface ApprovalBlanketGrant {
  id: string; scope: ApprovalBlanketScope; sessionId: string; conversationId: string;
  turnId: string | null; runId: string | null; createdAt: number; expiresAt: number | null;
  createdAtMono: number; bootId: string; revokedAt: number | null;
  /** The confirmed Company seat owns this grant, not the chat's old provider identity. */
  seat?: string;
  /** Canonical local project UUID, independent of provider chats and Company seats. */
  projectId?: string;
  /** Explicit native confirmation permits the fixed 4h grant to survive a process restart. */
  persistent?: true;
}
interface Ledger { version: 1; grants: ApprovalBlanketGrant[] }
const FILE = 'approval-blanket.json';
const FOUR_HOURS = 4 * 60 * 60_000;
const MAX_GRANTS = 200;
const MAX_LEDGER_BYTES = 64_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GRANT_KEYS = ['bootId', 'conversationId', 'createdAt', 'createdAtMono', 'expiresAt', 'id', 'revokedAt', 'runId', 'scope', 'sessionId', 'turnId'];
const SEAT_KEYS = [...GRANT_KEYS, 'seat'].sort();
const PERSISTENT_KEYS = [...GRANT_KEYS, 'persistent'].sort();
const PERSISTENT_SEAT_KEYS = [...SEAT_KEYS, 'persistent'].sort();
const PROJECT_KEYS = [...GRANT_KEYS, 'persistent', 'projectId'].sort();
let root = '';
let bootId = randomUUID();
let ledger: Ledger | null = null;
let loading: Promise<void> | null = null;
let queue: Promise<void> = Promise.resolve();
let storageHealthy = true;
const fencedGrants = new Set<string>();

function serial<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work); queue = result.then(() => undefined, () => undefined); return result;
}
/** Titles are only suggestions; both the current catalog pair and the CEO's saved confirmation must agree. */
export function confirmedBlanketSeat(
  snapshot: CompanySnapshot, suggested: CompanySnapshot['suggestedChatBindings'],
  identity: Pick<ApprovalTaskIdentity, 'sessionId' | 'conversationId'>
): string | null {
  return confirmedBlanketSeatProof(snapshot, suggested, identity)?.seat ?? null;
}

interface WorkerSeatLineage { workerId: string; runId: string; primeConversationId: string }
export interface ConfirmedBlanketSeatProof {
  seat: string;
  sessionId: string;
  conversationId: string;
  /** Set only for a worker whose current broker lineage proves this exact confirmed prime. */
  worker?: WorkerSeatLineage;
}

function exactWorkerLineage(conversationId: string): WorkerSeatLineage | null {
  const lineage = workerPrimeOwner(conversationId);
  const agent = agentInfoForOwnedConversation(conversationId);
  if (!lineage.owned || !lineage.primeConversationId || !lineage.runId ||
      agent?.role !== 'worker' || agent.conversationId !== conversationId || !agent.id?.startsWith('worker-') ||
      agent.runId !== lineage.runId) return null;
  return { workerId: agent.id, runId: lineage.runId, primeConversationId: lineage.primeConversationId };
}

/** Exact CEO-confirmed chat ownership, optionally inherited through one current worker lineage. */
export function confirmedBlanketSeatProof(
  snapshot: CompanySnapshot, suggested: CompanySnapshot['suggestedChatBindings'],
  identity: Pick<ApprovalTaskIdentity, 'sessionId' | 'conversationId'>
): ConfirmedBlanketSeatProof | null {
  if (snapshot.demo) return null;
  const worker = exactWorkerLineage(identity.conversationId);
  const candidates = snapshot.company.seats.flatMap(seat => {
    const confirmed = snapshot.confirmedChatBindings[seat], current = suggested?.[seat];
    if (!confirmed || confirmed.confirmedBy !== 'ceo' || !current ||
        current.sessionId !== confirmed.sessionId || current.conversationId !== confirmed.conversationId) return [];
    if (confirmed.sessionId === identity.sessionId && confirmed.conversationId === identity.conversationId)
      return [{ seat, sessionId: confirmed.sessionId, conversationId: confirmed.conversationId }];
    if (worker && confirmed.conversationId === worker.primeConversationId)
      return [{ seat, sessionId: confirmed.sessionId, conversationId: confirmed.conversationId, worker }];
    return [];
  });
  return candidates.length === 1 ? candidates[0]! : null;
}

/** Synchronous final fence for the exact direct or worker seat identity captured before awaits. */
export function confirmedBlanketSeatProofCurrent(
  snapshot: { snapshot: CompanySnapshot; revision: number } | null,
  proof: ConfirmedBlanketSeatProof, identity: Pick<ApprovalTaskIdentity, 'sessionId' | 'conversationId'>,
  expectedRevision: number, expectedSessionRevision: number
): boolean {
  if (!snapshot || snapshot.revision !== expectedRevision || snapshot.snapshot.demo ||
      sessionIdentityRevision() !== expectedSessionRevision ||
      !snapshot.snapshot.company.seats.includes(proof.seat)) return false;
  const binding = snapshot.snapshot.confirmedChatBindings[proof.seat];
  if (!binding || binding.confirmedBy !== 'ceo' || binding.sessionId !== proof.sessionId ||
      binding.conversationId !== proof.conversationId) return false;
  if (!proof.worker) return proof.sessionId === identity.sessionId && proof.conversationId === identity.conversationId;
  const currentWorker = exactWorkerLineage(identity.conversationId);
  const liveWorker = peekSessionApprovalIdentity(identity.sessionId);
  return !!currentWorker && !!liveWorker && !liveWorker.ended && liveWorker.conversationId === identity.conversationId &&
    currentWorker.workerId === proof.worker.workerId && currentWorker.runId === proof.worker.runId &&
    currentWorker.primeConversationId === proof.worker.primeConversationId &&
    currentWorker.primeConversationId === proof.conversationId;
}

export interface CompanyBlanketTarget { seat: string; sessionId: string; conversationId: string }
/** Exact, currently confirmed roster. No named suggestion or future unconfirmed seat is authorized. */
export function confirmedCompanyBlanketTargets(snapshot: CompanySnapshot,
  suggested: CompanySnapshot['suggestedChatBindings']): CompanyBlanketTarget[] {
  if (snapshot.demo) return [];
  return snapshot.company.seats.flatMap(seat => {
    const confirmed = snapshot.confirmedChatBindings[seat];
    if (!confirmed || confirmedBlanketSeat(snapshot, suggested, confirmed) !== seat) return [];
    return [{ seat, sessionId: confirmed.sessionId, conversationId: confirmed.conversationId }];
  });
}

async function liveCompanyTargets(): Promise<{ targets: CompanyBlanketTarget[]; revision: number } | null> {
  await getCompany();
  const start = companyAuthoritySnapshot();
  if (!start) return null;
  const sessions = await indexedSessions();
  const current = companyAuthoritySnapshot();
  if (!current || current.revision !== start.revision) return null;
  return { targets: confirmedCompanyBlanketTargets(current.snapshot,
    companyChatSuggestions(current.snapshot, sessions, true)), revision: current.revision };
}

/** One durable batch after a single visible CEO confirmation, tied to the currently confirmed roster. */
export async function grantCompanyApprovalBlankets(expected: readonly CompanyBlanketTarget[]): Promise<ApprovalBlanketGrant[]> {
  return serial(async () => {
    await ensureLoaded();
    const checked = await liveCompanyTargets();
    if (!checked || !checked.targets.length || JSON.stringify(checked.targets) !== JSON.stringify(expected))
      throw new Error('Company seat confirmations changed');
    const now = Date.now(), mono = performance.now();
    const grants = ledger!.grants.filter(row => live(row, now, mono));
    if (grants.length + expected.length > MAX_GRANTS) throw new Error('Too many active temporary approvals');
    const batch: ApprovalBlanketGrant[] = expected.map(row => ({
      id: randomUUID(), scope: 'seat', sessionId: row.sessionId, conversationId: row.conversationId,
      turnId: null, runId: null, createdAt: now, expiresAt: now + FOUR_HOURS,
      createdAtMono: mono, bootId, revokedAt: null, seat: row.seat, persistent: true
    }));
    if (companyAuthoritySnapshot()?.revision !== checked.revision) throw new Error('Company authority changed');
    const next = { version: 1 as const, grants: [...grants, ...batch] };
    await persist(next); ledger = next;
    return batch;
  });
}

/** A single visibly confirmed project grant covers future and recreated sessions in that project. */
export async function grantCompanyProjectBlanket(projectId: string): Promise<ApprovalBlanketGrant> {
  return serial(async () => {
    await ensureLoaded();
    const projects = await listProjects();
    if (!UUID.test(projectId) || !projects.some(project => project.id === projectId && !project.ungrouped))
      throw new Error('Company project is no longer available');
    const now = Date.now(), mono = performance.now();
    const grants = ledger!.grants.filter(row => live(row, now, mono));
    if (grants.length >= MAX_GRANTS) throw new Error('Too many active temporary approvals');
    const grant: ApprovalBlanketGrant = {
      id: randomUUID(), scope: 'project', sessionId: 'project', conversationId: projectId,
      turnId: null, runId: null, createdAt: now, expiresAt: now + FOUR_HOURS,
      createdAtMono: mono, bootId, revokedAt: null, persistent: true, projectId
    };
    const next = { version: 1 as const, grants: [...grants, grant] };
    await persist(next); ledger = next; return grant;
  });
}

export async function companyApprovalBlankets(): Promise<{ targets: CompanyBlanketTarget[]; grants: ApprovalBlanketGrant[] }> {
  return serial(async () => {
    await ensureLoaded();
    const verified = await liveCompanyTargets().catch(() => null);
    const now = Date.now(), mono = performance.now();
    return { targets: verified?.targets ?? [], grants: ledger!.grants.filter(row =>
      (row.scope === 'seat' || row.scope === 'project') && live(row, now, mono)) };
  });
}

/** A CEO's Company management screen may revoke an old seat grant even after its chat was retired. */
export async function revokeCompanyApprovalBlanket(grantId: string): Promise<boolean> {
  for (const row of ledger?.grants ?? []) if (row.id === grantId && (row.scope === 'seat' || row.scope === 'project')) {
    fencedGrants.add(row.id); withdrawApprovalBlanketGrantAnswers(row.id);
  }
  return serial(async () => {
    await ensureLoaded();
    if (!ledger!.grants.some(row => row.id === grantId &&
      (row.scope === 'seat' || row.scope === 'project') && row.revokedAt === null)) return false;
    const now = Date.now();
    const next = { ...ledger!, grants: ledger!.grants.map(row => row.id === grantId ?
      { ...row, revokedAt: Math.max(now, row.createdAt) } : row) };
    await persist(next); ledger = next;
    return true;
  });
}

interface SeatProof extends ConfirmedBlanketSeatProof { revision: number; sessionRevision: number }
async function verifiedSeat(identity: ApprovalTaskIdentity): Promise<SeatProof | null> {
  await getCompany(); // Hydrate the main-process authority view after a fresh launch.
  const before = companyAuthoritySnapshot();
  if (!before) return null;
  const sessions = await indexedSessions();
  const after = companyAuthoritySnapshot();
  if (!after || after.revision !== before.revision) return null;
  const sessionRevision = sessionIdentityRevision();
  const proof = confirmedBlanketSeatProof(after.snapshot, companyChatSuggestions(after.snapshot, sessions, true), identity);
  return proof ? { ...proof, revision: after.revision, sessionRevision } : null;
}
function seatStillCurrent(proof: SeatProof | null, identity: ApprovalTaskIdentity): boolean {
  if (!proof) return false;
  return confirmedBlanketSeatProofCurrent(companyAuthoritySnapshot(), proof, identity, proof.revision, proof.sessionRevision);
}
function applies(grant: ApprovalBlanketGrant, identity: ApprovalTaskIdentity, proof: SeatProof | null): boolean {
  if (grant.scope === 'seat') return !!proof && grant.seat === proof.seat && seatStillCurrent(proof, identity);
  if (grant.scope === 'project') return false; // Requires live session and project catalog proof.
  return grant.sessionId === identity.sessionId && grant.conversationId === identity.conversationId &&
    (grant.scope !== 'task' || (grant.turnId === identity.turnId && grant.runId === identity.runId));
}
async function verifiedProject(identity: ApprovalTaskIdentity): Promise<string | null> {
  const session = await findSessionByConversation(identity.conversationId, { requireUnique: true }).catch(() => null);
  if (!session || session.id !== identity.sessionId || session.endedAt !== null ||
      !session.projectId || !UUID.test(session.projectId)) return null;
  try {
    const projects = await listProjects();
    return projects.some(project => project.id === session.projectId && !project.ungrouped) ? session.projectId : null;
  } catch { return null; }
}
function projectApplies(grant: ApprovalBlanketGrant, identity: ApprovalTaskIdentity, projectId: string | null): boolean {
  return grant.scope === 'project' && !!projectId && grant.projectId === projectId &&
    // Synchronous final fence: project move/retirement invalidates pending grants.
    (() => {
      const live = peekSessionApprovalIdentity(identity.sessionId);
      return !!live && !live.ended && live.conversationId === identity.conversationId &&
        live.projectId === projectId;
    })();
}
function validGrant(value: unknown): value is ApprovalBlanketGrant {
  if (!value || typeof value !== 'object') return false;
  const g = value as ApprovalBlanketGrant;
  const keys = g.scope === 'project' ? PROJECT_KEYS :
    g.scope === 'seat' ? (g.persistent ? PERSISTENT_SEAT_KEYS : SEAT_KEYS) :
    (g.persistent ? PERSISTENT_KEYS : GRANT_KEYS);
  return Object.keys(g).sort().join(',') === keys.join(',') &&
    typeof g.id === 'string' && UUID.test(g.id) &&
    ['chat', 'task', 'four-hours', 'seat', 'project'].includes(g.scope) && typeof g.sessionId === 'string' && /^[\w-]{1,100}$/.test(g.sessionId) &&
    typeof g.conversationId === 'string' && /^[0-9a-f-]{8,64}$/i.test(g.conversationId) &&
    (g.scope !== 'task' || (typeof g.turnId === 'string' && /^[\w-]{1,100}$/.test(g.turnId))) &&
    (g.scope === 'task' || (g.turnId === null && g.runId === null)) &&
    (g.runId === null || (typeof g.runId === 'string' && /^[\w-]{1,100}$/.test(g.runId))) &&
    Number.isSafeInteger(g.createdAt) && g.createdAt >= 0 &&
    (g.scope === 'seat' ? typeof g.seat === 'string' && /^marks(?:[1-9]\d?)$/.test(g.seat) : g.seat === undefined) &&
    (g.scope === 'project' ? g.projectId === g.conversationId && g.sessionId === 'project' &&
      g.persistent === true && UUID.test(g.projectId ?? '') : g.projectId === undefined) &&
    (g.persistent === undefined || (g.persistent === true &&
      (g.scope === 'four-hours' || g.scope === 'seat' || g.scope === 'project'))) &&
    (g.scope === 'four-hours' || g.scope === 'seat' || g.scope === 'project' ?
      (Number.isSafeInteger(g.expiresAt) && g.expiresAt === g.createdAt + FOUR_HOURS) : g.expiresAt === null) &&
    Number.isFinite(g.createdAtMono) && g.createdAtMono >= 0 && g.createdAtMono <= Number.MAX_SAFE_INTEGER && typeof g.bootId === 'string' &&
    UUID.test(g.bootId) && (g.revokedAt === null || (Number.isSafeInteger(g.revokedAt) && g.revokedAt >= g.createdAt));
}
function live(grant: ApprovalBlanketGrant, now: number, mono: number): boolean {
  if (grant.revokedAt !== null || fencedGrants.has(grant.id) || !storageHealthy) return false;
  // An unclean shutdown between a terminal boundary and its durable revoke must never
  // resurrect that authority. All automatic consents require explicit re-grant on restart.
  if (grant.bootId !== bootId && grant.persistent !== true) return false;
  if (grant.scope === 'four-hours' || grant.scope === 'seat' || grant.scope === 'project') {
    if (grant.expiresAt === null || now < grant.createdAt || now >= grant.expiresAt) return false;
    return now - grant.createdAt < FOUR_HOURS && (grant.bootId !== bootId ||
      (mono >= grant.createdAtMono && mono - grant.createdAtMono < FOUR_HOURS));
  }
  return true;
}
async function ensureLoaded(): Promise<void> {
  if (!storageHealthy) throw new Error('Approval consent storage is fenced after a failed write');
  if (ledger) return;
  if (loading) return loading;
  loading = (async () => {
    const { handle: dirHandle, prefix } = await openConsentDirectory();
    try {
      const target = path.join(prefix, FILE);
      let raw: string;
      try {
        const handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
        try { const stat = await handle.stat(); if (!stat.isFile() || stat.size > 64_000 || stat.nlink !== 1 ||
          (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077) !== 0)
          throw new Error('Invalid approval consent file'); raw = await handle.readFile('utf8'); }
        finally { await handle.close(); }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Approval consent state unreadable');
        ledger = { version: 1, grants: [] }; return;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { throw new Error('Approval consent state corrupt'); }
      if (!parsed || typeof parsed !== 'object' || Object.keys(parsed).sort().join(',') !== 'grants,version' ||
        (parsed as Ledger).version !== 1 || !Array.isArray((parsed as Ledger).grants) ||
        (parsed as Ledger).grants.length > MAX_GRANTS || !(parsed as Ledger).grants.every(validGrant) ||
        new Set((parsed as Ledger).grants.map(g => g.id)).size !== (parsed as Ledger).grants.length)
        throw new Error('Approval consent state invalid');
      ledger = parsed as Ledger;
    } finally { await dirHandle.close(); }
  })().finally(() => { loading = null; });
  return loading;
}

/** Linux dirfd anchoring prevents a renamed ancestor from redirecting reads or writes. */
async function openConsentDirectory(): Promise<{ handle: Awaited<ReturnType<typeof fs.open>>; prefix: string }> {
  if (!root || process.platform !== 'linux' || constants.O_NOFOLLOW === undefined || constants.O_DIRECTORY === undefined)
    throw new Error('Verified approval consent storage unavailable on this platform');
  let ancestor = path.dirname(root);
  while (true) {
    const stat = await fs.lstat(ancestor);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Symlink ancestor in approval consent path');
    if (ancestor === path.dirname(root) && ((process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022) !== 0))
      throw new Error('Untrusted approval consent parent');
    const next = path.dirname(ancestor);
    if (next === ancestor) break;
    ancestor = next;
  }
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const handle = await fs.open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const current = await handle.stat(), entry = await fs.lstat(root);
    if (!current.isDirectory() || entry.isSymbolicLink() || current.ino !== entry.ino || current.dev !== entry.dev ||
        (process.getuid && current.uid !== process.getuid())) throw new Error('Invalid approval consent directory');
    if ((current.mode & 0o077) !== 0) await handle.chmod(0o700);
    return { handle, prefix: `/proc/self/fd/${handle.fd}` };
  } catch (error) { await handle.close(); throw error; }
}
async function persist(next: Ledger): Promise<void> {
  if (!root || !storageHealthy) throw new Error('Approval consent storage unavailable');
  const serialized = JSON.stringify(next);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_LEDGER_BYTES) throw new Error('Approval consent ledger capacity exceeded');
  try {
    const { handle: directory, prefix } = await openConsentDirectory();
    const target = path.join(prefix, FILE), temp = `${target}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(serialized); await handle.sync(); }
      finally { await handle.close(); }
      await fs.rename(temp, target);
      await directory.sync();
    } finally {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      await directory.close();
    }
  } catch (error) {
    storageHealthy = false;
    throw error;
  }
}

export function initApprovalBlanket(userData: string): void {
  root = path.join(userData, 'state'); ledger = null; loading = null; queue = Promise.resolve();
  bootId = randomUUID(); storageHealthy = true; fencedGrants.clear();
}

export async function grantApprovalBlanket(scope: ApprovalBlanketScope, identity: ApprovalTaskIdentity,
  contextStillCurrent: () => boolean = () => true, persistent = false): Promise<ApprovalBlanketGrant> {
  return serial(async () => {
    await ensureLoaded();
    if (persistent && scope !== 'four-hours' && scope !== 'seat') throw new Error('Only a four-hour grant can persist');
    const seatProof = scope === 'seat' ? await verifiedSeat(identity) : null;
    if (scope === 'seat' && !seatStillCurrent(seatProof, identity)) throw new Error('CEO-confirmed Company seat required');
    if (!contextStillCurrent()) throw new Error('Approval context changed while consent was queued');
    if (!/^[0-9a-f-]{8,64}$/i.test(identity.conversationId) || !identity.sessionId) throw new Error('A verified chat is required');
    if (scope === 'task' && (!identity.turnId || !/^[0-9a-z-]{1,100}$/i.test(identity.turnId))) throw new Error('An active task identity is required');
    const now = Date.now();
    const grant: ApprovalBlanketGrant = { id: randomUUID(), scope, sessionId: identity.sessionId,
      conversationId: identity.conversationId, turnId: scope === 'task' ? identity.turnId : null,
      runId: scope === 'task' ? identity.runId : null, createdAt: now,
      expiresAt: scope === 'four-hours' || scope === 'seat' ? now + FOUR_HOURS : null,
      createdAtMono: performance.now(), bootId, revokedAt: null,
      ...(seatProof ? { seat: seatProof.seat } : {}), ...(persistent ? { persistent: true as const } : {}) };
    const grants = ledger!.grants.filter(row => live(row, now, performance.now()));
    if (grants.length >= MAX_GRANTS) throw new Error('Too many active temporary approvals');
    grants.push(grant);
    const next = { version: 1 as const, grants };
    await persist(next); ledger = next; return grant;
  });
}

export async function revokeApprovalBlanket(grantId: string, identity: Pick<ApprovalTaskIdentity, 'sessionId' | 'conversationId'>): Promise<boolean> {
  const full = { ...identity, turnId: '', runId: null };
  const needsProof = ledger?.grants.some(row => row.id === grantId && row.scope === 'seat') ?? false;
  const proof = needsProof ? await verifiedSeat(full) : null;
  const owns = (row: ApprovalBlanketGrant) => row.id === grantId && (
    row.scope === 'seat' ? applies(row, full, proof) :
      row.sessionId === identity.sessionId && row.conversationId === identity.conversationId);
  const affected = ledger?.grants.filter(owns) ?? [];
  for (const row of affected) { fencedGrants.add(row.id); withdrawApprovalBlanketGrantAnswers(row.id); }
  return serial(async () => {
    await ensureLoaded();
    const found = ledger!.grants.find(row => owns(row) && row.revokedAt === null);
    if (!found) return false;
    const next = { ...ledger!, grants: ledger!.grants.map(row => row.id === grantId ? { ...row, revokedAt: Date.now() } : row) };
    await persist(next); ledger = next; withdrawApprovalBlanketGrantAnswers(grantId); return true;
  });
}

export async function revokeApprovalBlanketForTask(identity: ApprovalTaskIdentity): Promise<number> {
  for (const row of ledger?.grants ?? []) if (row.scope === 'task' && row.sessionId === identity.sessionId &&
    row.conversationId === identity.conversationId && row.turnId === identity.turnId && row.runId === identity.runId) {
    fencedGrants.add(row.id); withdrawApprovalBlanketGrantAnswers(row.id);
  }
  return serial(async () => {
    await ensureLoaded();
    const now = Date.now(); let count = 0;
    const grants = ledger!.grants.map(row => {
      if (row.scope === 'task' && row.sessionId === identity.sessionId && row.conversationId === identity.conversationId &&
        row.turnId === identity.turnId && row.runId === identity.runId && row.revokedAt === null) { count++; return { ...row, revokedAt: Math.max(now, row.createdAt) }; }
      return row;
    });
    if (count) { const next = { ...ledger!, grants }; await persist(next); ledger = next; }
    return count;
  });
}

/** A committed turn termination closes every run bound to that exact turn. */
export async function revokeApprovalBlanketForTurn(sessionId: string, conversationId: string, turnId: string): Promise<number> {
  for (const row of ledger?.grants ?? []) if (row.scope === 'task' && row.sessionId === sessionId &&
    row.conversationId === conversationId && row.turnId === turnId) {
    fencedGrants.add(row.id); withdrawApprovalBlanketGrantAnswers(row.id);
  }
  return serial(async () => {
    await ensureLoaded(); const now = Date.now(); let count = 0;
    const grants = ledger!.grants.map(row => {
      if (row.scope === 'task' && row.sessionId === sessionId && row.conversationId === conversationId &&
          row.turnId === turnId && row.revokedAt === null) { count++; return { ...row, revokedAt: Math.max(now, row.createdAt) }; }
      return row;
    });
    if (count) { const next = { ...ledger!, grants }; await persist(next); ledger = next; }
    return count;
  });
}

export async function revokeApprovalBlanketForChat(sessionId: string, conversationId: string): Promise<number> {
  // Retirement of an old provider chat must not revoke a seat grant that the CEO
  // can rebind to a new chat; the Company binding still gates every future use.
  for (const row of ledger?.grants ?? []) if (row.scope !== 'seat' && row.scope !== 'project' &&
    row.sessionId === sessionId && row.conversationId === conversationId) {
    fencedGrants.add(row.id); withdrawApprovalBlanketGrantAnswers(row.id);
  }
  return serial(async () => {
    await ensureLoaded();
    const now = Date.now(); let count = 0;
    const grants = ledger!.grants.map(row => {
      if (row.scope !== 'seat' && row.scope !== 'project' &&
        row.sessionId === sessionId && row.conversationId === conversationId && row.revokedAt === null) {
        count++; return { ...row, revokedAt: Math.max(now, row.createdAt) };
      }
      return row;
    });
    if (count) { const next = { ...ledger!, grants }; await persist(next); ledger = next; }
    return count;
  });
}

export async function approvalBlanketFor(identity: ApprovalTaskIdentity): Promise<ApprovalBlanketGrant | null> {
  return serial(async () => {
    await ensureLoaded();
    const now = Date.now(), mono = performance.now();
    const proof = ledger!.grants.some(row => row.scope === 'seat' && live(row, now, mono)) ? await verifiedSeat(identity) : null;
    const projectId = ledger!.grants.some(row => row.scope === 'project' && live(row, now, mono)) ?
      await verifiedProject(identity) : null;
    const eligible = ledger!.grants.filter(row => live(row, now, mono) &&
      (applies(row, identity, proof) || projectApplies(row, identity, projectId)));
    return eligible.sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
  });
}

/** All revocable active grants, not merely the newest grant. */
export async function approvalBlanketsFor(identity: Pick<ApprovalTaskIdentity, 'sessionId' | 'conversationId'>): Promise<ApprovalBlanketGrant[]> {
  return serial(async () => {
    await ensureLoaded(); const now = Date.now(), mono = performance.now();
    const full = { ...identity, turnId: '', runId: null };
    const proof = ledger!.grants.some(row => row.scope === 'seat' && live(row, now, mono)) ? await verifiedSeat(full) : null;
    const projectId = ledger!.grants.some(row => row.scope === 'project' && live(row, now, mono)) ?
      await verifiedProject(full) : null;
    return ledger!.grants.filter(row => live(row, now, mono) && (row.scope === 'task' ?
      row.sessionId === identity.sessionId && row.conversationId === identity.conversationId :
      applies(row, full, proof) || projectApplies(row, full, projectId)))
      .sort((a, b) => b.createdAt - a.createdAt);
  });
}

/** A read is eligible only inside a proven local workspace, using the COO's symlink-safe read check. */
export async function blanketCoreCardAllowed(lines: readonly string[], workspaceRoot: string | null,
  complete = false): Promise<boolean> {
  if (!complete) return false;
  const core = readCooCoreCommand(lines);
  if (!core) return false;
  if (core.kind === 'read-file' || core.kind === 'read-files') {
    if (!workspaceRoot) return false;
    const targets = core.kind === 'read-file' ? [core.path] : core.paths;
    for (const file of targets) {
      if (file.split(/[\\/]/).includes('..') || sensitiveReadPath(file)) return false;
      const operand = path.isAbsolute(file) ? path.relative(workspaceRoot, file) : file;
      if (!await cooReadPathVerified(workspaceRoot, operand)) return false;
    }
    return true;
  }
  if (core.kind === 'local-api-health') return true;
  if (core.workdir !== null) {
    if (!workspaceRoot || core.workdir.split(/[\\/]/).includes('..') ||
        path.resolve(core.workdir) !== path.resolve(workspaceRoot)) return false;
  }
  return true;
}

/** Bounded reason categories only: never place raw command or path text in the UI. */
export type ApprovalBlanketReason = 'card_truncated' | 'allow_disabled' | 'secrets' | 'disaster' |
  'unverified_read' | 'unrecognized_command' | 'ceo_policy' | 'outside_workspace' | 'awaiting_host' |
  'classifier_influence' | 'interpreter';
export async function approvalBlanketReason(lines: readonly string[], allow: boolean,
  identity: ApprovalTaskIdentity, raw?: string, complete = false): Promise<ApprovalBlanketReason> {
  if (!complete) return 'card_truncated';
  if (!allow) return 'allow_disabled';
  if (await safeBlanketCard(lines, allow, identity, raw, complete)) return 'awaiting_host';
  const authority = companyAuthoritySnapshot();
  if (authority?.snapshot.cooHostApproval.enabled &&
      cooApprovalRisk(lines, authority.snapshot.cooHostApproval.riskTerms)) return 'ceo_policy';
  const core = readCooCoreCommand(lines);
  if (core?.kind === 'read-file' || core?.kind === 'read-files') {
    const root = await cooWorkspaceRoot(identity.conversationId).catch(() => null);
    return await blanketCoreCardAllowed(lines, root, complete) ? 'awaiting_host' : 'unverified_read';
  }
  if (core) {
    const root = core.kind === 'local-api-health' ? null : await cooWorkspaceRoot(identity.conversationId).catch(() => null);
    return await blanketCoreCardAllowed(lines, root, complete) ? 'awaiting_host' : 'outside_workspace';
  }
  const risk = classifyCooRisk(lines);
  if (risk.category === 'secrets') return 'secrets';
  if (risk.level === 'disaster' && risk.command !== 'unknown' && /irreversible/.test(risk.reason)) return 'disaster';
  if (risk.command === 'read_file') return 'unverified_read';
  if (risk.level === 'disaster') {
    const root = await cooWorkspaceRoot(identity.conversationId).catch(() => null);
    const verdict = approvalIntent(raw ?? lines.join('\n'), { workspaceRoot: root });
    if (verdict.routine) return 'awaiting_host';
    return verdict.reason === 'classifier_influence' || verdict.reason === 'interpreter' || verdict.reason === 'secrets' ||
      verdict.reason === 'outside_workspace' ? verdict.reason : 'unrecognized_command';
  }
  if (risk.level !== 'normal') return 'ceo_policy';
  const operand = cooReadFileOperand(lines);
  if (operand) {
    const root = await cooWorkspaceRoot(identity.conversationId).catch(() => null);
    if (!root || !(await cooReadPathVerified(root, operand))) return 'unverified_read';
  }
  return 'awaiting_host';
}

export interface ApprovalBlanketDiagnosis {
  grantId: string; scope: ApprovalBlanketScope; reason: ApprovalBlanketReason;
}
/** A displayed prompt with a live grant gets a bounded reason, never raw command/path words. */
export async function approvalBlanketDiagnosis(lines: readonly string[], allow: boolean,
  identity: ApprovalTaskIdentity, raw?: string, complete = false): Promise<ApprovalBlanketDiagnosis | null> {
  const grant = await approvalBlanketFor(identity);
  if (!grant) return null;
  return { grantId: grant.id, scope: grant.scope,
    reason: await approvalBlanketReason(lines, allow, identity, raw, complete) };
}

/** Derived from the existing card observations; no second counter ledger or watcher. */
export async function approvalBlanketWaitingCount(): Promise<{
  waitingWithGrant: number; reasons: Partial<Record<ApprovalBlanketReason, number>>
}> {
  let waitingWithGrant = 0;
  const reasons: Partial<Record<ApprovalBlanketReason, number>> = {};
  for (const conversationId of approvalWaitingChats()) {
    const card = approvalCardView(conversationId);
    if (!card || card.answer?.outcome === null) continue;
    const owner = await findSessionByConversation(conversationId, { requireUnique: true }).catch(() => null);
    if (!owner || owner.conversationId !== conversationId || owner.endedAt !== null) continue;
    const identity = { sessionId: owner.id, conversationId,
      turnId: owner.activeTurnId ?? '', runId: currentRunId(conversationId) };
    const diagnostic = await approvalBlanketDiagnosis(card.lines, card.allow, identity, card.raw, card.complete === true).catch(() => null);
    if (!diagnostic) continue;
    waitingWithGrant++;
    reasons[diagnostic.reason] = (reasons[diagnostic.reason] ?? 0) + 1;
  }
  return { waitingWithGrant, reasons };
}

async function safeBlanketCard(lines: readonly string[], allow: boolean, identity: ApprovalTaskIdentity,
  raw?: string, complete?: boolean): Promise<boolean> {
  if (!allow || complete !== true) return false;
  let riskText = raw ?? lines.join('\n');
  const commandRows = lines.map(line => /^(?:cmd|command|comando|exec_command|command_exec):\s+(.+)$/i.exec(line.trim()))
    .filter((item): item is RegExpExecArray => item !== null);
  // Remove the interpreter *only* after the complete displayed command has
  // proved to be a literal single action. Other words remain risk-checked.
  if (commandRows.length === 1) {
    const original = commandRows[0]![1]!, normalized = literalApprovalCommand(original);
    if (normalized && normalized !== original) {
      if (!approvalCommandPrefix(original) || !readCooCoreCommand(lines) || !riskText.includes(original)) return false;
      riskText = riskText.replace(original, normalized);
    }
    // An unrecognized wrapper must never fall through to a generic routine
    // classification (which is not a proof of what -c would execute).
    if (/^(?:(?:\/usr)?\/bin\/)?(?:bash|sh)(?:\s|$)/.test(original) &&
        !approvalCommandPrefix(original)) return false;
  }
  if (practicalRisk(riskText, complete)) return false;
  const authority = companyAuthoritySnapshot();
  // A blanket must not override an explicit CEO risk term in an enabled Company policy.
  if (authority?.snapshot.cooHostApproval.enabled &&
      cooApprovalRisk(lines, authority.snapshot.cooHostApproval.riskTerms)) return false;
  const core = readCooCoreCommand(lines);
  const risk = classifyCooRisk(lines);
  const fileOperand = cooReadFileOperand(lines);
  if (core) {
    const root = core.kind === 'local-api-health' ? null : await cooWorkspaceRoot(identity.conversationId).catch(() => null);
    return blanketCoreCardAllowed(lines, root, complete);
  }
  // Fail-closed practical policy: risk classes run first and take precedence; an
  // unrecognized tool is admitted only by a positively routine intent.
  if (risk.category === 'secrets' || risk.command === 'read_file') return false;
  if (fileOperand) {
    const root = await cooWorkspaceRoot(identity.conversationId).catch(() => null);
    return !!root && cooReadPathVerified(root, fileOperand);
  }
  if (risk.level === 'normal') return true;
  const text = raw ?? lines.join('\n');
  const complete2 = complete;
  // A recognized `git push marks <branch>` (no force) is routine; every other
  // risk-level command (network, ssh, release tag, vault) stays with the CEO.
  if (risk.level === 'risk' && risk.category === 'gitPush')
    return lines.some(line => /^(?:cmd|command|exec_command):\s*git push marks [A-Za-z0-9][A-Za-z0-9._/-]*$/i.test(line.trim()));
  if (risk.level !== 'disaster') return false;
  const root = await cooWorkspaceRoot(identity.conversationId).catch(() => null);
  // The complete raw card (it may carry words beyond the visible lines) and the
  // visible summary must both be routine.
  return approvalIntent(text, { workspaceRoot: root, complete: complete2 }).routine &&
    approvalIntent(lines.join('\n'), { workspaceRoot: root, complete: complete2 }).routine;
}

/** Only an already-readable, non-truncated, non-CEO-only card may consume a blanket. */
export async function mayUseApprovalBlanket(lines: readonly string[], allow: boolean, identity: ApprovalTaskIdentity,
  raw?: string, complete?: boolean): Promise<ApprovalBlanketGrant | null> {
  if (!await safeBlanketCard(lines, allow, identity, raw, complete)) return null;
  return approvalBlanketFor(identity);
}

/** Atomically revalidates the exact card and grant against revocation before filing Allow once. */
export async function authorizeApprovalBlanketOnce(
  lines: readonly string[], allow: boolean, identity: ApprovalTaskIdentity, authorize: (grant: ApprovalBlanketGrant) => boolean,
  exactGrantId?: string, raw?: string, complete?: boolean
): Promise<boolean> {
  return serial(async () => {
    await ensureLoaded();
    if (!await safeBlanketCard(lines, allow, identity, raw, complete)) return false;
    const now = Date.now(), mono = performance.now();
    const proof = ledger!.grants.some(row => row.scope === 'seat' && live(row, now, mono)) ? await verifiedSeat(identity) : null;
    const projectId = ledger!.grants.some(row => row.scope === 'project' && live(row, now, mono)) ?
      await verifiedProject(identity) : null;
    const grant = ledger!.grants.find(row => live(row, now, mono) && (!exactGrantId || row.id === exactGrantId) &&
      (applies(row, identity, proof) || projectApplies(row, identity, projectId)));
    return grant ? authorize(grant) : false;
  });
}

export function resetApprovalBlanketForTests(): void { root = ''; ledger = null; loading = null; queue = Promise.resolve(); bootId = randomUUID(); storageHealthy = true; fencedGrants.clear(); }
