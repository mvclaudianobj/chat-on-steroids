import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import {
  authorizeMixedPlan, configureMixedRuntime, mixedJournal, mixedRuntimeView, recoverMixedRuntime, resetMixedRuntimeForTests,
  mixedTransitionOpen, resolveHeldTransition, revokeMixedPlan, setMixedPlan, switchMixedSegment, type MixedPorts
} from '../src/main/mixed-mode/runtime.js';
import type { MixedBudgetState, MixedStageIdentity, MixedUnavailableReason } from '../src/shared/mixed-runtime.js';

const id = (engine: string, model: string | null = 'm'): MixedStageIdentity => ({ engine, route: null, model: engine === 'chatgpt' ? null : model, approval: 'ask', endpointProfile: `${engine}-default`, adapter: `${engine}@1` });
interface Fake {
  ports: MixedPorts; calls: { create: number; send: number; consent: number; notices: string[]; sent: string[] };
  state: { busy: string | null; continuation: boolean; consent: boolean; unavailable: Map<string, MixedUnavailableReason>; budget: MixedBudgetState; brief: string; hooks: Partial<Record<'available' | 'brief' | 'consent' | 'create' | 'send' | 'project', () => void | Promise<void>>>; createThrows: string | null; sendThrows: string | null; existing: Set<string>; delivered: boolean | 'unknown'; mismatch: boolean };
}
function fake(): Fake {
  const calls = { create: 0, send: 0, consent: 0, notices: [] as string[], sent: [] as string[] };
  const state: Fake['state'] = { busy: null, continuation: false, consent: true, unavailable: new Map(), budget: 'ok', brief: 'APP BRIEF: objective, files touched, last exchanges', hooks: {}, createThrows: null, sendThrows: null, existing: new Set(), delivered: false, mismatch: false };
  const ports: MixedPorts = {
    now: () => Date.now(),
    available: async identity => { await state.hooks.available?.(); const reason = state.unavailable.get(identity.engine); return reason ? { ok: false, reason } : { ok: true }; },
    buildBrief: async () => { await state.hooks.brief?.(); return state.brief; },
    busy: async () => state.busy, continuationOpen: () => state.continuation,
    create: async (_identity, reserved) => { await state.hooks.create?.(); calls.create += 1; if (state.createThrows) { state.existing.add(reserved); throw new Error(state.createThrows); } state.existing.add(reserved); return { physicalSessionId: state.mismatch ? 'cosapi-other' : reserved, conversationId: null }; },
    exists: async physical => state.existing.has(physical),
    send: async (_segment, brief) => { await state.hooks.send?.(); calls.send += 1; if (state.sendThrows) throw new Error(state.sendThrows); calls.sent.push(brief); },
    delivered: async () => state.delivered,
    consent: async () => { await state.hooks.consent?.(); calls.consent += 1; return state.consent; },
    project: async () => { await state.hooks.project?.(); }, budget: { read: async () => ({ state: state.budget, source: 'test' }) }, notify: (_s, n) => { calls.notices.push(n); }
  };
  return { ports, calls, state };
}
let dir = '';
let f: Fake;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mixed-runtime-')); initDurableStore(dir); resetMixedRuntimeForTests(); f = fake(); configureMixedRuntime(f.ports); });
afterEach(async () => { resetMixedRuntimeForTests(); resetDurableForTests(); await fs.rm(dir, { recursive: true, force: true }); });
const plan = async (...engines: string[]) => { await setMixedPlan('s1', engines.map(e => id(e))); await authorizeMixedPlan('s1', 'ceo', 3_600_000); };
const noEffects = () => { expect(f.calls.create).toBe(0); expect(f.calls.send).toBe(0); };

describe('Mixed runtime', () => {
  it('1 grant missing, revoked, expired or voided by a plan edit: create=0 send=0', async () => {
    await setMixedPlan('s1', [id('chatgpt'), id('codex')]);
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'not_authorized' });
    await authorizeMixedPlan('s1', 'ceo', 3_600_000); await revokeMixedPlan('s1');
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'revoked' });
    await authorizeMixedPlan('s1', 'ceo', -1);
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'not_authorized' });
    await authorizeMixedPlan('s1', 'ceo', 3_600_000);
    await setMixedPlan('s1', [id('chatgpt'), id('codex'), id('claude')]); // edit voids the grant
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'not_authorized' });
    noEffects();
  });
  it('2 consent denied: create=0 send=0 and the journal records the refusal', async () => {
    await plan('chatgpt', 'codex'); f.state.consent = false;
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'consent_denied' });
    noEffects();
    expect((await mixedJournal('s1'))!.transitions.at(-1)).toMatchObject({ phase: 'aborted', error: 'consent_denied' });
  });
  it('3 a turn/tool/approval opening while a step awaits blocks create and send', async () => {
    for (const hook of ['available', 'brief', 'consent'] as const) {
      f.state.busy = null; f.state.hooks = { [hook]: () => { f.state.busy = 'tool running'; } };
      await plan('chatgpt', 'codex');
      expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'busy' });
      noEffects(); resetMixedRuntimeForTests(); configureMixedRuntime(f.ports);
    }
    f.state.busy = null; f.state.hooks = { create: () => { f.state.busy = 'approval pending'; } };
    await plan('chatgpt', 'codex');
    const r = await switchMixedSegment('s1', { trigger: 'manual' });
    expect(r).toMatchObject({ ok: false, code: 'busy' }); expect(f.calls.send).toBe(0);
    expect((await mixedJournal('s1'))!.activeSegmentId).toBe((await mixedJournal('s1'))!.segments[0]!.segmentId);
  });
  it('4 revocation during each await leaves no later effect', async () => {
    for (const hook of ['available', 'brief', 'consent'] as const) {
      f.state.hooks = { [hook]: () => revokeMixedPlan('s1') };
      await plan('chatgpt', 'codex');
      expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'revoked' });
      noEffects(); resetMixedRuntimeForTests(); configureMixedRuntime(f.ports);
    }
    f.state.hooks = { create: () => revokeMixedPlan('s1') };
    await plan('chatgpt', 'codex');
    expect((await switchMixedSegment('s1', { trigger: 'manual' })).ok).toBe(false);
    expect(f.calls.send).toBe(0);
    resetMixedRuntimeForTests(); configureMixedRuntime(f.ports);
    f.state.hooks = { send: undefined }; f.calls.create = 0;
    await plan('chatgpt', 'codex');
    const base = f.ports.send; f.ports.send = async (...a) => { await revokeMixedPlan('s1'); return base(...a); };
    // revocation between commit and dispatch: held, not sent
    f.ports.send = base; f.state.hooks = {};
    const original = f.ports.project; f.ports.project = async j => { await revokeMixedPlan(j.sessionId); return original(j); };
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'held' });
    expect(f.calls.send).toBe(0);
  });
  it('5 create accepted but uncertain: exactly one create, then held; no second create', async () => {
    await plan('chatgpt', 'codex'); f.state.createThrows = 'timeout';
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'held' });
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'held' });
    expect(f.calls.create).toBe(1); expect(f.calls.send).toBe(0);
  });
  it('5b create that provably did not happen is aborted and may be retried', async () => {
    await plan('chatgpt', 'codex'); f.ports.create = async () => { f.calls.create += 1; throw new Error('refused'); };
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'no_target' });
    expect((await mixedJournal('s1'))!.transitions.at(-1)!.phase).toBe('aborted');
  });
  it('6 a child that is not the reserved one is refused before any send', async () => {
    await plan('chatgpt', 'codex'); f.state.mismatch = true;
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'ambiguous' });
    expect(f.calls.send).toBe(0); expect((await mixedJournal('s1'))!.transitions.at(-1)!.error).toBe('child_mismatch');
  });
  it('7 crash in any phase leaves one active segment and never sends', async () => {
    for (const phase of ['prepared', 'consented', 'boundary-ok', 'target-created', 'committed', 'dispatching'] as const) {
      resetMixedRuntimeForTests(); configureMixedRuntime(f.ports); f.calls.send = 0; f.state.existing.clear(); f.state.delivered = false;
      await plan('chatgpt', 'codex');
      const j = (await mixedJournal('s1'))!;
      const crashed = { ...j, transitions: [{ transitionId: 'tx', from: j.segments[0]!.segmentId, to: j.segments[1]!.segmentId, trigger: 'manual' as const, reason: 'manual', phase, briefDigest: 'a'.repeat(64), identityHash: j.segments[1]!.identityHash, skipped: [], reservedSessionId: 'cosapi-tx', error: null, at: 1 }] };
      const { writeDurableNow } = await import('../src/main/durable.js');
      await writeDurableNow('marks-mixed-runtime', { s1: { ...crashed, rev: j.rev } }); resetMixedRuntimeForTests(); configureMixedRuntime(f.ports);
      await recoverMixedRuntime();
      expect(f.calls.send).toBe(0); expect(f.calls.create).toBe(0);
      const after = (await mixedJournal('s1'))!;
      expect(after.segments.filter(s => s.state === 'active')).toHaveLength(1);
      expect(['aborted', 'held']).toContain(after.transitions[0]!.phase);
    }
  });
  it('8 restart with delivery proven finishes the transition; the ambiguous one stays held until the person decides', async () => {
    await plan('chatgpt', 'codex'); f.state.sendThrows = 'socket closed';
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'ambiguous' });
    expect(f.calls.send).toBe(1);
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'held' });
    expect(f.calls.send).toBe(1);
    expect((await mixedRuntimeView('s1'))!.held).not.toBeNull();
    await resolveHeldTransition('s1', 'delivered');
    expect((await mixedRuntimeView('s1'))!.held).toBeNull();
    const j = (await mixedJournal('s1'))!; expect(j.segments.find(s => s.segmentId === j.activeSegmentId)!.identity.engine).toBe('codex');
  });
  it('8b abandoning a held transition returns to the source without sending', async () => {
    await plan('chatgpt', 'codex'); f.state.sendThrows = 'x'; await switchMixedSegment('s1', { trigger: 'manual' });
    const j = await resolveHeldTransition('s1', 'abandon');
    expect(j.segments.find(s => s.segmentId === j.activeSegmentId)!.identity.engine).toBe('chatgpt'); expect(f.calls.send).toBe(1);
  });
  it('9 recovery of a delivered transition completes without a new send', async () => {
    await plan('chatgpt', 'codex'); f.state.sendThrows = 'socket closed'; await switchMixedSegment('s1', { trigger: 'manual' });
    const { writeDurableNow } = await import('../src/main/durable.js');
    const j = (await mixedJournal('s1'))!;
    await writeDurableNow('marks-mixed-runtime', { s1: { ...j, transitions: j.transitions.map(t => ({ ...t, phase: 'dispatching' as const })) } });
    resetMixedRuntimeForTests(); configureMixedRuntime(f.ports); f.state.delivered = true; await recoverMixedRuntime();
    expect((await mixedJournal('s1'))!.transitions[0]!.phase).toBe('dispatched'); expect(f.calls.send).toBe(1);
  });
  it('9b delivered "unknown" stays held (no ACK, no replay)', async () => {
    await plan('chatgpt', 'codex'); f.state.sendThrows = 'x'; await switchMixedSegment('s1', { trigger: 'manual' });
    resetMixedRuntimeForTests(); configureMixedRuntime(f.ports); f.state.delivered = 'unknown'; await recoverMixedRuntime();
    expect((await mixedJournal('s1'))!.transitions[0]!.phase).toBe('held');
  });
  it('10 two concurrent switches on one chat create once', async () => {
    await plan('chatgpt', 'codex', 'claude');
    const [a, b] = await Promise.all([switchMixedSegment('s1', { trigger: 'manual' }), switchMixedSegment('s1', { trigger: 'manual' })]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1); expect(f.calls.create).toBe(1); expect(f.calls.send).toBe(1);
  });
  it.each(['codex', 'claude', 'opencode', 'cliproxy'])('11 web -> %s -> web: one active segment, brief sent once each way, consent renewed', async engine => {
    await plan('chatgpt', engine);
    const out = await switchMixedSegment('s1', { trigger: 'manual' });
    expect(out.ok).toBe(true);
    let j = (await mixedJournal('s1'))!;
    expect(j.segments.filter(s => s.state === 'active')).toHaveLength(1); expect(j.segments[1]!.physicalSessionId).toMatch(/^cosapi-/);
    const back = await switchMixedSegment('s1', { trigger: 'return', targetIndex: 0 });
    expect(back.ok).toBe(true);
    j = (await mixedJournal('s1'))!;
    expect(j.activeSegmentId).toBe(j.segments[0]!.segmentId); expect(j.segments[1]!.state).toBe('returned');
    expect(f.calls.consent).toBe(2); expect(f.calls.send).toBe(2); expect(f.calls.create).toBe(1);
  });
  it('11b CLI -> CLI skips unavailable, unauthorised and budget-exhausted engines and reports why', async () => {
    await plan('codex', 'claude', 'opencode', 'cliproxy');
    f.state.unavailable.set('claude', 'not_signed_in');
    const r = await switchMixedSegment('s1', { trigger: 'failover', unavailable: 'engine_unavailable' });
    expect(r.ok).toBe(true);
    const j = (await mixedJournal('s1'))!;
    expect(j.segments.find(s => s.segmentId === j.activeSegmentId)!.identity.engine).toBe('opencode');
    expect(j.transitions.at(-1)!.skipped).toEqual([{ segmentId: j.segments[1]!.segmentId, reason: 'not_signed_in' }]);
  });
  it('11c an exhausted or unknown budget blocks the target; the markscode-style unknown never gets work', async () => {
    await plan('codex', 'claude'); f.state.budget = 'unknown';
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'no_target' });
    f.state.budget = 'exhausted';
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'no_target' });
    noEffects();
  });
  it('12 the consented digest equals the brief that is sent', async () => {
    await plan('chatgpt', 'codex');
    let seen = ''; const base = f.ports.consent; f.ports.consent = async p => { seen = p.brief; return base(p); };
    await switchMixedSegment('s1', { trigger: 'manual' });
    expect(f.calls.sent).toEqual([seen]);
    const j = (await mixedJournal('s1'))!; const { createHash } = await import('node:crypto');
    expect(j.transitions[0]!.briefDigest).toBe(createHash('sha256').update(seen).digest('hex'));
  });
  it('12b keeps explicit consent once per unchanged plan, source, destination and exact payload', async () => {
    await plan('chatgpt', 'codex');
    expect((await switchMixedSegment('s1', { trigger: 'manual' })).ok).toBe(true);
    expect(f.calls.consent).toBe(1);
    expect((await switchMixedSegment('s1', { trigger: 'return', targetIndex: 0 })).ok).toBe(true);
    expect((await switchMixedSegment('s1', { trigger: 'manual', targetIndex: 1 })).ok).toBe(true);
    expect(f.calls.consent).toBe(2); // The original destination's exact preview was already approved.
    const journal = (await mixedJournal('s1'))!;
    expect(journal.grant?.consents).toHaveLength(2);
    expect(journal.grant?.consents?.[0]?.briefDigest).toMatch(/^[a-f0-9]{64}$/);
  });
  it('12c asks again after payload changes and never caches a denied preview', async () => {
    await plan('chatgpt', 'codex');
    f.state.consent = false;
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'consent_denied' });
    f.state.consent = true;
    expect((await switchMixedSegment('s1', { trigger: 'manual' })).ok).toBe(true);
    expect(f.calls.consent).toBe(2);
    expect((await switchMixedSegment('s1', { trigger: 'return', targetIndex: 0 })).ok).toBe(true);
    f.state.brief = 'CHANGED: newly added private user content';
    expect((await switchMixedSegment('s1', { trigger: 'manual', targetIndex: 1 })).ok).toBe(true);
    expect(f.calls.consent).toBe(4);
  });
  it('12d refuses dispatch if a new busy operation or unknown budget arises during projection', async () => {
    for (const reason of ['busy', 'budget'] as const) {
      await plan('chatgpt', 'codex');
      f.state.hooks.project = () => { if (reason === 'busy') f.state.busy = 'new tool'; else f.state.budget = 'unknown'; };
      const result = await switchMixedSegment('s1', { trigger: 'manual' });
      expect(result.ok).toBe(false);
      expect(f.calls.send).toBe(0);
      expect((await mixedJournal('s1'))!.transitions.at(-1)?.phase).toBe('held');
      f.state.hooks.project = undefined; f.state.busy = null; f.state.budget = 'ok';
      resetMixedRuntimeForTests(); configureMixedRuntime(f.ports);
    }
  });
  it.each<MixedUnavailableReason>(['rate_limited', 'quota', 'unknown'])('13 failover on %s is refused: no create, no send, no fallback', async reason => {
    await plan('codex', 'claude');
    expect(await switchMixedSegment('s1', { trigger: 'failover', unavailable: reason })).toMatchObject({ ok: false, code: 'ambiguous' });
    noEffects();
  });
  it('13b proven unavailability (network) does fail over', async () => {
    await plan('codex', 'claude');
    expect((await switchMixedSegment('s1', { trigger: 'failover', unavailable: 'network' })).ok).toBe(true);
  });
  it('14 a crash after the send before the commit does not create or send another destination', async () => {
    await plan('chatgpt', 'codex');
    await switchMixedSegment('s1', { trigger: 'manual' });
    const before = { create: f.calls.create, send: f.calls.send };
    const { writeDurableNow } = await import('../src/main/durable.js');
    const j = (await mixedJournal('s1'))!;
    await writeDurableNow('marks-mixed-runtime', { s1: { ...j, transitions: j.transitions.map(t => ({ ...t, phase: 'target-created' as const })) } });
    resetMixedRuntimeForTests(); configureMixedRuntime(f.ports); f.state.delivered = true; await recoverMixedRuntime();
    expect(f.calls).toMatchObject(before);
  });
  it('compact & resume / account migration owning the chat blocks the switch, in both directions of the guard', async () => {
    await plan('chatgpt', 'codex'); f.state.continuation = true;
    expect(await switchMixedSegment('s1', { trigger: 'manual' })).toMatchObject({ ok: false, code: 'continuation_open' });
    noEffects();
  });
  it('publishes ownership to Compact & Resume / account migration while a switch runs or is held', async () => {
    await plan('chatgpt', 'codex');
    let during = false; f.state.hooks = { brief: () => { during = mixedTransitionOpen('s1'); } };
    f.state.sendThrows = 'x'; await switchMixedSegment('s1', { trigger: 'manual' });
    expect(during).toBe(true); expect(mixedTransitionOpen('s1')).toBe(true); // held
    await resolveHeldTransition('s1', 'delivered'); expect(mixedTransitionOpen('s1')).toBe(false);
  });
  it('a result notice and the view name the engines after a switch', async () => {
    await plan('chatgpt', 'codex'); await switchMixedSegment('s1', { trigger: 'manual', reason: 'manual' });
    expect(f.calls.notices[0]).toMatch(/chatgpt → codex/);
    expect(await mixedRuntimeView('s1')).toMatchObject({ activeEngine: 'codex', authorized: true, held: null });
  });
  it('projects one sidebar row for one logical chat even with a CLI physical segment', async () => {
    await plan('chatgpt', 'codex');
    await switchMixedSegment('s1', { trigger: 'manual' });
    const journal = (await mixedJournal('s1'))!;
    const physical = journal.segments[1]!.physicalSessionId!;
    const { projectMixedSidebar } = await import('../src/main/mixed-mode/runtime.js');
    const rows = await projectMixedSidebar([
      { id: 's1', title: 'Logical work', engine: undefined },
      { id: physical, title: 'Physical CLI child', engine: 'codex' as const },
      { id: 'unrelated', title: 'Other chat', engine: undefined }
    ]);
    expect(rows.map(row => row.id)).toEqual(['s1', 'unrelated']);
    expect(rows[0]).toMatchObject({ engine: 'codex', mixedEngine: 'codex' });
  });
  it('only automatically fails over on a verified failed active CLI turn and proven engine unavailability', async () => {
    await plan('codex', 'claude');
    const { considerMixedEngineFailure } = await import('../src/main/mixed-mode/runtime.js');
    expect(await considerMixedEngineFailure('s1', 'completed')).toBe(false);
    expect(await considerMixedEngineFailure('wrong-session', 'failed')).toBe(false);
    expect(await considerMixedEngineFailure('s1', 'failed')).toBe(false);
    f.state.unavailable.set('codex', 'quota');
    expect(await considerMixedEngineFailure('s1', 'failed')).toBe(false);
    f.state.unavailable.set('codex', 'unknown');
    expect(await considerMixedEngineFailure('s1', 'failed')).toBe(false);
    noEffects();
    f.state.unavailable.set('codex', 'engine_unavailable');
    expect(await considerMixedEngineFailure('s1', 'failed')).toBe(true);
    expect(f.calls.send).toBe(1);
    expect((await mixedRuntimeView('s1'))?.activeEngine).toBe('claude');
  });
});

describe('Mixed runtime IPC contract', () => {
  it('accepts the person-driven actions and never a renderer failover trigger', async () => {
    const { parseApiChatRequest } = await import('../src/main/api-chat/ipc.js');
    const sessionId = 'session-0001';
    for (const payload of [{ action: 'mixedRuntime' }, { action: 'mixedAuthorize' }, { action: 'mixedRevoke' }, { action: 'mixedSwitch', targetIndex: 0, trigger: 'return' }, { action: 'mixedResolve', resolution: 'abandon' }])
      expect(() => parseApiChatRequest({ ...payload, sessionId })).not.toThrow();
    expect(() => parseApiChatRequest({ action: 'mixedSwitch', sessionId, trigger: 'failover' })).toThrow();
    expect(() => parseApiChatRequest({ action: 'mixedSwitch', sessionId, unavailable: 'network' })).toThrow();
  });
});
