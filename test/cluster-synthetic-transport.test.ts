import { describe, expect, it } from 'vitest';
import { createSyntheticClusterTransport, type SyntheticClusterRequest } from './helpers/cluster-synthetic-transport.js';

const nodes = [
  { accountId: 'account-a', clusterId: 'cluster-a', nodeId: 'origin', online: true },
  { accountId: 'account-a', clusterId: 'cluster-a', nodeId: 'node-x', online: true },
  { accountId: 'account-a', clusterId: 'cluster-a', nodeId: 'node-y', online: true },
  { accountId: 'account-b', clusterId: 'cluster-b', nodeId: 'other-account-node', online: true }
];

function request(overrides: Partial<SyntheticClusterRequest> = {}): SyntheticClusterRequest {
  return {
    operationId: '11111111-1111-4111-8111-111111111111',
    accountId: 'account-a',
    clusterId: 'cluster-a',
    sourceNodeId: 'origin',
    targetNodeId: 'node-x',
    payload: { kind: 'echo', text: 'resultado de teste' },
    ...overrides
  };
}

describe('synthetic cluster request/receipt transport', () => {
  it('runs on the selected node and returns a receipt and result to the origin', () => {
    const transport = createSyntheticClusterTransport(nodes);

    const result = transport.dispatch(request());

    expect(result).toMatchObject({ ok: true, replayed: false, receipt: {
      synthetic: true,
      sourceNodeId: 'origin',
      targetNodeId: 'node-x',
      status: 'completed',
      result: 'resultado de teste'
    } });
  });

  it('reconciles a repeated operation id without executing it twice', () => {
    const transport = createSyntheticClusterTransport(nodes);
    const operation = request();

    expect(transport.dispatch(operation)).toMatchObject({ ok: true, replayed: false });
    expect(transport.dispatch(operation)).toMatchObject({ ok: true, replayed: true });
    expect(transport.executionCount(operation.operationId)).toBe(1);
  });

  it('rejects reuse of an operation id with changed payload or destination', () => {
    const transport = createSyntheticClusterTransport(nodes);
    const operation = request();
    transport.dispatch(operation);

    expect(transport.dispatch(request({ payload: { kind: 'echo', text: 'alterado' } })))
      .toEqual({ ok: false, error: 'operation_conflict' });
    expect(transport.dispatch(request({ targetNodeId: 'node-y' })))
      .toEqual({ ok: false, error: 'operation_conflict' });
    expect(transport.executionCount(operation.operationId)).toBe(1);
  });

  it('fails closed for unavailable nodes and cross-account routing', () => {
    const transport = createSyntheticClusterTransport(nodes);
    transport.setOnline('node-x', false);
    expect(transport.dispatch(request())).toEqual({ ok: false, error: 'target_unavailable' });
    expect(transport.dispatch(request({ targetNodeId: 'other-account-node' })))
      .toEqual({ ok: false, error: 'cross_account' });
  });

  it('rejects command-shaped input and oversized payloads', () => {
    const transport = createSyntheticClusterTransport(nodes);
    expect(transport.dispatch(request({ payload: { kind: 'shell' as 'echo', text: 'rm -rf /' } })))
      .toEqual({ ok: false, error: 'invalid_request' });
    expect(transport.dispatch(request({ payload: { kind: 'echo', text: 'x'.repeat(4097) } })))
      .toEqual({ ok: false, error: 'invalid_request' });
  });
});
