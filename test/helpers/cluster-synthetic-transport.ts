import { createHash } from 'node:crypto';

export interface SyntheticClusterNode {
  accountId: string;
  clusterId: string;
  nodeId: string;
  online: boolean;
}

export interface SyntheticClusterRequest {
  operationId: string;
  accountId: string;
  clusterId: string;
  sourceNodeId: string;
  targetNodeId: string;
  payload: { kind: 'echo'; text: string };
}

export interface SyntheticClusterReceipt {
  synthetic: true;
  operationId: string;
  sourceNodeId: string;
  targetNodeId: string;
  payloadHash: string;
  status: 'completed';
  result: string;
}

export type SyntheticDispatch =
  | { ok: true; receipt: SyntheticClusterReceipt; replayed: boolean }
  | { ok: false; error: 'invalid_request' | 'source_unavailable' | 'target_unavailable' | 'cross_account' | 'operation_conflict' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

/**
 * Test-only in-memory transport. It models a request crossing from an origin node to a target
 * and the target's result returning with an idempotent receipt. It creates no socket, process,
 * credential, or production authority; synthetic receipts must never be treated as attestation.
 */
export function createSyntheticClusterTransport(nodes: SyntheticClusterNode[]) {
  const byId = new Map(nodes.map(node => [node.nodeId, { ...node }]));
  const completed = new Map<string, { payloadHash: string; receipt: SyntheticClusterReceipt }>();
  const executions = new Map<string, number>();

  function dispatch(request: SyntheticClusterRequest): SyntheticDispatch {
    if (!UUID.test(request.operationId) || !request.accountId || !request.clusterId ||
        !request.sourceNodeId || !request.targetNodeId || request.sourceNodeId === request.targetNodeId ||
        request.payload?.kind !== 'echo' || typeof request.payload.text !== 'string' || request.payload.text.length > 4096) {
      return { ok: false, error: 'invalid_request' };
    }
    const source = byId.get(request.sourceNodeId);
    const target = byId.get(request.targetNodeId);
    if (!source || !target) return { ok: false, error: 'target_unavailable' };
    if (source.accountId !== request.accountId || target.accountId !== request.accountId) return { ok: false, error: 'cross_account' };
    if (!source.online || source.clusterId !== request.clusterId) return { ok: false, error: 'source_unavailable' };
    if (!target.online || target.clusterId !== request.clusterId) return { ok: false, error: 'target_unavailable' };

    const payloadHash = createHash('sha256').update(JSON.stringify(request.payload)).digest('hex');
    const prior = completed.get(request.operationId);
    if (prior) {
      if (prior.payloadHash !== payloadHash || prior.receipt.sourceNodeId !== request.sourceNodeId ||
          prior.receipt.targetNodeId !== request.targetNodeId) return { ok: false, error: 'operation_conflict' };
      return { ok: true, receipt: { ...prior.receipt }, replayed: true };
    }

    executions.set(request.operationId, (executions.get(request.operationId) ?? 0) + 1);
    const receipt: SyntheticClusterReceipt = {
      synthetic: true,
      operationId: request.operationId,
      sourceNodeId: request.sourceNodeId,
      targetNodeId: request.targetNodeId,
      payloadHash,
      status: 'completed',
      result: request.payload.text
    };
    completed.set(request.operationId, { payloadHash, receipt });
    return { ok: true, receipt: { ...receipt }, replayed: false };
  }

  return {
    dispatch,
    executionCount(operationId: string): number { return executions.get(operationId) ?? 0; },
    setOnline(nodeId: string, online: boolean): void {
      const node = byId.get(nodeId);
      if (node) node.online = online;
    }
  };
}
