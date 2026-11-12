import { beforeEach, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  consent: vi.fn(async (_message: string, _detail?: string) => undefined),
  mutate: vi.fn(async (..._args: unknown[]) => ({})),
  update: vi.fn(async (..._args: unknown[]) => undefined),
  goal: vi.fn(async (..._args: unknown[]) => ({ enabled: true, mode: 'goal' })),
  trust: vi.fn(async (..._args: unknown[]) => undefined),
  block: vi.fn(async (..._args: unknown[]) => undefined),
  getCompany: vi.fn(async () => company()),
  bound: vi.fn(() => 'marks5'),
  linked: vi.fn(() => ({ marks5: { id: 'session-marks5', conversationId: 'provider-marks5' } })),
  blocked: vi.fn(() => true),
  trusted: vi.fn(() => false),
  goalSwitch: vi.fn(() => ({ enabled: false, mode: 'goal', own: true, afterTurn: false }))
}));
const company = () => ({ demo: false, company: { name: 'Marks', seats: ['marks5'], seatCount: 1,
  roles: ['marks-coo'], roleAssignments: { 'marks-coo': { primary: 'marks-coo', substitute: 'marks-cto', awayFrom: null, awayUntil: null } } } });
const config = () => ({ multiAgent: { maxWorkers: 2, globalMaxWorkers: 0, strictChatAllowlist: true }, goal: { enabled: true } });

vi.mock('../src/main/company-store.js', () => ({ getCompany: stubs.getCompany, mutateCompany: stubs.mutate }));
vi.mock('../src/main/company-live.js', () => ({ companyBoundPrincipal: stubs.bound, companyLinkedSessions: stubs.linked }));
vi.mock('../src/main/company-coo-approval.js', () => ({ cooHostApprover: () => ({ revoke: vi.fn(async () => undefined) }) }));
vi.mock('../src/main/config.js', () => ({ getConfig: config, updateConfig: stubs.update }));
vi.mock('../src/main/control-native-consent.js', () => ({ confirmControlMutation: stubs.consent }));
vi.mock('../src/main/goal.js', () => ({ goalSwitchFor: stubs.goalSwitch, setGoalSwitchNow: stubs.goal }));
vi.mock('../src/main/session/blocked-chats.js', () => ({ isChatBlocked: stubs.blocked, setChatBlockedNow: stubs.block }));
vi.mock('../src/main/session/trusted-chats.js', () => ({ isChatTrusted: stubs.trusted, setChatTrusted: stubs.trust }));
vi.mock('../src/main/session/store.js', () => ({
  getSession: vi.fn(async () => ({ id: 'session-marks5', conversationId: 'provider-marks5', archivedAt: null, origin: null })),
  indexedSessions: vi.fn(async () => [{ id: 'session-marks5', conversationId: 'provider-marks5' }])
}));
vi.mock('../src/main/markspanel-ipc-guard.js', () => ({ requireMarkspanelAccess: vi.fn() }));
vi.mock('../src/main/platform.js', () => ({ requireMarksFeature: vi.fn() }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn() }));

const { serveCompanyConfigAction } = await import('../src/main/control-company-config.js');
beforeEach(() => {
  vi.clearAllMocks();
  stubs.consent.mockImplementation(async () => undefined);
  stubs.getCompany.mockImplementation(async () => company());
  stubs.blocked.mockReturnValue(true);
  stubs.trusted.mockReturnValue(false);
});

it('does not change seats or worker limits when the native CEO dialog is denied', async () => {
  stubs.consent.mockRejectedValue(new Error('CEO declined'));
  await expect(serveCompanyConfigAction('/v1/company/config/seats', { name: 'Marks', seatCount: 2 }, () => undefined))
    .rejects.toThrow('CEO declined');
  await expect(serveCompanyConfigAction('/v1/company/config/limits', { maxWorkers: 3, globalMaxWorkers: 4 }, () => undefined))
    .rejects.toThrow('CEO declined');
  expect(stubs.mutate).not.toHaveBeenCalled();
  expect(stubs.update).not.toHaveBeenCalled();
});

it('requires native consent and exact Company chat ownership to enable Goal', async () => {
  stubs.consent.mockRejectedValueOnce(new Error('CEO declined'));
  await expect(serveCompanyConfigAction('/v1/company/config/goal', {
    sessionId: 'session-marks5', enabled: true, mode: 'goal'
  }, () => undefined)).rejects.toThrow('CEO declined');
  expect(stubs.goal).not.toHaveBeenCalled();
  stubs.linked.mockReturnValueOnce({ marks5: { id: 'wrong-session', conversationId: 'provider-marks5' } });
  await expect(serveCompanyConfigAction('/v1/company/config/goal', {
    sessionId: 'session-marks5', enabled: true, mode: 'goal'
  }, () => undefined)).rejects.toMatchObject({ code: 'company_chat_unverified', status: 409 });
});

it('does not release a blocked chat until trust has been committed after CEO consent', async () => {
  const operations: string[] = [];
  stubs.consent.mockImplementation(async () => { operations.push('native'); });
  stubs.trust.mockImplementation(async () => { operations.push('trust'); });
  stubs.block.mockImplementation(async () => { operations.push('unblock'); });
  const result = await serveCompanyConfigAction('/v1/company/config/access', {
    sessionId: 'session-marks5', mode: 'trusted'
  }, () => undefined);
  expect(result?.body).toMatchObject({ mode: 'trusted', replayed: false });
  expect(operations).toEqual(['native', 'trust', 'unblock']);
});
it('does not unblock an old owner when the Company binding changes during trust persistence', async () => {
  stubs.trust.mockImplementation(async () => {
    stubs.linked.mockReturnValue({ marks5: { id: 'new-session', conversationId: 'new-chat' } });
  });
  await expect(serveCompanyConfigAction('/v1/company/config/access', {
    sessionId: 'session-marks5', mode: 'trusted'
  }, () => undefined)).rejects.toMatchObject({ status: 409, code: 'company_chat_changed' });
  expect(stubs.block).not.toHaveBeenCalled();
  expect(stubs.trust).toHaveBeenCalledWith('provider-marks5', true);
  expect(stubs.trust).toHaveBeenCalledWith('provider-marks5', false);
});
