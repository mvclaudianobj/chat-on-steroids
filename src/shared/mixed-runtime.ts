import { z } from 'zod';
import { AGENT_ENGINE_ROUTES } from './agent-engine.js';

/** Durable journal of the Mixed Mode runtime (contract: .private/reports/mixed-mode-runtime-contract-2150.md). */
export const MIXED_RUNTIME_STATE = 'marks-mixed-runtime';

export const MIXED_SEGMENT_STATES = ['planned', 'authorized', 'created', 'active', 'handed-off', 'returned', 'failed'] as const;
export const MIXED_PHASES = ['prepared', 'consented', 'boundary-ok', 'target-created', 'committed', 'dispatching', 'dispatched', 'held', 'aborted'] as const;
export type MixedPhase = typeof MIXED_PHASES[number];
export type MixedSegmentState = typeof MIXED_SEGMENT_STATES[number];

/** Why an engine may be skipped. Only these prove unavailability; rate limits and quota never do. */
export const MIXED_PROVEN_UNAVAILABLE = ['engine_unavailable', 'not_signed_in', 'network'] as const;
export type MixedProvenUnavailable = typeof MIXED_PROVEN_UNAVAILABLE[number];
export type MixedUnavailableReason = MixedProvenUnavailable | 'rate_limited' | 'quota' | 'unknown';
export type MixedTrigger = 'manual' | 'failover' | 'return';

const identitySchema = z.object({
  engine: z.string().min(1).max(40), route: z.enum(AGENT_ENGINE_ROUTES).nullable(), model: z.string().max(200).nullable(),
  approval: z.enum(['ask', 'auto']), endpointProfile: z.string().max(120), adapter: z.string().max(80)
}).strict();
export type MixedStageIdentity = z.infer<typeof identitySchema>;

const segmentSchema = z.object({
  segmentId: z.string().min(1).max(80), index: z.number().int().min(0).max(16), identity: identitySchema, identityHash: z.string().length(64),
  physicalSessionId: z.string().max(120).nullable(), conversationId: z.string().max(160).nullable(),
  state: z.enum(MIXED_SEGMENT_STATES), updatedAt: z.number().int()
}).strict();
export type MixedSegment = z.infer<typeof segmentSchema>;

const transitionSchema = z.object({
  transitionId: z.string().min(1).max(80), from: z.string().max(80), to: z.string().max(80), trigger: z.enum(['manual', 'failover', 'return']),
  reason: z.string().max(300), phase: z.enum(MIXED_PHASES), briefDigest: z.string().max(64).nullable(), identityHash: z.string().length(64),
  skipped: z.array(z.object({ segmentId: z.string().max(80), reason: z.string().max(80) }).strict()).max(16),
  reservedSessionId: z.string().max(120).nullable(), error: z.string().max(300).nullable(), at: z.number().int()
}).strict();
export type MixedTransition = z.infer<typeof transitionSchema>;

/** Revocable plan authorisation and exact, destination-bound previews the person accepted. */
const grantSchema = z.object({
  planHash: z.string().length(64), identityHashes: z.array(z.string().length(64)).max(16), actor: z.string().max(80),
  issuedAt: z.number().int(), expiresAt: z.number().int(), revokedAt: z.number().int().nullable(),
  // Older journals have no previews. A change to the source/target or brief needs fresh consent.
  consents: z.array(z.object({
    fromSegmentId: z.string().min(1).max(80), toSegmentId: z.string().min(1).max(80),
    briefDigest: z.string().length(64), approvedAt: z.number().int()
  }).strict()).max(32).optional()
}).strict();
export type MixedGrant = z.infer<typeof grantSchema>;

export const mixedJournalSchema = z.object({
  version: z.literal(1), sessionId: z.string().min(1).max(80), rev: z.number().int().min(0),
  activeSegmentId: z.string().max(80), segments: z.array(segmentSchema).min(1).max(16),
  transitions: z.array(transitionSchema).max(60), grant: grantSchema.nullable()
}).strict();
export type MixedJournal = z.infer<typeof mixedJournalSchema>;
export const mixedRuntimeStoreSchema = z.record(z.string(), mixedJournalSchema);

/** What the "Uso" quota agent plugs in. `unknown` and `exhausted` block create/send of that segment. */
export type MixedBudgetState = 'ok' | 'low' | 'exhausted' | 'unknown';
export interface MixedBudget { read(identity: MixedStageIdentity): Promise<{ state: MixedBudgetState; source: string }>; }

/** What the sidebar/header and the result notice show for one logical chat. */
export interface MixedRuntimeView {
  sessionId: string; activeSegmentId: string; activeEngine: string; segmentCount: number;
  authorized: boolean; held: { transitionId: string; error: string | null } | null;
  lastNotice: string | null;
  /** Stable structured projection: renderer translates the notice in its own language. */
  lastSwitch?: { fromEngine: string; toEngine: string; trigger: MixedTrigger } | null;
}
export type MixedSwitchResult =
  | { ok: true; notice: string; segmentId: string; transitionId: string }
  | { ok: false; code: MixedBlockCode; reason: string };
export type MixedBlockCode = 'no_plan' | 'not_authorized' | 'consent_denied' | 'busy' | 'continuation_open' | 'no_target' | 'budget' | 'held' | 'revoked' | 'ambiguous';
