/**
 * Future, explicitly CEO-authored cluster approval policy contract.
 * There is intentionally NO transition, writer, automation or runtime route
 * for this interface in 2.1.53. Existing COO/agent/grant rules do not imply it.
 */
export type SuspiciousClusterApprovalPolicy =
  | Readonly<{ mode: 'disabled' }>
  | Readonly<{ mode: 'ceo-defined'; version: number; approvedNodeIds: readonly string[];
      rules: readonly { id: string; action: string; scope: string; expiresAt: number }[] }>;

export const DEFAULT_SUSPICIOUS_CLUSTER_POLICY: SuspiciousClusterApprovalPolicy =
  Object.freeze({ mode: 'disabled' });
