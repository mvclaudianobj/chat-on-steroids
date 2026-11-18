import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { initDurableStore, resetDurableForTests } from '../src/main/durable.js';
import { createPlanPipeline, completePlanStep, expirePlanStep, getPlanPipeline, markPlanStepSent, pausePlanPipeline, rebindPlanPipeline, resetPlanPipelinesForTests, resumePlanPipeline } from '../src/main/session/plan-pipeline.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let dir = '';
beforeEach(async () => { resetPlanPipelinesForTests(); resetDurableForTests(); dir = await makeTempDir('plan-pipeline-'); initDurableStore(dir); });
afterAll(async () => { resetPlanPipelinesForTests(); resetDurableForTests(); if (dir) await removeTempDir(dir); });

describe('durable plan pipeline engine', () => {
  it('stores a workflow and permits only one in-flight step', async () => {
    const p = await createPlanPipeline({ sessionId: 'session-plan-0001', objective: 'Do the work', steps: ['Implement', 'Verify'], conversationId: 'conv-old' });
    expect(p.steps.map(s => s.state)).toEqual(['pending', 'pending']);
    expect(await markPlanStepSent(p.sessionId, p.steps[0]!.id, crypto.randomUUID(), 100)).toBe(true);
    expect(await markPlanStepSent(p.sessionId, p.steps[1]!.id, crypto.randomUUID(), 100)).toBe(false);
    expect(await completePlanStep(p.sessionId, p.steps[0]!.id)).toBe(true);
    expect((await getPlanPipeline(p.sessionId))?.steps.map(s => s.state)).toEqual(['completed', 'pending']);
  });
  it('bounds timeout retries then fails, and persists pause/rebind/resume state', async () => {
    const p = await createPlanPipeline({ sessionId: 'session-plan-0002', objective: 'Do it', steps: ['One'], conversationId: 'conv-a', timeoutMs: 30_000 });
    const step = p.steps[0]!;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const live = await getPlanPipeline(p.sessionId); const current = live!.steps[0]!;
      if (current.state === 'pending') await markPlanStepSent(p.sessionId, step.id, crypto.randomUUID(), attempt * 100_000);
      expect(await expirePlanStep(p.sessionId, step.id, attempt * 100_000 + 30_001)).toBe(attempt < 3 ? 'retry' : 'failed');
    }
    const held = await createPlanPipeline({ sessionId: 'session-plan-0003', objective: 'Move on', steps: ['Next'], conversationId: 'conv-a' });
    await pausePlanPipeline(held.sessionId);
    await rebindPlanPipeline(held.sessionId, 'conv-b');
    await resumePlanPipeline(held.sessionId);
    resetPlanPipelinesForTests();
    const restored = await getPlanPipeline(held.sessionId);
    expect(restored?.currentConversationId).toBe('conv-b');
    expect(restored?.steps[0]?.state).toBe('pending');
    expect((await getPlanPipeline(p.sessionId))?.steps[0]?.state).toBe('failed');
  });
});
