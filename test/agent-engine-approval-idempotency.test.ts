import { describe, expect, it, vi } from 'vitest';
import { ApprovalGate, CLI_SUSPICIOUS_NATIVE_PROOF, CLI_SUSPICIOUS_APPROVAL_TTL_MS, codexApprovalDecision } from '../src/main/agent-engine/approval.js';

const request = {
  turnId: 'turn-1', toolCallId: 'call-1', tool: 'exec_command', summary: 'Run a local check',
  action: { command: 'git status --short', cwd: '/tmp/synthetic' }, engineRequestId: 'rpc-1'
};

describe('engine approval retransmission', () => {
  it('keeps suspicious actions denied to ordinary API/IPC answers and grants only the native exact-id proof',async()=>{
    const gate=new ApprovalGate();
    const command='rm -rf /synthetic/test-folder';
    const held=gate.request({...request,summary:command,action:{command,cwd:'/synthetic'}});
    const pending=gate.view()!;
    expect(pending.suspicious).toBe(true);
    expect(pending.suspiciousReason).toBe('destructive');
    expect(pending.suspiciousAction).toContain(command);
    for(const decision of ['approve','always','prefix'] as const)
      expect(gate.answer(pending.approvalId,decision)).toBe(false);
    expect(gate.answer(pending.approvalId,'approve',Symbol('pretend') as never)).toBe(false);
    expect(gate.answer('ffffffff-ffff-4fff-8fff-ffffffffffff','approve',CLI_SUSPICIOUS_NATIVE_PROOF)).toBe(false);
    expect(gate.answer(pending.approvalId,'approve',CLI_SUSPICIOUS_NATIVE_PROOF)).toBe(true);
    expect(await held).toBe('approve');
    expect(gate.answer(pending.approvalId,'approve',CLI_SUSPICIOUS_NATIVE_PROOF)).toBe(false);
    const replay=gate.request({...request,summary:command,action:{command,cwd:'/synthetic'}});
    expect(gate.view()?.approvalId).not.toBe(pending.approvalId);
    gate.stop();expect(await replay).toBe('stop');
  });
  it('fails closed for a suspicious id older than 5 minutes, even with a native proof',async()=>{
    const gate=new ApprovalGate();
    const requestedAt=Date.now()-CLI_SUSPICIOUS_APPROVAL_TTL_MS;
    const held=gate.request({...request,summary:'rm -rf /synthetic'},requestedAt);
    const id=gate.view()!.approvalId;
    expect(gate.answer(id,'approve',CLI_SUSPICIOUS_NATIVE_PROOF)).toBe(false);
    expect(gate.answer(id,'deny')).toBe(true);
    expect(await held).toBe('deny');
  });
  it('answers a narrowly scoped prefix as one native accept and caches only that exact request', async () => {
    const gate = new ApprovalGate();
    const pending = gate.request(request);
    expect(gate.answer(gate.view()!.approvalId, 'prefix')).toBe(true);
    expect(await pending).toBe('prefix');
    expect(codexApprovalDecision('prefix')).toBe('accept');
    expect(codexApprovalDecision('always')).toBe('accept');
    expect(await gate.request(request)).toBe('prefix');
    const newCommand = gate.request({ ...request, action: { command: 'git diff', cwd: '/tmp/synthetic' } });
    expect(gate.view()).not.toBeNull();
    gate.stop();
    expect(await newCommand).toBe('stop');
  });
  it('shows just one card for a repeated identical pending request and resolves both listeners once', async () => {
    const changed = vi.fn();
    const gate = new ApprovalGate(changed);
    const first = gate.request(request);
    const card = gate.view();
    const second = gate.request({ ...request, action: { cwd: '/tmp/synthetic', command: 'git status --short' } });
    expect(gate.view()?.approvalId).toBe(card?.approvalId);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(gate.answer(card!.approvalId, 'approve')).toBe(true);
    expect(await Promise.all([first, second])).toEqual(['approve', 'approve']);
    expect(gate.answer(card!.approvalId, 'approve')).toBe(false);
  });

  it('returns an already explicit denial for the exact retransmitted request, never creating a new prompt', async () => {
    const gate = new ApprovalGate();
    const first = gate.request(request);
    const card = gate.view()!;
    expect(gate.answer(card.approvalId, 'deny')).toBe(true);
    expect(await first).toBe('deny');
    expect(await gate.request(request)).toBe('deny');
    expect(gate.view()).toBeNull();
  });

  it('does not reuse a prior approval when the command or session identity changed', async () => {
    const gate = new ApprovalGate();
    const first = gate.request(request);
    const oldId = gate.view()!.approvalId;
    gate.answer(oldId, 'always');
    await first;
    const changed = gate.request({ ...request, action: { command: 'rm -rf fake', cwd: '/tmp/synthetic' } });
    const current = gate.view()!;
    expect(current.approvalId).not.toBe(oldId);
    expect(gate.answer(current.approvalId, 'deny')).toBe(true);
    expect(await changed).toBe('deny');
    const nextTurn = gate.request({ ...request, turnId: 'turn-2' });
    expect(gate.view()?.turnId).toBe('turn-2');
    gate.stop();
    expect(await nextTurn).toBe('stop');
  });
});
