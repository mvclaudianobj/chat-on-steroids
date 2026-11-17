import type { SessionSummary } from '../../src/shared/session.js';

/** Redacted renderer fixture derived from the read-only [Steve] session metadata. */
export const steveCompactSessionFixture: Partial<SessionSummary> = {
  id: '2026-09-02-test0001',
  title: '[Steve]',
  conversationId: '6afae18e-7964-83e8-b007-07af6fa239d2',
  chatIds: [
    '6af7c3bf-b4cc-83e9-a838-d09991facef2',
    '6af86f77-a88c-83e8-99bf-5eaf2bd103e2',
    '6af8a098-4a74-83e9-8886-26e60054df2f',
    '6af8a7b0-fdbc-83e8-8ec4-7cae1cad99cc',
    '6afa14b3-a698-83e8-a1e7-ed5c8251d172',
    '6afae18e-7964-83e8-b007-07af6fa239d2'
  ],
  events: 3474,
  userMessages: 58,
  toolCalls: 2025,
  endedAt: 1794873457566,
  activeTurnId: null,
  lastTurnOutcome: 'stalled',
  estimatedTokens: 3_315_634,
  contextTokens: 1_031_231,
  lastHandoffId: '2026-11-16-56a1c8e0',
  lastHandoffAt: 1794839907293,
  lastCommittedResumeHandoffId: '2026-11-16-710874a9',
  finishTurn: {
    turnId: 'g-1r3f7sol3pqut-0-1',
    conversationId: '6afae18e-7964-83e8-b007-07af6fa239d2',
    startedAt: 1794866397033,
    notified: false,
    released: false,
    decisionRevision: null,
    workSeq: 5279,
    decisionSeq: 0,
    decisionInputRevision: null
  },
  agents: ['prime'],
  origin: { kind: 'desktop', fromSessionId: null, agentId: null, task: '' }
};

/** The current saved brief is app-generated fallback and must not be promoted as a complete model brief. */
export const steveLatestHandoffFixture = {
  id: '2026-11-16-56a1c8e0',
  notes: ['App-generated fallback from the durable session history; model brief incomplete'],
  sourceConversationId: '6afae18e-7964-83e8-b007-07af6fa239d2',
  sourceGeneration: 6,
  sourceTurnId: null,
  sourceEvents: 2996,
  sourceTokens: 2_774_640
} as const;

/** The durable continuation journal currently has no open entry for this session. */
export const steveContinuationFixture = { pending: false, sessionEntryCount: 0 } as const;
