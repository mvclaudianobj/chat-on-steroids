import { afterEach, expect, it, vi } from 'vitest';
import { ApprovalGate } from '../src/main/agent-engine/approval.js';
import {
  cliApprovalGateChanged, cliApprovalPending, resetCliApprovalNotifierForTests, setCliApprovalNotifier
} from '../src/main/agent-engine/approval-notifications.js';

afterEach(resetCliApprovalNotifierForTests);
const event = (id: string) => ({
  turnId: 'turn-1', toolCallId: id, tool: 'commandExecution',
  summary: 'command with sensitive synthetic values that must not be sent', action: { command: 'example' },
  engineRequestId: id
});
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

it('reports each exact pending Codex approval once, retaining the Gate as decision owner', async () => {
  const notify = vi.fn();
  setCliApprovalNotifier(notify);
  let gate!: ApprovalGate;
  gate = new ApprovalGate(() => cliApprovalGateChanged('session-codex', 'codex', gate));
  const pending = gate.request(event('request-1'));
  const card = gate.view()!;
  expect(cliApprovalPending('cli:session-codex', card.approvalId)).toBe(true);
  await tick();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith('session-codex', 'codex', expect.objectContaining({ approvalId: card.approvalId }));
  expect(gate.request(event('request-1'))).toBe(pending);
  await tick();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(gate.answer(card.approvalId, 'deny')).toBe(true);
  expect(await pending).toBe('deny');
  expect(cliApprovalPending('cli:session-codex', card.approvalId)).toBe(false);
});

it('does not announce a request that automatic approval settled before the next tick', async () => {
  const notify = vi.fn();
  setCliApprovalNotifier(notify);
  let gate!: ApprovalGate;
  gate = new ApprovalGate(() => cliApprovalGateChanged('session-auto', 'codex', gate));
  const promise = gate.request(event('auto'));
  expect(gate.answer(gate.view()!.approvalId, 'approve')).toBe(true);
  await promise;
  await tick();
  expect(notify).not.toHaveBeenCalled();
});

it('separates two Claude sessions and suppresses notices after stop', async () => {
  const notify = vi.fn();
  setCliApprovalNotifier(notify);
  let a!: ApprovalGate;
  let b!: ApprovalGate;
  a = new ApprovalGate(() => cliApprovalGateChanged('cli-A', 'claude', a));
  b = new ApprovalGate(() => cliApprovalGateChanged('cli-B', 'claude', b));
  void a.request(event('same-id'));
  const bPending = b.request(event('same-id'));
  const bId = b.view()!.approvalId;
  a.stop();
  await tick();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith('cli-B', 'claude', expect.objectContaining({ approvalId: bId }));
  expect(cliApprovalPending('cli:cli-B', bId)).toBe(true);
  b.stop();
  await bPending;
  expect(cliApprovalPending('cli:cli-B', bId)).toBe(false);
});
