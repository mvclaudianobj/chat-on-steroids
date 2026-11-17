/** Derive grant ownership solely from durable local session and confirmed Company identity. */
import { getSession, indexedSessions, peekSessionApprovalIdentity, sessionIdentityRevision } from './session/store.js';
import { listProjects } from './projects.js';
import { getCompany, companyAuthoritySnapshot } from './company-store.js';
import { companyChatSuggestions } from './company-live.js';
import { confirmedBlanketSeatProof, confirmedBlanketSeatProofCurrent } from './approval-blanket.js';
import { approvalGrantScope, type ProjectApprovalScope } from './approval-project-grants.js';
import type { ApprovalCardFacts } from './approval-wait.js';
import { approvalMcpProof } from './approval-mcp-proof.js';
import type { SuspiciousApprovalReason } from './approval-suspicious.js';
import { getConfig } from './config.js';

export interface LiveProjectApprovalScope {
  scope: ProjectApprovalScope;
  /** Risk facts recovered from the authenticated MCP arguments, not card prose. */
  risks: SuspiciousApprovalReason[];
  sessionId: string;
  conversationId: string;
  turnId: string | null;
  current: () => boolean;
}

export async function resolveProjectApprovalScope(sessionId: string, conversationId: string,
  card: ApprovalCardFacts): Promise<LiveProjectApprovalScope | null> {
  const session = await getSession(sessionId);
  if (!session || session.conversationId !== conversationId || session.endedAt !== null ||
      !session.projectId || !session.activeTurnId) return null;
  const project = (await listProjects()).find(row => row.id === session.projectId && !row.ungrouped);
  if (!project) return null;
  await getCompany();
  const before = companyAuthoritySnapshot();
  const indexed = before ? await indexedSessions() : [];
  const current = companyAuthoritySnapshot();
  if (before && current?.revision !== before.revision) return null;
  const identity = {sessionId,conversationId};
  const sessionRevision = sessionIdentityRevision();
  const seatProof = current ? confirmedBlanketSeatProof(current.snapshot,
    companyChatSuggestions(current.snapshot,indexed,true),identity) : null;
  const seat = seatProof?.seat ?? null;
  let agent = seat ? `seat-${seat}` : 'owner';
  if (session.origin?.kind === 'worker') {
    // An unconfirmed worker seat must never inherit the human owner's grant.
    if (!seat && (!session.origin.agentId || !/^[a-z][a-z0-9_.-]{0,63}$/.test(session.origin.agentId))) return null;
    agent = seat ? `seat-${seat}` : `agent-${session.origin.agentId}`;
  } else if (session.origin?.agentId) {
    if (!seat) return null;
  }
  const slot = session.slot ?? 1;
  const slotConfig = getConfig().ui.slots?.[slot];
  const setupProfileId = slotConfig?.setupProfileId ?? (slot === 1 ? getConfig().tunnel.profileId ?? 'default' : null);
  if (!setupProfileId) return null;
  const scope = approvalGrantScope(session.projectId,agent,card,{slot,setupProfileId});
  if (!scope) return null;
  const slotEpoch = session.slotAuthorityEpoch ?? 'legacy';
  // The MCP ingress is a separate, authenticated source. No amount of React
  // metadata, card description or Company ownership proves which tool ran.
  const mcpProof = approvalMcpProof(scope,card,sessionId,conversationId,slot);
  if (mcpProof.reason !== 'matched') return null;
  const turnId = session.activeTurnId;
  // Even an owner/unseated proof must be revoked if the Company roster changes
  // during a modal/claim; it may have acquired a newly confirmed worker seat.
  const revision = current?.revision ?? null;
  const ownerSeat = seat;
  const stillCurrent = (): boolean => {
    const live = peekSessionApprovalIdentity(sessionId);
    const config = getConfig();
    const currentProfile = config.ui.slots?.[slot]?.setupProfileId ??
      (slot === 1 ? config.tunnel.profileId ?? 'default' : null);
    const currentProof = approvalMcpProof(scope,card,sessionId,conversationId,slot);
    if (!live || live.ended || live.projectId !== scope.projectId || currentProfile !== scope.setupProfileId ||
        live.conversationId !== conversationId || live.turnId !== turnId ||
        live.slot !== slot || live.slotAuthorityEpoch !== slotEpoch ||
        currentProof.reason !== 'matched' || JSON.stringify(currentProof.risks) !== JSON.stringify(mcpProof.risks)) return false;
    if (revision !== null && companyAuthoritySnapshot()?.revision !== revision) return false;
    if (ownerSeat && seatProof && revision !== null) {
      return confirmedBlanketSeatProofCurrent(companyAuthoritySnapshot(),seatProof,identity,revision,sessionRevision);
    }
    return true;
  };
  return stillCurrent() ? {scope,risks:[...mcpProof.risks],sessionId,conversationId,turnId,current:stillCurrent} : null;
}
