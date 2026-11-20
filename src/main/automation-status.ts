import type { AutomationSummary } from '../shared/cli-automation.js';
import type { SessionSummary } from '../shared/session.js';
import { automationDriver } from './api-chat/automation.js';
import { goalArmedFor, goalSwitchFor, snapshotGoalObjectives, snapshotGoalSwitches } from './goal.js';
import { findSessionByConversation } from './session/store.js';
import { isApiConversationId } from '../shared/api-chat.js';
import { sessionActiveTurnFor, sessionControlsFor } from './bridge.js';
import { listScheduleItems } from './scheduled-runs.js';
import { deliveryProof, listInputs } from './session/input.js';
import { getSession } from './session/store.js';

export interface AutomationStatusIndex {
  bySession: Record<string, AutomationSummary>;
  activeCount: number;
  total: number;
}

/** A bounded projection of the existing automation owners for chat lists and status APIs. */
export async function automationStatusIndex(sessionIds?: ReadonlySet<string>): Promise<AutomationStatusIndex> {
  const bySession: Record<string, AutomationSummary> = Object.create(null);
  const cliRows = await automationDriver().list();
  for (const row of cliRows) bySession[row.sessionId] = row;

  // The ChatGPT scheduler is a separate owner; include its already durable
  // records rather than assuming an armed Goal switch represents a schedule.
  const scheduled = await listScheduleItems(Date.now(), {
    session: async id => { const session = await getSession(id); return session ? { id, title: session.title } : null; },
    inputs: async () => (await listInputs()).map(row => ({ id: row.id, state: row.state, deliveredAt: row.deliveredAt, scheduled: row.scheduled,
      sendAuthorizedAt: row.sendAuthorizedAt, deliveryProof: deliveryProof(row) })),
    log: () => undefined
  });
  for (const row of scheduled) {
    if (sessionIds && !sessionIds.has(row.sessionId)) continue;
    if (bySession[row.sessionId]) continue;
    bySession[row.sessionId] = { sessionId: row.sessionId, kind: 'schedule',
      status: row.paused ? 'paused' : 'active', nextRunAt: row.nextRunAt,
      turns: 0, maxTurns: 0, running: false };
  }

  const conversations = new Set<string>();
  for (const row of snapshotGoalSwitches().switches) {
    if (row.role !== 'decision' && row.enabled) conversations.add(row.conversationId);
  }
  for (const row of snapshotGoalObjectives().objectives) {
    if (goalArmedFor(row.conversationId)) conversations.add(row.conversationId);
  }
  const bindings = await Promise.all([...conversations].map(async conversationId => ({
    conversationId,
    session: await findSessionByConversation(conversationId, { requireUnique: true }).catch(() => null)
  })));
  for (const { conversationId, session } of bindings) {
    if (!session || session.archivedAt || isApiConversationId(session.conversationId)) continue;
    const control = goalSwitchFor(conversationId);
    if (!goalArmedFor(conversationId)) continue;
    let nextRunAt: number | null = null;
    // An old persisted turn start is not current provider activity.
    let running = Boolean(sessionActiveTurnFor(session));
    if (sessionIds?.has(session.id)) {
      const controls = await sessionControlsFor(session.id).catch(() => null);
      if (!goalArmedFor(conversationId)) continue;
      nextRunAt = controls?.goalWait?.until ?? null;
      running = Boolean(controls?.activeTurnId);
    }
    bySession[session.id] = {
      sessionId: session.id, kind: control.mode, status: 'active', nextRunAt,
      turns: 0, maxTurns: 0, running
    };
  }

  const values = Object.values(bySession);
  return { bySession, activeCount: values.filter(row => row.status === 'active').length, total: values.length };
}

/** The renderer's session list is a projection; never persist this state into session metadata. */
export function attachAutomationSummary<T extends SessionSummary>(summary: T, index: AutomationStatusIndex): T & { automation?: AutomationSummary } {
  const automation = index.bySession[summary.id];
  return automation ? { ...summary, automation } : summary;
}
