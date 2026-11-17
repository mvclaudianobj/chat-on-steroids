import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const durable = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../src/main/durable.js', () => ({
  readDurable: async () => durable.value,
  writeDurableNow: async (_name: string, value: unknown) => { durable.value = structuredClone(value); },
  writeDurableSoon: (_name: string, value: unknown) => { durable.value = structuredClone(value); }
}));
const logged = vi.hoisted(() => [] as string[]);
vi.mock('../src/main/logger.js', () => ({ logInfo: (line: string) => { logged.push(line); }, logWarn: (line: string) => { logged.push(line); } }));

const migration = await import('../src/main/session/account-migration.js');
const shared = await import('../src/shared/account-migration.js');
const { getCompany, initCompanyStore, mutateCompany, resetCompanyStoreForTests } = await import('../src/main/company-store.js');
const { createSession, initSessionStore, resetSessionStoreForTests } = await import('../src/main/session/store.js');
import type { SessionSummary } from '../src/shared/session.js';
import type { ChatModelCatalog } from '../src/shared/chat-models.js';
import type { AccountMigrationCorrelation } from '../src/shared/account-migration.js';
import type { AccountMigrationContinuationRef } from '../src/main/session/account-migration.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const S = 'session-0001';

function harness(overrides: Partial<import('../src/main/session/account-migration.js').AccountMigrationHooks> = {}) {
  const session = {
    id: S, conversationId: A, title: 'marks3 — work', projectId: 'project-1',
    selectedModel: { conversationId: A, model: 'gpt-6-pro', reasoningEffort: 'pro', observedAt: 1 }
  } as unknown as SessionSummary;
  const state = {
    session, busy: false, open: null as AccountMigrationContinuationRef | null,
    catalog: { state: 'ready', requestedAt: null, observedAt: 1, models: [
      { id: 'gpt-6-thinking', label: 'GPT-6', efforts: ['medium', 'high'] },
      { id: 'gpt-5-6-thinking', label: 'GPT-5.6', efforts: ['low', 'medium', 'high'] }
    ] } as ChatModelCatalog,
    opened: [] as Array<{ from: string; brief: string; project: string | null; correlation: AccountMigrationCorrelation }>,
    notices: [] as string[], briefs: [] as boolean[], rebinds: [] as Array<[string, string, string]>
  };
  migration.configureAccountMigration({
    getSession: async id => (id === S ? state.session : null),
    findSession: async id => (id === state.session.conversationId || id === A ? state.session : null),
    busy: () => state.busy,
    continuationOpen: () => state.open,
    continuationForCorrelation: correlation => state.open && shared.sameAccountMigrationCorrelation(state.open.migrationCorrelation, correlation)
      ? state.open
      : null,
    role: () => 'automatic',
    catalog: () => state.catalog,
    brief: async (_summary, compact) => { state.briefs.push(compact); return `BRIEF ${'x'.repeat(50_000)}`; },
    open: async (_id, from, brief, project, correlation) => {
      state.opened.push({ from, brief, project, correlation });
      state.open = {
        token: `token-${state.opened.length}-abcdefghijklmnop`,
        sessionId: S,
        from,
        to: null,
        state: 'awaiting-chat',
        sourceSend: { state: 'sent', messageId: null },
        migrationCorrelation: correlation
      };
      return state.open.token;
    },
    notice: async (_id, _record, text) => { state.notices.push(text); },
    rebindSeats: async (sessionId, from, to) => { state.rebinds.push([sessionId, from, to]); return ['marks3']; },
    ...overrides
  });
  return state;
}

beforeEach(() => { durable.value = null; logged.length = 0; migration.resetAccountMigrationsForTests(); });
afterEach(() => { migration.resetAccountMigrationsForTests(); vi.useRealTimers(); });

describe('shared account migration helpers', () => {
  it('keeps an offered model and picks the closest one an account lacks, never failing', () => {
    const models = [
      { id: 'gpt-6-thinking', label: 'GPT-6', efforts: ['medium', 'high'] as const },
      { id: 'gpt-5-6-thinking', label: 'GPT-5.6', efforts: ['low', 'medium', 'high'] as const }
    ].map(row => ({ ...row, efforts: [...row.efforts] }));
    expect(shared.closestOfferedModel(models, { model: 'gpt-6-thinking', reasoningEffort: 'high' }))
      .toEqual({ model: 'gpt-6-thinking', reasoningEffort: 'high', changed: false });
    // Business → Plus: Pro is not offered; same generation wins, effort steps down to the highest offered.
    expect(shared.closestOfferedModel(models, { model: 'gpt-6-pro', reasoningEffort: 'pro' }))
      .toEqual({ model: 'gpt-6-thinking', reasoningEffort: 'high', changed: true });
    expect(shared.closestOfferedModel(models, { model: 'gpt-6-thinking', reasoningEffort: 'xhigh' }))
      .toEqual({ model: 'gpt-6-thinking', reasoningEffort: 'high', changed: true });
    // A newer generation than any offered: the nearest older one.
    expect(shared.closestOfferedModel(models, { model: 'gpt-7', reasoningEffort: null }).model).toBe('gpt-6-thinking');
    expect(shared.closestOfferedModel([], { model: 'gpt-6-pro', reasoningEffort: 'pro' }))
      .toEqual({ model: null, reasoningEffort: null, changed: true });
    expect(shared.closestOfferedModel(models, null)).toEqual({ model: null, reasoningEffort: null, changed: false });
  });

  it('shrinks a brief keeping its beginning and end', () => {
    const text = `HEAD${'m'.repeat(10_000)}TAIL`;
    const fitted = shared.fitBrief(text, 2_000);
    expect(fitted.shortened).toBe(true);
    expect(fitted.text.length).toBeLessThanOrEqual(2_000);
    expect(fitted.text.startsWith('HEAD')).toBe(true);
    expect(fitted.text.endsWith('TAIL')).toBe(true);
    expect(shared.fitBrief('short', 2_000)).toEqual({ text: 'short', shortened: false });
  });

  it('round-trips notices so the renderer can translate them', () => {
    const notice = { state: 'committed' as const, model: { from: 'gpt-6-pro · pro', to: null }, shortened: true };
    expect(shared.parseAccountMigrationNotice(shared.accountMigrationNoticeText(notice))).toEqual(notice);
    expect(shared.parseAccountMigrationNotice(shared.accountMigrationNoticeText({ state: 'failed', reason: 'no tab' })))
      .toEqual({ state: 'failed', reason: 'no tab' });
    expect(shared.parseAccountMigrationNotice('something else')).toBeNull();
  });

  it('does not collapse missing workspace identity into a shared personal-account fingerprint', () => {
    expect(migration.accountFingerprint(null)).toBeNull();
    expect(migration.accountFingerprint(undefined)).toBeNull();
    expect(migration.accountFingerprint('   ')).toBeNull();
  });
});

describe('principal_unknown fail-closed account migration', () => {
  it('ignores inaccessible historical chats which no longer own a session', async () => {
    const state = harness();
    state.session = { ...state.session, conversationId: B };
    expect(await migration.noteConversationInaccessible(A, { signal: 'not_found' })).toBe('ignored');
    expect(state.opened).toEqual([]);
  });

  it.each([
    ['personal 404', 'not_found', null],
    ['workspace 404', 'not_found', 'workspace-b'],
    ['personal 403', 'forbidden', null],
    ['workspace 403', 'forbidden', 'workspace-c']
  ])('persists blocked principal_unknown for %s before any brief or destination attempt', async (_label, signal, account) => {
    const state = harness();
    expect(await migration.noteConversationInaccessible(A, { signal, account })).toBe('waiting');
    const record = migration.accountMigrationRecords()[0]!;
    expect(record).toMatchObject({
      sessionId: S, from: A, state: 'blocked', principalStatus: 'unknown',
      error: 'principal_unknown', token: null, correlation: null,
      attempts: 0, manualReviewRequested: false
    });
    expect(JSON.stringify(durable.value)).toContain('principal_unknown');
    expect(JSON.stringify(durable.value)).not.toContain(account ?? 'never-this-value');
    expect(state.briefs).toEqual([]);
    expect(state.opened).toEqual([]);
    expect(state.rebinds).toEqual([]);
    expect(shared.parseAccountMigrationNotice(state.notices.at(-1)!))
      .toMatchObject({ state: 'blocked', reason: 'principal_unknown' });
  });

  it('keeps one blocked record under simultaneous and repeated notifications, with no duplicates', async () => {
    const state = harness();
    const results = await Promise.all([
      migration.noteConversationInaccessible(A, { signal: 'not_found' }),
      migration.noteConversationInaccessible(A, { signal: 'forbidden' })
    ]);
    expect(results.sort()).toEqual(['duplicate', 'waiting']);
    expect(await migration.noteConversationInaccessible(A, { signal: 'not_found' })).toBe('duplicate');
    expect(migration.accountMigrationRecords()).toHaveLength(1);
    expect(state.briefs).toEqual([]);
    expect(state.opened).toEqual([]);
  });

  it('records CEO Continue as manual review intent, never a principal grant or native send', async () => {
    const state = harness({ role: () => 'offer' });
    await migration.noteConversationInaccessible(A, { signal: 'not_found' });
    expect(await migration.migrateSessionAccountNow(S)).toBe('waiting');
    expect(await migration.migrateSessionAccountNow(S)).toBe('waiting');
    const record = migration.accountMigrationRecords()[0]!;
    expect(record).toMatchObject({ state: 'blocked', error: 'principal_unknown', manualReviewRequested: true, attempts: 0 });
    expect((durable.value as any).records[0].manualReviewRequested).toBe(true);
    expect(state.briefs).toEqual([]);
    expect(state.opened).toEqual([]);
    expect(state.rebinds).toEqual([]);
    expect(shared.parseAccountMigrationNotice(state.notices.at(-1)!)).toMatchObject({ state: 'blocked' });
  });

  it('refuses a source/destination switch during an asynchronous role lookup', async () => {
    let resolveRole!: (value: 'automatic') => void;
    const state = harness({ role: () => new Promise(resolve => { resolveRole = resolve; }) });
    const pending = migration.noteConversationInaccessible(A, { signal: 'not_found' });
    for (let tries = 0; tries < 10 && !resolveRole; tries++) await new Promise(resolve => setImmediate(resolve));
    state.session = { ...state.session, conversationId: B };
    resolveRole('automatic');
    await pending;
    expect(state.briefs).toEqual([]);
    expect(state.opened).toEqual([]);
    expect(state.rebinds).toEqual([]);
  });

  it('restores a blocked record after restart and never schedules a retry', async () => {
    vi.useFakeTimers();
    harness();
    await migration.noteConversationInaccessible(A, { signal: 'not_found' });
    const saved = structuredClone(durable.value);
    migration.resetAccountMigrationsForTests();
    durable.value = saved;
    const restored = harness();
    await migration.restoreAccountMigrations();
    expect(migration.accountMigrationRecords()[0]).toMatchObject({ state: 'blocked', token: null, error: 'principal_unknown' });
    await vi.advanceTimersByTimeAsync(migration.MIGRATION_WAIT_RETRY_MS * 4);
    expect(restored.briefs).toEqual([]);
    expect(restored.opened).toEqual([]);
    expect(await migration.migrateSessionAccountNow(S)).toBe('waiting');
    expect(restored.opened).toEqual([]);
  });

  it.each(['awaiting-summary', 'awaiting-chat', 'claimed', 'committing'] as const)(
    'restores a legacy %s WAL entry without consuming its token or rebind', async state => {
      const old = harness();
      await migration.noteConversationInaccessible(A, { signal: 'not_found' });
      const snapshot = structuredClone(durable.value) as any;
      const correlation = {
        migrationId: snapshot.records[0].id, owner: S, type: 'account-migration' as const,
        origin: A, target: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', epoch: 1
      };
      snapshot.records[0].state = 'migrating';
      snapshot.records[0].token = 'legacy-token-abcdefghijklmnop';
      snapshot.records[0].correlation = correlation;
      migration.resetAccountMigrationsForTests();
      durable.value = snapshot;
      const restored = harness();
      restored.open = {
        token: snapshot.records[0].token, sessionId: S, from: A, to: state === 'committing' ? B : null,
        state, sourceSend: { state: 'sent', messageId: null }, migrationCorrelation: correlation
      };
      await migration.restoreAccountMigrations();
      expect(migration.accountMigrationRecords()[0]).toMatchObject({
        state: 'blocked', token: snapshot.records[0].token,
        correlation, error: 'principal_unknown'
      });
      expect((durable.value as any).records[0].state).toBe('blocked');
      expect(await migration.noteSessionRebound(S, A, B)).toBe(false);
      expect(await migration.noteConversationInaccessible(A, { signal: 'not_found' })).toBe('duplicate');
      expect(restored.opened).toEqual([]);
      expect(old.opened).toEqual([]);
      expect(restored.rebinds).toEqual([]);
    }
  );

  it('does not treat a claimed legacy continuation as sufficient proof of commit', async () => {
    harness();
    await migration.noteConversationInaccessible(A, { signal: 'not_found' });
    const snapshot = structuredClone(durable.value) as any;
    snapshot.records[0].state = 'committed';
    snapshot.records[0].token = 'legacy-token-abcdefghijklmnop';
    snapshot.records[0].to = B;
    migration.resetAccountMigrationsForTests();
    durable.value = snapshot;
    const restored = harness();
    await migration.restoreAccountMigrations();
    expect(migration.accountMigrationRecords()[0]).toMatchObject({ state: 'blocked', error: 'principal_unknown' });
    expect(restored.rebinds).toEqual([]);
  });

  it('does not adopt an unrelated continuation when a migrating WAL record has no token', async () => {
    harness();
    await migration.noteConversationInaccessible(A, { signal: 'not_found', account: 'workspace-hint' });
    const saved = structuredClone(durable.value) as any;
    saved.records[0].state = 'migrating';
    saved.records[0].token = null;
    saved.records[0].correlation = {
      migrationId: saved.records[0].id, owner: S, type: 'account-migration', origin: A,
      target: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', epoch: 1
    };
    migration.resetAccountMigrationsForTests();
    durable.value = saved;
    const restored = harness();
    restored.open = {
      token: 'unrelated-continuation-token', sessionId: S, from: A, to: B,
      state: 'committed', sourceSend: { state: 'sent', messageId: 'unrelated-message' },
      migrationCorrelation: { ...saved.records[0].correlation, target: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }
    };
    await migration.restoreAccountMigrations();
    expect(migration.accountMigrationRecords()[0]).toMatchObject({
      state: 'blocked', token: null, error: 'principal_unknown', manualReviewRequested: false
    });
    expect(await migration.noteSessionRebound(S, A, B)).toBe(false);
    expect(restored.rebinds).toEqual([]);
    expect(restored.opened).toEqual([]);
    expect(shared.parseAccountMigrationNotice(restored.notices.at(-1)!)).toMatchObject({
      state: 'blocked', reason: 'principal_unknown'
    });
  });

  it('still leaves broker workers to their own prime', async () => {
    const worker = harness({ role: () => 'worker' });
    expect(await migration.noteConversationInaccessible(A, { signal: 'not_found' })).toBe('skipped');
    expect(worker.briefs).toEqual([]);
    expect(worker.opened).toEqual([]);
  });
});

describe('Company seat re-bind', () => {
  let home = '';
  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'account-migration-company-'));
    initCompanyStore(home);
    initSessionStore(home);
    await createSession({ reservedId: S, title: 'marks3 — [MIGRATE] source', conversationId: A });
    await createSession({ reservedId: 'session-0002', title: 'marks4 — [MIGRATE] separate',
      conversationId: '44444444-4444-4444-8444-444444444444' });
  });
  afterEach(async () => {
    resetCompanyStoreForTests(); resetSessionStoreForTests();
    await rm(home, { recursive: true, force: true });
  });

  it('moves only the CEO-confirmed seat of the migrated session and source, keeping the CEO confirmation', async () => {
    await mutateCompany('confirmChatBindings', { entries: [
      { seat: 'marks3', sessionId: S, conversationId: A },
      { seat: 'marks4', sessionId: 'session-0002', conversationId: '44444444-4444-4444-8444-444444444444' }
    ] });
    const before = (await getCompany()).confirmedChatBindings.marks3!;
    // Wrong source: nothing moves.
    await mutateCompany('accountMigrationRebind', { sessionId: S, from: '55555555-5555-4555-8555-555555555555', to: B });
    expect((await getCompany()).confirmedChatBindings.marks3!.conversationId).toBe(A);
    const after = await mutateCompany('accountMigrationRebind', { sessionId: S, from: A, to: B });
    expect(after.confirmedChatBindings.marks3).toEqual({ ...before, conversationId: B });
    expect(after.confirmedChatBindings.marks4!.conversationId).toBe('44444444-4444-4444-8444-444444444444');
    await expect(mutateCompany('accountMigrationRebind', { sessionId: 'session-0002', from: '44444444-4444-4444-8444-444444444444', to: B }))
      .rejects.toThrow(/several employees/);
  });
});
