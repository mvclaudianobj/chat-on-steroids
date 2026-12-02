/** Local identity and explicit Marks Cluster consent, stored outside portable settings. */
export interface ClusterIdentityView {
  version: 2;
  installationId: string;
  nickname: string;
  enabled: boolean;
  shareDefaultAccount: boolean;
}

export type ClusterHostStatus = 'pending_enrollment' | 'active' | 'offline' | 'revoked';
export interface ClusterCapacityView {
  host: { status: ClusterHostStatus; alias: string | null; lastSeenAt: string | null };
  quota: { used: number; limit: number; unit: string; resetsAt: string | null };
}
