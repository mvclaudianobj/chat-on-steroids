import { beforeEach, expect, it } from 'vitest';
import {
  WORKER_LOOP_BREAKER_THRESHOLD,
  clearWorkerLoopRejections,
  resetWorkerEndedRejections,
  recordWorkerEndedRejection,
  workerLoopRejectionDiagnostics
} from '../src/main/worker-loop-breaker.js';

const worker = { conversationId: 'aaaaaaaa-1111-4222-8333-444444444444', workerId: 'worker-3', runId: 'run-a' };

beforeEach(() => clearWorkerLoopRejections());

it('trips exactly once after three consecutive WORKER_ENDED rejections for the exact worker chat', () => {
  expect(recordWorkerEndedRejection(worker)).toMatchObject({ consecutive: 1, tripped: false });
  expect(recordWorkerEndedRejection(worker)).toMatchObject({ consecutive: 2, tripped: false });
  expect(recordWorkerEndedRejection(worker)).toMatchObject({ consecutive: WORKER_LOOP_BREAKER_THRESHOLD, tripped: true });
  expect(recordWorkerEndedRejection(worker)).toMatchObject({ consecutive: 4, tripped: false });
  expect(recordWorkerEndedRejection({ ...worker, conversationId: 'bbbbbbbb-1111-4222-8333-444444444444' }))
    .toMatchObject({ consecutive: 1, tripped: false });
});

it('requires consecutive refusals and preserves aggregate count when another result breaks the streak', () => {
  recordWorkerEndedRejection(worker);
  recordWorkerEndedRejection(worker);
  resetWorkerEndedRejections(worker.conversationId);
  recordWorkerEndedRejection(worker);
  expect(recordWorkerEndedRejection(worker)).toMatchObject({ consecutive: 2, total: 4, tripped: false });
  expect(workerLoopRejectionDiagnostics().total).toBe(4);
});

it('keeps bounded aggregate and per-worker rejection counts for Empresa diagnostics', () => {
  for (let index = 0; index < 5; index += 1) recordWorkerEndedRejection(worker);
  expect(workerLoopRejectionDiagnostics()).toEqual({
    total: 5,
    tripped: 1,
    workers: [{ ...worker, total: 5, consecutive: 5, tripped: true }]
  });
});
