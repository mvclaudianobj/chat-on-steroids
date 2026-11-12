import { beforeEach, describe, expect, it, vi } from 'vitest';

const fixed = '436fdcf5-452f-4992-b5dd-9ff23b2a9871';
const coo = '2748c67f-486c-41a9-ac9f-ae43e61cf291';
const testData = vi.hoisted(() => ({
  userData: '' as string,
  saved: null as unknown,
  input: [] as Array<Record<string, any>>,
  calls: [] as Array<Record<string, any>>,
  cancelled: [] as string[],
  raceCancelToSent: false,
  events: [] as Array<Record<string, any>>,
  busy: false,
  linked: true,
  archived: false,
  ended: false,
  currentProject: '' as string,
  lastTurnEndAt: null as number | null
  , companyReady: true,
  inputListener: null as null | (() => void)
}));
vi.mock('../src/main/durable.js', () => ({
  readDurable: vi.fn(async () => testData.saved),
  writeDurableNow: vi.fn(async (_name: string, value: unknown) => { testData.saved = JSON.parse(JSON.stringify(value)); })
}));
vi.mock('../src/main/company-store.js', () => ({
  companyStoreInitialized: () => testData.companyReady,
  getCompany: vi.fn(async () => ({ demo: false, company: { roleAssignments: {}, seats: [] }, chatBindings: testData.linked ? { 'marks-coo': coo } : {}, confirmedChatBindings: {} }))
}));
vi.mock('../src/shared/company.js', () => ({
  resolveCompanyRole: () => 'marks-coo',
  COMPANY_WORKERS_PREAMBLE: 'USE WORKERS\n'
}));
vi.mock('electron', () => ({ app: { getPath: () => testData.userData } }));
vi.mock('../src/main/company-project.js', () => ({ isCompanyProjectId: async (id: string) => id === '436fdcf5-452f-4992-b5dd-9ff23b2a9871' }));
vi.mock('../src/main/projects.js', () => ({
  getProject: async (id: string) => id === '436fdcf5-452f-4992-b5dd-9ff23b2a9871' ? { id } : null,
  listProjects: async () => [{ id: fixed, ungrouped: false }]
}));
vi.mock('../src/main/session/store.js', () => ({
  getSession: async () => ({ id: '2748c67f-486c-41a9-ac9f-ae43e61cf291', conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    projectId: testData.currentProject, archivedAt: testData.archived ? 12 : null, endedAt: testData.ended ? 99 : null,
    activeTurnId: testData.busy ? 'turn-1' : null, lastTurnEndAt: testData.lastTurnEndAt }),
  readRecentEvents: async () => testData.events
}));
vi.mock('../src/main/session/recorder.js', () => ({ onSessionChange: () => () => undefined }));
vi.mock('../src/main/session/input.js', () => ({
  onInputChange: (fn: () => void) => { testData.inputListener = fn; return () => { testData.inputListener = null; }; },
  listInputs: async () => [...testData.input],
  deliveryProof: (row: Record<string, any>) => row.deliveredAt !== undefined ? 'sent' :
    row.state === 'cancelled' && row.sendAuthorizedAt === undefined && row.offeredAt === undefined ? 'not_sent' :
    row.state === 'queued' ? 'pending' :
    row.state === 'browser' && row.sendAuthorizedAt === undefined && (row.requiresAuthorization || row.offeredAt === undefined) ? 'pending' :
    row.state === 'failed' && row.sendAuthorizedAt === undefined ? 'not_sent' : 'unconfirmed',
  cancelInput: async (id: string) => {
    testData.cancelled.push(id);
    const row = testData.input.find(input => input.id === id);
    if (row && testData.raceCancelToSent) {
      row.state = 'sent'; row.deliveredAt = Date.now(); return false;
    }
    if (!row || row.state === 'sent') return false;
    row.state = 'cancelled'; return true;
  },
  enqueueInput: async (args: Record<string, any>) => {
    testData.calls.push(args);
    const saved = { ...args, state: 'queued', deliveredAt: undefined };
    testData.input.push(saved);
    return saved;
  }
}));
vi.mock('../src/shared/session-activity.js', () => ({ sessionWorkingAt: () => testData.busy }));
vi.mock('../src/main/markspanel-auth.js', () => ({ markspanelAccessBlocked: () => false }));
vi.mock('../src/main/logger.js', () => ({ logInfo: () => undefined, logWarn: () => undefined }));

import { configureProjectTaskPool, disableProjectTaskPool, getProjectTaskPoolState, tickProjectTaskPool,
  startProjectTaskPoolRuntime, stopProjectTaskPoolRuntime } from '../src/main/project-task-pool-loop.js';

describe('Company project task pool loop', () => {
  const start = 1_795_000_000_000;
  beforeEach(() => {
    testData.saved = null; testData.input = []; testData.calls = []; testData.cancelled = []; testData.events = [];
    testData.raceCancelToSent = false;
    testData.busy = false; testData.linked = true; testData.archived = false; testData.ended = false;
    testData.companyReady = true; testData.inputListener = null;
    testData.currentProject = fixed; testData.lastTurnEndAt = null;
  });
  it('sends the guardian prompt without extra text when no CEO file exists', async () => {
    testData.userData = '/nonexistent-pool-extra';
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    expect(testData.calls[0]?.text).toContain('atribua a tarefa agora');
    expect(testData.calls[0]?.text).toContain('nada ativo e nada pendente');
    expect(testData.calls[0]?.text).not.toContain('Orientação adicional');
  });
  it('appends a bounded, control-free CEO text after the guardian prompt', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    testData.userData = mkdtempSync(join(tmpdir(), 'pool-extra-'));
    try {
      mkdirSync(join(testData.userData, 'state'));
      writeFileSync(join(testData.userData, 'state', 'project-task-pool-extra.txt'), 'Priorize o backup.\u0000' + 'x'.repeat(2000));
      await configureProjectTaskPool(fixed, 5, start);
      await tickProjectTaskPool(start + 300_000);
      const text = String(testData.calls[0]?.text ?? '');
      expect(text).toContain('Orientação adicional do CEO');
      expect(text).toContain('Priorize o backup.');
      expect(text.length).toBeLessThan(2200);
      expect(text).not.toContain('\u0000');
    } finally { rmSync(testData.userData, { recursive: true, force: true }); testData.userData = ''; }
  });
  it('accepts a CEO-linked COO chat whose browser tab is closed', async () => {
    testData.ended = true;
    await expect(configureProjectTaskPool(fixed, 5, start)).resolves.toMatchObject({ enabled: true });
  });
  it('arms when a new task was delivered and disables manually', async () => {
    await disableProjectTaskPool(fixed, start);
    testData.input.push({ id: '11111111-2222-4333-8444-555555555555', sessionId: coo, state: 'sent', text: 'Do the real work', deliveredAt: start + 1 });
    await tickProjectTaskPool(start + 2);
    expect((await getProjectTaskPoolState(fixed)).enabled).toBe(true);
    expect((await disableProjectTaskPool(fixed)).enabled).toBe(false);
  });
  it('skips busy chats and coalesces all due checks into one pending input', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    testData.busy = true;
    await tickProjectTaskPool(start + 300_000);
    expect(testData.calls).toHaveLength(0);
    testData.busy = false;
    await tickProjectTaskPool(start + 600_000);
    await tickProjectTaskPool(start + 900_000);
    expect(testData.calls).toHaveLength(1);
    expect(testData.calls[0]?.text).toContain('USE WORKERS');
    expect((await getProjectTaskPoolState(fixed)).inFlight).toBe(true);
  });
  it('reports the exact active-turn reason and never bypasses a live turn', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    testData.busy = true;
    await tickProjectTaskPool(start + 300_000);
    expect((await getProjectTaskPoolState(fixed))).toMatchObject({
      enabled: true, waitReason: 'active-turn', waitSince: start + 300_000
    });
    expect(testData.calls).toHaveLength(0);
  });
  it('reports a fresh queued input with its age, but ignores a stale never-delivered queue row', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    testData.input.push({ id: '11111111-2222-4333-8444-555555555555', sessionId: coo,
      state: 'queued', owner: null, dueAt: start + 200_000, createdAt: start + 200_000, text: 'Recent user task' });
    await tickProjectTaskPool(start + 300_000);
    expect((await getProjectTaskPoolState(fixed))).toMatchObject({ waitReason: 'queued-input', waitSince: start + 200_000 });
    expect((await getProjectTaskPoolState(fixed)).waitDetail).toContain('ageMinutes=1');
    testData.input[0]!.createdAt = start;
    testData.input[0]!.dueAt = start;
    await tickProjectTaskPool(start + 1_200_000);
    expect(testData.calls).toHaveLength(1);
    expect((await getProjectTaskPoolState(fixed))).toMatchObject({ inFlight: true, waitReason: null });
  });
  it('does not ignore a fresh queued input or an active turn even when the queue is old', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    testData.input.push({ id: '11111111-2222-4333-8444-555555555555', sessionId: coo,
      state: 'queued', createdAt: start, text: 'Old user task' });
    testData.busy = true;
    await tickProjectTaskPool(start + 1_200_000);
    expect(testData.calls).toHaveLength(0);
    expect((await getProjectTaskPoolState(fixed)).waitReason).toBe('active-turn');
  });
  it.each([
    ['claimed queue', { owner: 'page:1' }],
    ['offered queue', { offeredAt: start + 1 }],
    ['authorized queue', { sendAuthorizedAt: start + 1 }],
    ['future due', { dueAt: start + 1_300_000 }],
    ['active page hold', { pageHold: { reason: 'still-answering', at: start + 1_190_000 } }],
    ['open slot hold', { slotHold: { at: start + 1_190_000, open: true } }],
    ['recent closed hold', { slotHold: { at: start + 1_190_000, open: false } }],
    ['recent send check', { sendCheck: { attempt: 1, nextAt: start + 1_190_000, reason: 'wait', answered: true } }],
    ['recovery', { recovery: { kind: 'continue' } }],
    ['finish owner', { finishOwner: { turnId: 'x' } }],
    ['control queue', { controlQueued: true }]
  ])('keeps %s as a real blocker even if created over fifteen minutes ago', async (_label, extra) => {
    await configureProjectTaskPool(fixed, 5, start);
    testData.input.push({ id: '11111111-2222-4333-8444-555555555555', sessionId: coo,
      state: 'queued', owner: null, dueAt: start, createdAt: start, text: 'User task', ...extra });
    await tickProjectTaskPool(start + 1_200_000);
    expect(testData.calls).toHaveLength(0);
    expect((await getProjectTaskPoolState(fixed)).waitReason).toBe('queued-input');
  });
  it.each(['browser', 'tool'])('never bypasses an aged %s delivery claim', async state => {
    await configureProjectTaskPool(fixed, 5, start);
    testData.input.push({ id: '11111111-2222-4333-8444-555555555555', sessionId: coo,
      state, owner: 'page:1', dueAt: start, createdAt: start, text: 'Claimed task' });
    await tickProjectTaskPool(start + 1_200_000);
    expect(testData.calls).toHaveLength(0);
    expect((await getProjectTaskPoolState(fixed)).waitReason).toBe('queued-input');
  });
  it('silently defers startup until Company storage is initialized', async () => {
    testData.companyReady = false;
    startProjectTaskPoolRuntime();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(testData.saved).toBeNull();
    expect(testData.inputListener).toBeTypeOf('function');
    testData.companyReady = true;
    testData.inputListener?.();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(testData.saved).not.toBeNull();
    stopProjectTaskPoolRuntime();
  });
  it('auto-disarms only after a completed empty-pool reply', async () => {
    await configureProjectTaskPool(fixed, 10, start);
    await tickProjectTaskPool(start + 600_000);
    const queued = testData.input.find(row => row.id === testData.calls[0]?.id)!;
    queued.state = 'sent'; queued.deliveredAt = start + 600_001;
    testData.lastTurnEndAt = start + 600_004;
    testData.events = [
      { kind: 'user_message', inputId: queued.id, inputDelivery: 'confirmed', turnId: 'same-turn', time: start + 600_001, message: { text: queued.text } },
      { kind: 'assistant_message', final: true, turnId: 'same-turn', time: start + 600_002, message: { text: 'nada ativo e nada pendente' } },
      { kind: 'turn_end', outcome: 'completed', turnId: 'same-turn', time: start + 600_003 }
    ];
    await tickProjectTaskPool(start + 600_010);
    expect((await getProjectTaskPoolState(fixed)).enabled).toBe(false);
  });
  it('persists the next trigger and blocks archived or unlinked owners', async () => {
    await configureProjectTaskPool(fixed, 10, start);
    const original = structuredClone(testData.saved);
    expect((await getProjectTaskPoolState(fixed)).nextCheckAt).toBe(start + 600_000);
    expect(testData.saved).toEqual(original);
    testData.archived = true;
    await tickProjectTaskPool(start + 600_000);
    expect(testData.calls).toHaveLength(0);
    expect((await getProjectTaskPoolState(fixed)).enabled).toBe(false);
    testData.archived = false;
    testData.linked = false;
    await expect(configureProjectTaskPool(fixed, 5, start + 1)).rejects.toThrow('Confirm and link');
  });
  it('restores the persisted interval after a module restart without sending immediately', async () => {
    await configureProjectTaskPool(fixed, 10, start);
    const persisted = structuredClone(testData.saved);
    vi.resetModules();
    const restored = await import('../src/main/project-task-pool-loop.js');
    expect(await restored.getProjectTaskPoolState(fixed)).toMatchObject({
      enabled: true, intervalMinutes: 10, nextCheckAt: start + 600_000
    });
    expect(testData.saved).toEqual(persisted);
    expect(testData.calls).toHaveLength(0);
  });
  it('keeps a single reservation across repeated due checks and does not accept an unrelated final', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    const queued = testData.input[0]!;
    queued.state = 'sent'; queued.deliveredAt = start + 300_001;
    testData.lastTurnEndAt = start + 300_005;
    testData.events = [
      { kind: 'assistant_message', final: true, turnId: 'other', time: start + 300_003, message: { text: 'nada ativo e nada pendente' } },
      { kind: 'turn_end', outcome: 'completed', turnId: 'different', time: start + 300_004 }
    ];
    await tickProjectTaskPool(start + 600_000);
    await tickProjectTaskPool(start + 900_000);
    expect(testData.calls).toHaveLength(1);
    expect((await getProjectTaskPoolState(fixed))).toMatchObject({ enabled: true, inFlight: true });
  });
  it('cancels a pending outbox check on manual disable and does not resend it', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    const pendingId = testData.calls[0]!.id;
    expect((await getProjectTaskPoolState(fixed)).inFlight).toBe(true);
    await disableProjectTaskPool(fixed, start + 300_001);
    expect(testData.cancelled).toContain(pendingId);
    expect(testData.input[0]?.state).toBe('cancelled');
    expect((await getProjectTaskPoolState(fixed))).toMatchObject({ enabled: false, inFlight: false, nextCheckAt: null });
    await tickProjectTaskPool(start + 900_000);
    expect(testData.calls).toHaveLength(1);
  });
  it('expires an orphaned reservation with no outbox receipt and schedules a later retry', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    testData.input = []; // Restart after durable reservation, before enqueue could publish its row.
    await tickProjectTaskPool(start + 300_000 + 29 * 60_000);
    expect((await getProjectTaskPoolState(fixed)).inFlight).toBe(true);
    await tickProjectTaskPool(start + 300_000 + 31 * 60_000);
    const status = await getProjectTaskPoolState(fixed);
    expect(status.inFlight).toBe(false);
    expect(status.nextCheckAt).toBe(start + 300_000 + 36 * 60_000);
    expect(testData.calls).toHaveLength(1);
  });
  it('does not retry when a queued check becomes sent during its cancellation', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    expect(testData.calls).toHaveLength(1);
    testData.raceCancelToSent = true;
    await tickProjectTaskPool(start + 300_000 + 31 * 60_000);
    expect(testData.cancelled).toContain(testData.calls[0]!.id);
    expect(testData.input[0]!.state).toBe('sent');
    expect(await getProjectTaskPoolState(fixed)).toMatchObject({ enabled: false, inFlight: false, nextCheckAt: null });
    await tickProjectTaskPool(start + 300_000 + 60 * 60_000);
    expect(testData.calls).toHaveLength(1);
  });
  it('retains exact pending ownership and cancels on COO chat replacement', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    const oldId = testData.input[0]!.id;
    testData.linked = false;
    await tickProjectTaskPool(start + 300_005);
    expect(testData.cancelled).toContain(oldId);
    expect((await getProjectTaskPoolState(fixed)).enabled).toBe(false);
    expect((await getProjectTaskPoolState(fixed)).inFlight).toBe(false);
  });
  it('does not disarm for another turn even when its reply is exactly the empty-pool sentence', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    const pending = testData.input[0]!;
    pending.state = 'sent'; pending.deliveredAt = start + 300_001;
    testData.lastTurnEndAt = start + 300_004;
    testData.events = [
      { kind: 'user_message', inputId: pending.id, inputDelivery: 'confirmed', turnId: 'owned-turn', time: start + 300_001 },
      { kind: 'assistant_message', final: true, turnId: 'other-turn', time: start + 300_002, message: { text: 'nada ativo e nada pendente' } },
      { kind: 'turn_end', outcome: 'completed', turnId: 'other-turn', time: start + 300_003 }
    ];
    await tickProjectTaskPool(start + 300_010);
    expect((await getProjectTaskPoolState(fixed))).toMatchObject({ enabled: true, inFlight: true });
    // An unrelated message that claims the same answer text but no inputId is not evidence.
    testData.events = [
      { kind: 'user_message', inputId: 'someone-else', inputDelivery: 'confirmed', turnId: 'other-turn', time: start + 300_001 },
      { kind: 'assistant_message', final: true, turnId: 'other-turn', time: start + 300_002, message: { text: 'nada ativo e nada pendente' } },
      { kind: 'turn_end', outcome: 'completed', turnId: 'other-turn', time: start + 300_003 }
    ];
    await tickProjectTaskPool(start + 300_020);
    expect((await getProjectTaskPoolState(fixed)).enabled).toBe(true);
  });
  it('recovers pending reservation after a module restart without duplicate sending', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    const stateBefore = structuredClone(testData.saved);
    vi.resetModules();
    const restored = await import('../src/main/project-task-pool-loop.js');
    expect((await restored.getProjectTaskPoolState(fixed)).inFlight).toBe(true);
    await restored.tickProjectTaskPool(start + 300_010);
    expect(testData.calls).toHaveLength(1);
    expect(testData.saved).toEqual(stateBefore);
  });
  it('expires an unanswered confirmed send without queuing a second check', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    testData.input[0]!.state = 'sent';
    testData.input[0]!.deliveredAt = start + 300_001;
    await tickProjectTaskPool(start + 300_000 + 31 * 60_000);
    expect((await getProjectTaskPoolState(fixed))).toMatchObject({ enabled: true, inFlight: false, nextCheckAt: start + 300_000 + 36 * 60_000 });
    await tickProjectTaskPool(start + 300_000 + 31 * 60_000 + 1);
    expect(testData.calls).toHaveLength(1);
  });
  it('retires a delivered check whose turn ended without a provable answer instead of holding the loop forever', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    testData.input[0]!.state = 'sent';
    testData.input[0]!.deliveredAt = start + 300_001;
    testData.lastTurnEndAt = start + 400_000;
    testData.events = [{ kind: 'user_message', time: start + 360_000, turnId: 'compaction', message: { text: 'handoff' } }];
    await tickProjectTaskPool(start + 300_000 + 10 * 60_000);
    expect((await getProjectTaskPoolState(fixed)).inFlight).toBe(true);
    await tickProjectTaskPool(start + 300_000 + 31 * 60_000);
    expect((await getProjectTaskPoolState(fixed))).toMatchObject({ enabled: true, inFlight: false });
  });
  it('does not retry a possibly delivered browser message after its reservation expires', async () => {
    await configureProjectTaskPool(fixed, 5, start);
    await tickProjectTaskPool(start + 300_000);
    testData.input[0]!.state = 'browser';
    testData.input[0]!.owner = 'page:1';
    testData.input[0]!.sendAuthorizedAt = start + 300_001;
    await tickProjectTaskPool(start + 300_000 + 31 * 60_000);
    expect(testData.cancelled).toContain(testData.calls[0]!.id);
    expect((await getProjectTaskPoolState(fixed))).toMatchObject({ enabled: false, inFlight: false, nextCheckAt: null });
    await tickProjectTaskPool(start + 300_000 + 60 * 60_000);
    expect(testData.calls).toHaveLength(1);
  });
});
