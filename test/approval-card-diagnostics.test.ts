import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/main/notification-whatsapp-web.js', () => ({ sendWhatsAppWeb: vi.fn() }));
// This ring audits redacted card facts, not the OS keychain. Keep its unit
// harness independent of optional Linux dbus-next integration.
vi.mock('../src/main/linux-secret-service.js', () => ({
  secretServiceAvailable: vi.fn(async () => false)
}));
const store = vi.hoisted(() => ({ rows: null as unknown, lifecycle: null as unknown, failWrites: 0 }));
vi.mock('../src/main/durable.js', () => ({
  readDurable: vi.fn(async (key: string) => key === 'approval-approval-lifecycle' ? store.lifecycle : store.rows),
  writeDurableNow: vi.fn(async (key: string, rows) => {
    if (store.failWrites > 0) { store.failWrites--; throw new Error('synthetic durable write failure'); }
    if (key === 'approval-approval-lifecycle') store.lifecycle = rows;
    else store.rows = rows;
  })
}));
import { approvalCardDiagnostics, approvalDecisionSummary, approvalLifecycleEvents, copyableApprovalCardDiagnostics, recordApprovalCardDiagnostic, recordApprovalDecision, recordApprovalGrantDiagnostic, recordApprovalRuleDiagnostic, recordApprovalLifecycleEvent, resetApprovalCardDiagnosticsForTests } from '../src/main/approval-card-diagnostics.js';
const chat = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
beforeEach(() => { store.rows = null; store.lifecycle = null; store.failWrites = 0; resetApprovalCardDiagnosticsForTests(); });
describe('bounded approval-card diagnostic ring', () => {
  it('retains the last 200 and deduplicates repeated observations', async () => {
    const card = { id: 'card-0001', lines: ['Tool: exec_command', 'cmd: git status'], raw: 'Tool: exec_command cmd: git status', allow: true, complete: true };
    await recordApprovalCardDiagnostic(chat, card);
    await recordApprovalCardDiagnostic(chat, card);
    expect(await approvalCardDiagnostics()).toHaveLength(1);
    for (let i = 0; i < 215; i++) await recordApprovalCardDiagnostic(chat, { ...card, id: `card-${i + 1000}` });
    expect(await approvalCardDiagnostics()).toHaveLength(200);
    resetApprovalCardDiagnosticsForTests();
    expect(await approvalCardDiagnostics()).toHaveLength(200);
  });
  it('does not serialize original chat identity or raw sensitive text', async () => {
    await recordApprovalCardDiagnostic(chat, { id: 'card-secret', lines: ['Tool: read_file', 'path: /home/alice/.ssh/id_rsa'], raw: 'password=synthetic-private-value', allow: false, complete: true });
    const serialized = JSON.stringify(store.rows);
    const copy = await copyableApprovalCardDiagnostics();
    for (const secret of [chat, '/home/alice', 'id_rsa', 'synthetic-private-value']) {
      expect(serialized).not.toContain(secret);
      expect(copy).not.toContain(secret);
    }
    expect((await approvalCardDiagnostics())[0]).toMatchObject({ allow: false, status: 'secrets' });
  });
  it('records a worker principal, hashed prime, layout and rule result without raw conversation IDs', async () => {
    const prime = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const card = { id: 'worker-card-0001', lines: ['Tool: exec_command', 'cmd: git status'],
      raw: 'Tool: exec_command cmd: git status', allow: true, complete: true,
      structuredTool: { connector: 'chat-marks-core-marcos', tool: 'exec_command', command: 'git status' } };
    await recordApprovalCardDiagnostic(chat, card, { principal: 'worker', primeConversationId: prime });
    await recordApprovalRuleDiagnostic(chat, card.id, 'blanket', 'no-match', 'grant-not-matched');
    const row = (await approvalCardDiagnostics())[0]!;
    expect(row).toMatchObject({ principal: 'worker', prime: expect.stringMatching(/^[a-f0-9]{12}$/),
      layout: 'structured', rule: 'blanket', ruleResult: 'no-match', ruleReason: 'grant-not-matched' });
    const serialized = JSON.stringify(store.rows);
    expect(serialized).not.toContain(chat);
    expect(serialized).not.toContain(prime);
  });
  it('marks malformed and clipped observations as truncated', async () => {
    await recordApprovalCardDiagnostic(chat, null);
    await recordApprovalCardDiagnostic(chat, { id: 'card-0002', lines: ['cmd: git status'], allow: true, complete: false, raw: 'cmd: git status' });
    expect((await approvalCardDiagnostics()).map(row => row.status)).toEqual(['truncated', 'truncated']);
  });
  it('records only a hashed grant scope and a specific miss reason for a real-format pt-BR card', async () => {
    const card = {id:'card-ptbr-0001',nativeRequestId:'provider-ptbr-0001',
      lines:['Chat Marks Core (marcos)','Permitir que o ChatGPT use Chat Marks Core (marcos)?',
        'Executa uma operação local; detalhes do comando não estão na descrição.'],
      raw:'Permitir que o ChatGPT use Chat Marks Core (marcos)?',complete:true,allow:true,
      structuredTool:{connector:'chat-marks-core-marcos',tool:'exec_command',command:'git status'}};
    const scope = {projectId:'11111111-1111-4111-8111-111111111111',agent:'seat-marks2',
      connector:'chat-marks-core-marcos',tool:'exec_command',action:'git-status'};
    await recordApprovalCardDiagnostic(chat,card);
    await recordApprovalGrantDiagnostic(chat,card.id,scope,'suspicious-not-opted');
    const row = (await approvalCardDiagnostics())[0]!;
    expect(row).toMatchObject({tool:'exec_command',connector:'chat-marks-core-marcos',
      grantReason:'suspicious-not-opted',grantKey:expect.stringMatching(/^[a-f0-9]{12}$/),
      actionHash:expect.stringMatching(/^[a-f0-9]{12}$/)});
    const serialized=JSON.stringify(store.rows);
    const copy=await copyableApprovalCardDiagnostics();
    for(const forbidden of [scope.projectId,card.nativeRequestId,'git status']) {
      expect(serialized).not.toContain(forbidden);
      expect(copy).not.toContain(forbidden);
    }
  });
});
describe('per-card decision record and the Company summary', () => {
  const card = (id: string) => ({ id, lines: ['Tool: exec_command', 'cmd: git status'], raw: 'Tool: exec_command cmd: git status', allow: true, complete: true });
  it('fails closed and retries a CEO audit after its first durable write fails', async () => {
    const decision = { origin: 'desktop' as const, route: 'ceo-click' as const,
      decision: 'approved' as const, reason: 'suspicious-ceo-native', by: 'ceo' as const };
    store.failWrites = 1;
    await expect(recordApprovalDecision(chat, 'card-audit-p1', decision))
      .rejects.toThrow('synthetic durable write failure');
    expect(await approvalCardDiagnostics()).toHaveLength(0);
    await recordApprovalDecision(chat, 'card-audit-p1', decision);
    expect((await approvalCardDiagnostics())[0]?.decision).toMatchObject(decision);
  });
  it('records origin, route, decision, reason, by and at once per card (repeated polls do not duplicate)', async () => {
    const now = 1_800_000_000_000;
    await recordApprovalCardDiagnostic(chat, card('card-0001'));
    const d = { origin: 'worker' as const, route: 'blanket-project' as const, decision: 'approved' as const, reason: 'routine', by: 'grant' as const };
    await recordApprovalDecision(chat, 'card-0001', d, now);
    await recordApprovalDecision(chat, 'card-0001', d, now + 5);
    const rows = await approvalCardDiagnostics();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.decision).toEqual({ ...d, at: now });
    expect(JSON.stringify(store.rows)).not.toContain(chat);
  });
  it('summarizes the last hour as auto / ceo / held and lists the latest decisions', async () => {
    const now = 1_800_000_000_000;
    const specs = [['a', 'blanket-seat', 'approved', 'grant'], ['b', 'coo', 'approved', 'coo'], ['c', 'ceo-click', 'approved', 'ceo'],
      ['d', 'held', 'held', 'none'], ['e', 'held', 'held', 'none'], ['f', 'blanket-chat', 'approved', 'grant']] as const;
    for (const [i, [id, route, decision, by]] of specs.entries()) {
      await recordApprovalCardDiagnostic(chat, card(`card-${id}-0000`));
      await recordApprovalDecision(chat, `card-${id}-0000`, { origin: 'desktop', route, decision, reason: 'x', by }, now - (id === 'f' ? 2 * 3_600_000 : 1000 * (10 - i)));
    }
    const summary = await approvalDecisionSummary(now);
    expect(summary).toMatchObject({ auto: 2, ceo: 1, held: 2 });
    expect(summary.recent.length).toBeLessThanOrEqual(8);
    expect(summary.recent[0]!.at).toBeGreaterThanOrEqual(summary.recent[1]!.at);
  });
  it('appends a minimal row when the card was not observed first', async () => {
    await recordApprovalDecision(chat, 'card-zz-0001', { origin: 'desktop', route: 'ceo-click', decision: 'declined', reason: 'ceo', by: 'ceo' }, 1_800_000_000_000);
    expect(await approvalCardDiagnostics()).toHaveLength(1);
  });
});

it('P2 records separate durable CEO consent, emitted token and confirmed browser dismissal without raw secrets', async () => {
  const card='native-card-001';
  await recordApprovalLifecycleEvent(chat,card,'consent','accepted','ceo',1_800_000_000_000,'project');
  await recordApprovalLifecycleEvent(chat,card,'token','issued','ceo',1_800_000_000_001,'project');
  await recordApprovalLifecycleEvent(chat,card,'click','dismissed','other',1_800_000_000_100);
  expect((await approvalLifecycleEvents()).map(row=>[row.phase,row.outcome,row.choice]))
    .toEqual([['consent','accepted','project'],['token','issued','project'],['click','dismissed',undefined]]);
  expect(JSON.stringify(store.lifecycle)).not.toContain(chat);
  expect(JSON.stringify(store.lifecycle)).not.toContain(card);
  expect((await copyableApprovalCardDiagnostics())).toContain('consentimento != token != clique');
});

it('reports opening an approval in the browser without counting it as a decision or exposing secrets', async () => {
  const card = 'browser-card-0001';
  const now = 1_800_000_000_000;
  const cardText = 'Tool: exec_command\nAuthorization: Bearer syntheticBearerCredential0123456789\nendpoint: /mcp/core/syntheticEndpointSecret0123456789';
  await recordApprovalLifecycleEvent(chat, card, 'open', 'opened-in-browser', 'ceo', now,
    undefined, undefined, cardText);

  const [event] = await approvalLifecycleEvents();
  expect(event).toMatchObject({phase: 'open', outcome: 'opened-in-browser', actor: 'ceo'});
  expect(event?.cardText).toBeTruthy();
  const summary = await approvalDecisionSummary(now);
  expect(summary).toMatchObject({auto: 0, ceo: 0, held: 0, recent: []});
  expect(await approvalCardDiagnostics()).toHaveLength(0);

  const exported = await copyableApprovalCardDiagnostics();
  expect(exported).toContain('aberto no navegador');
  for (const sensitive of [chat, card, 'syntheticBearerCredential0123456789', 'syntheticEndpointSecret0123456789']) {
    expect(JSON.stringify(store.lifecycle)).not.toContain(sensitive);
    expect(exported).not.toContain(sensitive);
  }
});

it('records the exact temporary grant scope and whether four hours survive restart', async () => {
  await recordApprovalLifecycleEvent(chat,'native-card-002','consent','accepted','ceo',1_800_000_000_000,
    'four-hours',true);
  await recordApprovalLifecycleEvent(chat,'native-card-002','token','issued','ceo',1_800_000_000_001,
    'four-hours',true);
  expect((await approvalLifecycleEvents()).map(row=>[row.phase,row.choice,row.persistent]))
    .toEqual([['consent','four-hours',true],['token','four-hours',true]]);
});

it('audits global approval consent, each issued token and later revocation without persisting identities',async()=>{
  const card='global-card-0001';
  await recordApprovalLifecycleEvent(chat,card,'consent','accepted','ceo',1_800_000_000_000,
    'global-until-restart',false);
  await recordApprovalLifecycleEvent(chat,card,'token','issued','grant',1_800_000_000_001,
    'global-until-restart',false);
  await recordApprovalLifecycleEvent(chat,card,'revoke','accepted','ceo',1_800_000_000_002,
    'global-until-restart',false);
  await recordApprovalLifecycleEvent(chat,card,'revoke','revoked','ceo',1_800_000_000_003,
    'global-until-restart',false);
  expect((await approvalLifecycleEvents()).map(row=>[row.phase,row.outcome,row.actor,row.choice,row.persistent]))
    .toEqual([
      ['consent','accepted','ceo','global-until-restart',false],
      ['token','issued','grant','global-until-restart',false],
      ['revoke','accepted','ceo','global-until-restart',false],
      ['revoke','revoked','ceo','global-until-restart',false]
    ]);
  expect(JSON.stringify(store.lifecycle)).not.toContain(chat);
  expect(JSON.stringify(store.lifecycle)).not.toContain(card);
});
