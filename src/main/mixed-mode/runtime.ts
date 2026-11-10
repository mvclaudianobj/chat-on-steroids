/**
 * Mixed Mode runtime: one logical chat, ordered segments, durable transition journal.
 *
 * Contract: .private/reports/mixed-mode-runtime-contract-2150.md. Every external effect (create, send,
 * ledger projection) goes through {@link MixedPorts}; the runtime owns only the order of effects:
 * grant + consent BEFORE create, safe boundary re-checked after every await, phase persisted BEFORE
 * each effect, and no replay of a send whose outcome is unknown (held, never retried).
 */
import { createHash, randomUUID } from 'node:crypto';
import { readDurable, writeDurableNow } from '../durable.js';
import { logWarn } from '../logger.js';
import { AGENT_ENGINE_IDS, type AgentEngineId } from '../../shared/agent-engine.js';
import {
  MIXED_PROVEN_UNAVAILABLE, MIXED_RUNTIME_STATE, mixedRuntimeStoreSchema,
  type MixedBudget, type MixedJournal, type MixedPhase, type MixedRuntimeView, type MixedSegment, type MixedStageIdentity,
  type MixedSwitchResult, type MixedTransition, type MixedTrigger, type MixedUnavailableReason, type MixedBlockCode
} from '../../shared/mixed-runtime.js';

export interface MixedPorts {
  now(): number;
  /** Ready to take work? An unproven failure must say so (`unknown`): it is never a failover reason. */
  available(identity: MixedStageIdentity): Promise<{ ok: true } | { ok: false; reason: MixedUnavailableReason }>;
  /** The app-written brief (never model-written), already redacted and bounded; no files or attachments. */
  buildBrief(sessionId: string, from: MixedSegment, to: MixedSegment): Promise<string>;
  /** A reason while a turn, stream, tool, approval or browser action is open on the logical chat. */
  busy(sessionId: string): Promise<string | null>;
  /** Compact & Resume or an account migration owns the chat right now. */
  continuationOpen(sessionId: string): boolean;
  /** Idempotent by `reservedSessionId`: a repeated call finds the destination instead of making another. */
  create(identity: MixedStageIdentity, reservedSessionId: string, sessionId: string): Promise<{ physicalSessionId: string; conversationId: string | null }>;
  exists(physicalSessionId: string): Promise<boolean>;
  /** Sends the brief once. `key` is the transitionId. */
  send(segment: MixedSegment, brief: string, key: string): Promise<void>;
  /** Did the destination already receive this transition's brief? 'unknown' keeps the transition held. */
  delivered(segment: MixedSegment, key: string): Promise<boolean | 'unknown'>;
  /** Human approval for this exact preview and source/destination, before any child is created. */
  consent(preview: { sessionId: string; from: MixedStageIdentity; to: MixedStageIdentity; brief: string; digest: string }): Promise<boolean>;
  /** Projections (ledger / lineage). Written after the journal commit; failure is repaired at recovery. */
  project(journal: MixedJournal): Promise<void>;
  budget: MixedBudget;
  notify(sessionId: string, notice: string): void;
}

const MAX_TRANSITIONS = 60;
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
export const identityHash = (identity: MixedStageIdentity): string => sha(JSON.stringify([identity.engine, identity.route, identity.model, identity.approval, identity.endpointProfile, identity.adapter]));
export const planHashOf = (hashes: readonly string[]): string => sha(hashes.join('|'));
const label = (segment: MixedSegment): string => `${segment.identity.engine}${segment.identity.model ? ` · ${segment.identity.model}` : ''}`;

let cache: Record<string, MixedJournal> | null = null;
let writes: Promise<void> = Promise.resolve();
const running = new Set<string>();
let ports: MixedPorts | null = null;

export function configureMixedRuntime(next: MixedPorts | null): void { ports = next; }
export function resetMixedRuntimeForTests(): void { cache = null; writes = Promise.resolve(); running.clear(); ports = null; }
const need = (): MixedPorts => { if (!ports) throw new Error('Mixed runtime is not configured'); return ports; };

async function read(): Promise<Record<string, MixedJournal>> {
  if (cache) return cache;
  const raw = await readDurable<unknown>(MIXED_RUNTIME_STATE, { strict: true });
  if (raw === null) return cache = {};
  const parsed = mixedRuntimeStoreSchema.safeParse(raw);
  if (!parsed.success) throw new Error('Mixed runtime journal is unreadable');
  return cache = parsed.data;
}
/** One durable write per phase, serialised; `rev` is bumped so a stale writer is detected. */
function save(next: MixedJournal): Promise<MixedJournal> {
  const op = writes.then(async () => {
    const all = await read();
    const current = all[next.sessionId];
    if (current && current.rev !== next.rev) throw new Error('mixed_journal_conflict');
    const stored = { ...next, rev: next.rev + 1 };
    const clean = mixedRuntimeStoreSchema.parse({ ...all, [next.sessionId]: stored });
    await writeDurableNow(MIXED_RUNTIME_STATE, clean);
    cache = clean;
    return clean[next.sessionId]!;
  });
  writes = op.then(() => undefined, () => undefined);
  return op;
}
/** Compact & Resume and account migration ask this before opening: a switch running or held owns the chat. */
export function mixedTransitionOpen(sessionId: string): boolean {
  if (running.has(sessionId)) return true;
  return !!cache?.[sessionId]?.transitions.some(t => t.phase !== 'dispatched' && t.phase !== 'aborted');
}
export async function mixedJournal(sessionId: string): Promise<MixedJournal | null> { return (await read())[sessionId] ?? null; }

/** Registers (or edits) the plan. Segment 0 is the chat's own engine; steps after it are planned. Editing the plan voids the grant. */
export async function setMixedPlan(sessionId: string, identities: readonly MixedStageIdentity[]): Promise<MixedJournal> {
  if (!identities.length) throw new Error('A plan needs at least one stage');
  const p = need();
  const now = p.now();
  const existing = await mixedJournal(sessionId);
  const keep = existing ? existing.segments.filter(s => s.state !== 'planned' && s.state !== 'authorized') : [];
  const segments: MixedSegment[] = [...keep];
  identities.slice(keep.length).forEach((identity, offset) => segments.push({
    segmentId: randomUUID(), index: keep.length + offset, identity, identityHash: identityHash(identity),
    physicalSessionId: null, conversationId: null, state: keep.length + offset === 0 ? 'active' : 'planned', updatedAt: now
  }));
  const hashes = segments.map(s => s.identityHash);
  const sameGrant = existing?.grant && !existing.grant.revokedAt && existing.grant.planHash === planHashOf(hashes);
  return save({
    version: 1, sessionId, rev: existing?.rev ?? 0, activeSegmentId: existing?.activeSegmentId ?? segments[0]!.segmentId,
    segments, transitions: existing?.transitions ?? [], grant: sameGrant ? existing!.grant : null
  });
}
/** The CEO authorises the current plan once. Nothing else (checkbox, model, auto approval) is a grant. */
export async function authorizeMixedPlan(sessionId: string, actor: string, ttlMs: number): Promise<MixedJournal> {
  const journal = await mixedJournal(sessionId);
  if (!journal) throw new Error('no_plan');
  const hashes = journal.segments.map(s => s.identityHash);
  const now = need().now();
  return save({ ...journal, grant: { planHash: planHashOf(hashes), identityHashes: hashes, actor, issuedAt: now, expiresAt: now + ttlMs, revokedAt: null, consents: [] } });
}
export async function revokeMixedPlan(sessionId: string): Promise<void> {
  const journal = await mixedJournal(sessionId);
  if (journal?.grant && !journal.grant.revokedAt) await save({ ...journal, grant: { ...journal.grant, revokedAt: need().now() } });
}

const grantProblem = (journal: MixedJournal | null, now: number): MixedBlockCode | null => {
  if (!journal) return 'no_plan';
  const grant = journal.grant;
  if (!grant) return 'not_authorized';
  if (grant.revokedAt) return 'revoked';
  if (grant.expiresAt <= now || grant.planHash !== planHashOf(journal.segments.map(s => s.identityHash))) return 'not_authorized';
  return null;
};
const REASON_TEXT: Record<MixedBlockCode, string> = {
  no_plan: 'This chat has no Mixed mode plan.', not_authorized: 'The plan is not authorized: authorize it before switching engines.',
  consent_denied: 'Switching was not consented to.', busy: 'A turn, tool or approval is still running; switch after it finishes.',
  continuation_open: 'Compact & Resume or an account migration is in progress for this chat.', no_target: 'No engine in the plan is available.',
  budget: 'The next engine has no usable budget.', held: 'A previous switch is held and needs your decision.',
  revoked: 'The authorization was revoked.', ambiguous: 'Unavailability is not proven (limit, quota or unknown); nothing was switched.'
};
const blocked = (code: MixedBlockCode, extra?: string): MixedSwitchResult => ({ ok: false, code, reason: extra ? `${REASON_TEXT[code]} ${extra}` : REASON_TEXT[code] });

export interface MixedSwitchRequest {
  trigger: MixedTrigger;
  /** For `failover`: why the current engine cannot continue. Only proven unavailability qualifies. */
  unavailable?: MixedUnavailableReason;
  /** For `return`/`manual`: a specific segment index; otherwise the next one in order. */
  targetIndex?: number;
  reason?: string;
}

function patch(journal: MixedJournal, transitionId: string, change: Partial<MixedTransition>, segments?: MixedSegment[], active?: string): MixedJournal {
  const transitions = journal.transitions.map(t => t.transitionId === transitionId ? { ...t, ...change, at: need().now() } : t);
  return { ...journal, transitions, segments: segments ?? journal.segments, activeSegmentId: active ?? journal.activeSegmentId };
}
const setState = (segments: readonly MixedSegment[], id: string, state: MixedSegment['state'], extra: Partial<MixedSegment> = {}): MixedSegment[] =>
  segments.map(s => s.segmentId === id ? { ...s, ...extra, state, updatedAt: need().now() } : s);

/** Re-verified after every await: grant, continuation ownership and the busy fence. */
async function guard(sessionId: string): Promise<MixedBlockCode | null> {
  const p = need();
  const problem = grantProblem(await mixedJournal(sessionId), p.now());
  if (problem) return problem;
  if (p.continuationOpen(sessionId)) return 'continuation_open';
  if (await p.busy(sessionId)) return 'busy';
  return null;
}

export async function switchMixedSegment(sessionId: string, request: MixedSwitchRequest): Promise<MixedSwitchResult> {
  const p = need();
  if (running.has(sessionId)) return blocked('busy', 'Another switch is running.');
  running.add(sessionId);
  try { return await runSwitch(p, sessionId, request); } finally { running.delete(sessionId); }
}

async function runSwitch(p: MixedPorts, sessionId: string, request: MixedSwitchRequest): Promise<MixedSwitchResult> {
  let journal = await mixedJournal(sessionId);
  if (journal?.transitions.some(t => t.phase === 'held')) return blocked('held');
  const first = await guard(sessionId);
  if (first) return blocked(first);
  journal = (await mixedJournal(sessionId))!;
  if (request.trigger === 'failover' && !(MIXED_PROVEN_UNAVAILABLE as readonly string[]).includes(request.unavailable ?? 'unknown')) return blocked('ambiguous');
  const active = journal.segments.find(s => s.segmentId === journal!.activeSegmentId)!;
  const order = request.targetIndex !== undefined
    ? journal.segments.filter(s => s.index === request.targetIndex)
    : journal.segments.filter(s => s.index > active.index);
  const skipped: MixedTransition['skipped'] = [];
  let target: MixedSegment | null = null;
  for (const candidate of order) {
    if (candidate.segmentId === active.segmentId) continue;
    if (!journal.grant!.identityHashes.includes(candidate.identityHash)) { skipped.push({ segmentId: candidate.segmentId, reason: 'not_authorized' }); continue; }
    const ready = await p.available(candidate.identity);
    if (!ready.ok) { skipped.push({ segmentId: candidate.segmentId, reason: ready.reason }); continue; }
    const budget = await p.budget.read(candidate.identity);
    if (budget.state === 'exhausted' || budget.state === 'unknown') { skipped.push({ segmentId: candidate.segmentId, reason: `budget:${budget.state}` }); continue; }
    target = candidate; break;
  }
  if (!target) return blocked('no_target', skipped.map(s => s.reason).join(', '));
  const afterAvail = await guard(sessionId); if (afterAvail) return blocked(afterAvail);

  const brief = await p.buildBrief(sessionId, active, target);
  const digest = sha(brief);
  const afterBrief = await guard(sessionId); if (afterBrief) return blocked(afterBrief);

  const transitionId = randomUUID();
  const reserved = target.identity.engine === 'chatgpt' ? null : `cosapi-${transitionId}`;
  const record: MixedTransition = {
    transitionId, from: active.segmentId, to: target.segmentId, trigger: request.trigger, reason: (request.reason ?? request.unavailable ?? request.trigger).slice(0, 300),
    phase: 'prepared', briefDigest: digest, identityHash: target.identityHash, skipped, reservedSessionId: reserved, error: null, at: p.now()
  };
  journal = (await mixedJournal(sessionId))!;
  journal = await save({ ...journal, transitions: [...journal.transitions, record].slice(-MAX_TRANSITIONS) });

  // Consent is per plan, source, destination and the exact payload. The approved
  // preview may be reused only while those facts remain identical; a new brief
  // cannot inherit permission to disclose additional text.
  const priorConsent = journal.grant?.consents?.some(item =>
    item.fromSegmentId === active.segmentId && item.toSegmentId === target.segmentId && item.briefDigest === digest);
  if (!priorConsent) {
    if (!await p.consent({ sessionId, from: active.identity, to: target.identity, brief, digest })) {
      await save(patch(journal, transitionId, { phase: 'aborted', error: 'consent_denied' }));
      return blocked('consent_denied');
    }
    const afterPreview = await guard(sessionId);
    if (afterPreview) { await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'aborted', error: afterPreview })); return blocked(afterPreview); }
    journal = (await mixedJournal(sessionId))!;
    if (!journal.grant) return blocked('not_authorized');
    journal = await save({ ...journal, grant: { ...journal.grant, consents: [...journal.grant.consents ?? [], {
      fromSegmentId: active.segmentId, toSegmentId: target.segmentId, briefDigest: digest, approvedAt: p.now()
    }].slice(-32) } });
  }
  const afterConsent = await guard(sessionId);
  if (afterConsent) { await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'aborted', error: afterConsent })); return blocked(afterConsent); }
  journal = await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'consented' }));
  journal = await save(patch(journal, transitionId, { phase: 'boundary-ok' }));

  // Create (idempotent by the reserved id). An uncertain create is held, never repeated blind.
  let created: { physicalSessionId: string; conversationId: string | null };
  try {
    // A segment that already has a physical chat (the origin, or an earlier visit) is reused, never recreated.
    const materialized = target.index === 0 || target.physicalSessionId !== null;
    created = materialized ? { physicalSessionId: target.physicalSessionId ?? sessionId, conversationId: target.conversationId }
      : await p.create(target.identity, reserved ?? transitionId, sessionId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let present: boolean | 'unknown' = 'unknown';
    try { present = reserved ? await p.exists(reserved) : false; } catch { present = 'unknown'; }
    if (present === false) {
      await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'aborted', error: `create_failed: ${message}`.slice(0, 300) }, setState(journal.segments, target.segmentId, 'failed')));
      return blocked('no_target', message);
    }
    await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'held', error: `create_uncertain: ${message}`.slice(0, 300) }));
    return blocked('held', message);
  }
  if (reserved && target.physicalSessionId === null && target.index !== 0 && created.physicalSessionId !== reserved) {
    // A child that is not the one reserved for this transition (other parent/session/turn) is never written to.
    await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'aborted', error: 'child_mismatch' }, setState(journal.segments, target.segmentId, 'failed')));
    return blocked('ambiguous', 'The created chat does not match the reservation.');
  }
  const afterCreate = await guard(sessionId);
  if (afterCreate) {
    // The destination exists but receives nothing: no brief is sent, the plan keeps its old active segment.
    const j = (await mixedJournal(sessionId))!;
    await save(patch(j, transitionId, { phase: 'aborted', error: `${afterCreate}_after_create` }, setState(j.segments, target.segmentId, 'failed', created)));
    return blocked(afterCreate);
  }

  // Commit: the journal is the single authority of the active segment; projections follow.
  let j = (await mixedJournal(sessionId))!;
  let segments = setState(j.segments, target.segmentId, 'active', { physicalSessionId: created.physicalSessionId, conversationId: created.conversationId });
  segments = setState(segments, active.segmentId, request.trigger === 'return' ? 'returned' : 'handed-off');
  j = await save(patch(j, transitionId, { phase: 'committed' }, segments, target.segmentId));
  try { await p.project(j); } catch (error) { logWarn(`mixed-mode: projection of ${sessionId} failed and will be repaired — ${error instanceof Error ? error.message : String(error)}`); }

  // Dispatch exactly once: `dispatching` is durable BEFORE the send, so a crash can never replay it.
  const beforeDispatch = await guard(sessionId);
  if (beforeDispatch) {
    await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'held', error: `${beforeDispatch}_before_dispatch` }));
    return blocked('held', REASON_TEXT[beforeDispatch]);
  }
  // Availability and budget must still be true at this boundary. An unknown
  // quota, changed identity or another run starting after create cannot spend.
  const latestBudget = await p.budget.read(target.identity);
  const latestAvailable = await p.available(target.identity);
  const afterBudget = await guard(sessionId);
  if (!latestAvailable.ok || latestBudget.state === 'unknown' || latestBudget.state === 'exhausted' || afterBudget) {
    const why = afterBudget ?? (!latestAvailable.ok ? 'no_target' : 'budget');
    await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'held', error: `${why}_before_dispatch` }));
    return blocked('held', REASON_TEXT[why]);
  }
  j = await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'dispatching' }));
  const targetNow = j.segments.find(s => s.segmentId === target!.segmentId)!;
  try {
    await p.send(targetNow, brief, transitionId);
  } catch (error) {
    await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'held', error: `send_uncertain: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) }));
    return blocked('ambiguous', 'The brief may or may not have reached the next engine; it will not be sent again automatically.');
  }
  await save(patch((await mixedJournal(sessionId))!, transitionId, { phase: 'dispatched' }));
  const notice = `Mixed mode: ${label(active)} → ${label(target)} (${record.reason}). The brief (${brief.length} characters) was handed over; attachments, tool output and reasoning were not.`;
  p.notify(sessionId, notice);
  return { ok: true, notice, segmentId: target.segmentId, transitionId };
}

/** A held transition is closed by the person: delivered (keep the target) or abandoned (back to the source). Never a replay. */
export async function resolveHeldTransition(sessionId: string, resolution: 'delivered' | 'abandon'): Promise<MixedJournal> {
  const journal = await mixedJournal(sessionId);
  const held = journal?.transitions.find(t => t.phase === 'held');
  if (!journal || !held) throw new Error('nothing_held');
  if (resolution === 'delivered') return save(patch(journal, held.transitionId, { phase: 'dispatched', error: null }));
  let segments = setState(journal.segments, held.to, 'failed');
  segments = setState(segments, held.from, 'active');
  return save(patch(journal, held.transitionId, { phase: 'aborted', error: 'abandoned' }, segments, held.from));
}

/** Boot-time recovery: nothing is ever sent twice. */
export async function recoverMixedRuntime(): Promise<void> {
  const p = need();
  const all = await read();
  for (const journal of Object.values(all)) {
    for (const t of journal.transitions) {
      const phase: MixedPhase = t.phase;
      if (phase === 'prepared' || phase === 'consented' || phase === 'boundary-ok') {
        let present: boolean | 'unknown' = false;
        if (t.reservedSessionId) { try { present = await p.exists(t.reservedSessionId); } catch { present = 'unknown'; } }
        const next: Partial<MixedTransition> = present === false ? { phase: 'aborted', error: 'interrupted_before_create' } : { phase: 'held', error: 'create_uncertain_after_restart' };
        await save(patch((await mixedJournal(journal.sessionId))!, t.transitionId, next));
      } else if (phase === 'target-created' || phase === 'committed' || phase === 'dispatching') {
        const j = (await mixedJournal(journal.sessionId))!;
        const target = j.segments.find(s => s.segmentId === t.to);
        const got = target ? await p.delivered(target, t.transitionId).catch((): 'unknown' => 'unknown') : 'unknown';
        if (got === true) await save(patch(j, t.transitionId, { phase: 'dispatched' }));
        else await save(patch(j, t.transitionId, { phase: 'held', error: phase === 'dispatching' ? 'delivery_ambiguous_after_restart' : 'commit_unfinished_after_restart' }));
      }
    }
  }
}

export async function mixedRuntimeView(sessionId: string): Promise<MixedRuntimeView | null> {
  const journal = await mixedJournal(sessionId);
  if (!journal) return null;
  const active = journal.segments.find(s => s.segmentId === journal.activeSegmentId)!;
  const held = journal.transitions.find(t => t.phase === 'held');
  const last = [...journal.transitions].reverse().find(t => t.phase === 'dispatched');
  const from = last && journal.segments.find(s => s.segmentId === last.from);
  const to = last && journal.segments.find(s => s.segmentId === last.to);
  return {
    sessionId, activeSegmentId: active.segmentId, activeEngine: active.identity.engine, segmentCount: journal.segments.length,
    authorized: grantProblem(journal, need().now()) === null, held: held ? { transitionId: held.transitionId, error: held.error } : null,
    lastNotice: last && from ? `${label(from)} → ${label(to ?? active)} (${last.reason})` : null,
    lastSwitch: last && from && to ? { fromEngine: from.identity.engine, toEngine: to.identity.engine, trigger: last.trigger } : null
  };
}

/** One visible sidebar row per logical chat; the physical CLI child's history
 * remains durable and accessible by its exact id, but it is not a second task.
 * This is a read-only projection over the runtime's authoritative journal.
 */
export async function projectMixedSidebar<T extends { id: string; engine?: AgentEngineId }>(
  summaries: readonly T[]
): Promise<Array<T & { mixedEngine?: string; mixedHeld?: boolean }>> {
  const all = await read();
  const children = new Set<string>();
  for (const journal of Object.values(all)) for (const segment of journal.segments) {
    if (segment.physicalSessionId && segment.physicalSessionId !== journal.sessionId) children.add(segment.physicalSessionId);
  }
  return summaries.filter(row => !children.has(row.id)).map(row => {
    const journal = all[row.id];
    if (!journal) return row;
    const active = journal.segments.find(segment => segment.segmentId === journal.activeSegmentId);
    if (!active) return row;
    const engine = active.identity.engine;
    const readableEngine = (AGENT_ENGINE_IDS as readonly string[]).includes(engine) ? engine as AgentEngineId : undefined;
    return {
      ...row, ...(readableEngine ? { engine: readableEngine } : {}),
      mixedEngine: engine,
      mixedHeld: journal.transitions.some(t => t.phase === 'held')
    };
  });
}

/** Called only for a real committed failed turn. A provider or unknown error
 * cannot trigger a switch: the current engine must independently prove it is
 * unavailable at this moment. The same runtime transition owns no-replay.
 */
export async function considerMixedEngineFailure(physicalSessionId: string, outcome: string): Promise<boolean> {
  if (outcome !== 'failed') return false;
  const journals = Object.values(await read());
  const journal = journals.find(item => {
    const active = item.segments.find(segment => segment.segmentId === item.activeSegmentId);
    return active && (active.physicalSessionId ?? (active.index === 0 ? item.sessionId : null)) === physicalSessionId;
  });
  if (!journal || running.has(journal.sessionId) || journal.transitions.some(t => t.phase === 'held')) return false;
  const active = journal.segments.find(s => s.segmentId === journal.activeSegmentId)!;
  if (active.identity.engine === 'chatgpt') return false; // No proven Web engine availability adapter yet.
  const status = await need().available(active.identity);
  if (status.ok || !(MIXED_PROVEN_UNAVAILABLE as readonly string[]).includes(status.reason)) return false;
  const result = await switchMixedSegment(journal.sessionId, {
    trigger: 'failover', unavailable: status.reason, reason: status.reason
  });
  return result.ok;
}
