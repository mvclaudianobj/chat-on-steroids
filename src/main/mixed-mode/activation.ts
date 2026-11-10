/** A native-window yes is a plan grant only for the exact engines/models displayed. */
import type { MixedStageIdentity } from '../../shared/mixed-runtime.js';
import { plannedIdentities } from './runtime-plan.js';

export async function requireMixedActivationConsent(
  sessionId: string,
  confirm: (stages: readonly MixedStageIdentity[]) => Promise<boolean>,
  read: (sessionId: string) => Promise<MixedStageIdentity[]> = plannedIdentities
): Promise<MixedStageIdentity[]> {
  const before = await read(sessionId);
  if (before.length < 2) throw new Error('Mixed Mode needs at least two stages');
  if (!(await confirm(before))) throw new Error('Native Mixed Mode activation denied');
  const after = await read(sessionId);
  if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error('Mixed Mode plan changed during consent');
  return after;
}
