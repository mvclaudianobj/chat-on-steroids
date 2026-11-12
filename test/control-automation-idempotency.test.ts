import { beforeAll, afterAll, expect, it } from 'vitest';
import { initDurableStore, flushDurable, resetDurableForTests } from '../src/main/durable.js';
import { withAutomationRequest } from '../src/main/control-automation-idempotency.js';
import { makeTempDir, removeTempDir } from './helpers.js';

let folder: string;
beforeAll(async () => { folder = await makeTempDir('control-automation-'); initDurableStore(folder); });
afterAll(async () => { await flushDurable(); resetDurableForTests(); await removeTempDir(folder); });

it('admits one automation action, replays the committed receipt and refuses mismatched retries', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  let called = 0;
  const work = async () => { called++; return { sessionId: 'session-123', operation: 'run', accepted: true }; };
  const [first, second] = await Promise.all([
    withAutomationRequest(id, { id, operation: 'run' }, work),
    withAutomationRequest(id, { id, operation: 'run' }, work)
  ]);
  expect(first).toMatchObject({ replayed: false, accepted: true });
  expect(second).toMatchObject({ replayed: true, accepted: true });
  expect(called).toBe(1);
  await expect(withAutomationRequest(id, { id, operation: 'pause' }, work)).rejects.toMatchObject({ code: 'id_conflict', status: 409 });
});

it('preserves an uncertain claim after an action failure and never retries the action', async () => {
  const id = '00000000-0000-4000-8000-000000000002';
  let called = 0;
  const work = async (): Promise<{ sessionId: string; operation: string; accepted: boolean }> => {
    called++;
    throw new Error('writer quit after starting');
  };
  await expect(withAutomationRequest(id, { id }, work)).rejects.toThrow('writer quit');
  await expect(withAutomationRequest(id, { id }, work)).rejects.toMatchObject({ code: 'automation_outcome_uncertain', status: 409 });
  expect(called).toBe(1);
});
