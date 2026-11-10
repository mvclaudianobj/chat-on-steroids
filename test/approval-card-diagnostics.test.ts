import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/main/notification-whatsapp-web.js', () => ({ sendWhatsAppWeb: vi.fn() }));
const store = vi.hoisted(() => ({ rows: null as unknown }));
vi.mock('../src/main/durable.js', () => ({
  readDurable: vi.fn(async () => store.rows),
  writeDurableNow: vi.fn(async (_key, rows) => { store.rows = rows; })
}));
import { approvalCardDiagnostics, approvalDecisionSummary, copyableApprovalCardDiagnostics, recordApprovalCardDiagnostic, recordApprovalDecision, resetApprovalCardDiagnosticsForTests } from '../src/main/approval-card-diagnostics.js';
const chat = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
beforeEach(() => { store.rows = null; resetApprovalCardDiagnosticsForTests(); });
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
  it('marks malformed and clipped observations as truncated', async () => {
    await recordApprovalCardDiagnostic(chat, null);
    await recordApprovalCardDiagnostic(chat, { id: 'card-0002', lines: ['cmd: git status'], allow: true, complete: false, raw: 'cmd: git status' });
    expect((await approvalCardDiagnostics()).map(row => row.status)).toEqual(['truncated', 'truncated']);
  });
});
describe('per-card decision record and the Company summary', () => {
  const card = (id: string) => ({ id, lines: ['Tool: exec_command', 'cmd: git status'], raw: 'Tool: exec_command cmd: git status', allow: true, complete: true });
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
