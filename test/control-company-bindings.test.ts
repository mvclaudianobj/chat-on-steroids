import { beforeEach, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  approve: vi.fn(async (_message: string, _detail?: string) => undefined),
  revokeApprovals: vi.fn(async () => undefined),
  mutate: vi.fn(async (..._args: unknown[]) => state()),
  indexed: vi.fn(async () => [candidate()]),
  company: vi.fn(async () => state())
}));
const state = () => ({
  demo: false, company: { seats: ['marks5'], seatCount: 1, roles: ['marks-coo'] },
  confirmedChatBindings: {} as Record<string, unknown>, chatBindings: {} as Record<string, string>,
  cooHostApproval: { enabled: false }
});
const candidate = () => ({ id: 'session-marks5', conversationId: 'provider-marks5',
  title: 'marks5 — [TASK] verified candidate', updatedAt: 1000, startedAt: 500, archivedAt: null, origin: null });

vi.mock('../src/main/company-store.js', () => ({ getCompany: stubs.company, mutateCompany: stubs.mutate }));
vi.mock('../src/main/company-live.js', () => ({
  companySeatCandidates: (rows: ReturnType<typeof candidate>[], seat: string) => rows.filter(row => row.title.startsWith(seat + ' — ['))
}));
vi.mock('../src/main/company-coo-approval.js', () => ({
  cooHostApprover: () => ({ revoke: stubs.revokeApprovals }), sweepCooHostApprovals: vi.fn()
}));
vi.mock('../src/main/control-native-consent.js', () => ({ confirmControlMutation: stubs.approve }));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({ requireMarkspanelAccess: vi.fn() }));
vi.mock('../src/main/platform.js', () => ({ requireMarksFeature: vi.fn() }));
vi.mock('../src/main/session/store.js', () => ({ indexedSessions: stubs.indexed }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn() }));

const { serveCompanyBindingAction } = await import('../src/main/control-company-bindings.js');
const route = '/v1/company/bindings/confirm';
const payload = { entries: [{ seat: 'marks5', sessionId: 'session-marks5', conversationId: 'provider-marks5' }] };

beforeEach(() => {
  vi.clearAllMocks();
  stubs.company.mockImplementation(async () => state());
  stubs.indexed.mockImplementation(async () => [candidate()]);
  stubs.approve.mockImplementation(async () => undefined);
});

it('requires a native CEO decision before persisting a seat link', async () => {
  stubs.approve.mockRejectedValueOnce(new Error('Native CEO rejected'));
  await expect(serveCompanyBindingAction(route, payload, () => undefined)).rejects.toThrow('Native CEO rejected');
  expect(stubs.mutate).not.toHaveBeenCalled();
  expect(stubs.approve).toHaveBeenCalledWith(expect.stringContaining('CEO:'), expect.stringContaining('provider-marks5'));
});

it('commits only the explicitly confirmed seat/conversation with a frozen cutoff', async () => {
  const answer = await serveCompanyBindingAction(route, payload, () => undefined);
  expect(answer).toMatchObject({ status: 200, body: { seats: ['marks5'], replayed: false } });
  const [operation, input, guard] = stubs.mutate.mock.calls[0]! as unknown as [string,
    { entries: unknown; confirmedAt: number; expectedSeatCount: number; expectedBindings: unknown }, () => void];
  expect(operation).toBe('confirmChatBindings');
  expect(input.entries).toEqual(payload.entries);
  expect(input.confirmedAt).toBeLessThanOrEqual(Date.now());
  expect(input.expectedSeatCount).toBe(1);
  expect(input.expectedBindings).toEqual([{ seat: 'marks5', sessionId: null, conversationId: null, confirmedAt: null }]);
  expect(typeof guard).toBe('function');
  expect(stubs.revokeApprovals).toHaveBeenCalledOnce();
});

it('refuses a new candidate that appears while the native dialog is open', async () => {
  stubs.indexed.mockResolvedValueOnce([candidate()]).mockResolvedValueOnce([
    candidate(), { ...candidate(), id: 'new-seat-chat', conversationId: 'new-provider' }
  ]);
  await expect(serveCompanyBindingAction(route, payload, () => undefined)).rejects.toMatchObject({
    code: 'company_chat_candidate_changed', status: 409
  });
  expect(stubs.mutate).not.toHaveBeenCalled();
});

it('rejects role changes without the native CEO decision', async () => {
  stubs.approve.mockRejectedValueOnce(new Error('Native CEO rejected'));
  await expect(serveCompanyBindingAction('/v1/company/bindings/role', {
    principal: 'marks-coo', sessionId: 'session-marks5'
  }, () => undefined)).rejects.toThrow('Native CEO rejected');
  expect(stubs.mutate).not.toHaveBeenCalled();
});
