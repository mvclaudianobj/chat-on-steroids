/** The stage identities of a logical chat: its own engine, then the enabled steps of its saved plan. */
import { chatEngine, storedChatRecord } from '../agent-engine/ledger.js';
import { getMixedMode } from './store.js';
import type { MixedStageIdentity } from '../../shared/mixed-runtime.js';

/** The chat's own stage: ChatGPT web for a web session, the ledger engine for an API chat. */
export async function currentStageIdentity(sessionId: string): Promise<MixedStageIdentity> {
  const engine = await chatEngine(sessionId);
  if (!engine) return { engine: 'chatgpt', route: null, model: null, approval: 'ask', endpointProfile: 'chatgpt-web', adapter: 'chatgpt-web@1' };
  const record = await storedChatRecord(sessionId);
  return { engine, route: record?.route ?? null, model: record?.model ?? null, approval: record?.approval ?? 'ask', endpointProfile: `${engine}-${record?.route ?? 'default'}`, adapter: `${engine}@1` };
}
/** The declarative plan's enabled steps, after the chat's own stage. */
export async function plannedIdentities(sessionId: string): Promise<MixedStageIdentity[]> {
  const own = await currentStageIdentity(sessionId);
  const plan = await getMixedMode(sessionId);
  const rest = (plan?.enabled ? plan.steps : []).filter(step => step.engine !== 'markscode').map((step): MixedStageIdentity => ({
    engine: step.engine, route: 'route' in step && step.route ? step.route : null, model: step.model, approval: step.approval,
    endpointProfile: `${step.engine}-${'route' in step && step.route ? step.route : 'default'}`, adapter: `${step.engine}@1`
  }));
  return [own, ...rest];
}
