/**
 * Connects the Mixed runtime (runtime.ts) to the app: engine registry, session store, the app-written
 * brief of account migration, Compact & Resume ownership and the browser input path. Kept apart so
 * the runtime stays testable with plain ports. The only external effects are `createAgentChat`,
 * the engine's own `send` and `sendDesktopInput`, each reached after the runtime's grant/consent/fence.
 */
import { durableRecoveryBrief } from '../session/handoff.js';
import { fitBrief, MIGRATION_BRIEF_FULL_CHARS } from '../../shared/account-migration.js';
import { continuationForSession } from '../session/continuation.js';
import { getSession, readEvents, readRecentEvents, onCommittedTurnEnd } from '../session/store.js';
import { sendDesktopInput } from '../session/start-input.js';
import { listInputs } from '../session/input.js';
import { accountMigrationBusy } from '../bridge.js';
import { createAgentChat, engineForChat, listAgentEngines } from '../agent-engine/registry.js';
import { chatEngine, storedChatRecord } from '../agent-engine/ledger.js';
export { currentStageIdentity, plannedIdentities } from './runtime-plan.js';
import { considerMixedEngineFailure, configureMixedRuntime, recoverMixedRuntime, type MixedPorts } from './runtime.js';
import type { AgentEngineId } from '../../shared/agent-engine.js';
import type { MixedBudget } from '../../shared/mixed-runtime.js';
import { logInfo } from '../logger.js';
import { mainText } from '../main-texts.js';
import { BrowserWindow, dialog } from 'electron';

const MARK = (key: string): string => `[Chat Marks handoff ${key}]`;
/** Usage owns budget. Without its measured snapshot, no CLI create/send is allowed. */
let budget: MixedBudget = { read: async () => ({ state: 'unknown', source: 'usage-not-configured' }) };
export function setMixedBudget(next: MixedBudget): void { budget = next; }

export const mixedHostPorts: MixedPorts = {
  now: () => Date.now(),
  async available(identity) {
    if (identity.engine === 'chatgpt') return { ok: true };
    const row = (await listAgentEngines()).find(item => item.id === identity.engine);
    if (!row || !row.enabled) return { ok: false, reason: 'engine_unavailable' };
    if (!row.available) {
      // Engine status that does not prove a specific cause cannot trigger
      // automatic failover. Quota, 429 and billing limits are never fallback.
      if (/429|rate.?limit|quota|usage.?limit|billing|credit/i.test(row.detail)) return { ok: false, reason: 'quota' };
      if (/sign|login|auth/i.test(row.detail)) return { ok: false, reason: 'not_signed_in' };
      if (/ECONNREFUSED|ENOTFOUND|offline|network|connection refused/i.test(row.detail)) return { ok: false, reason: 'network' };
      return { ok: false, reason: 'unknown' };
    }
    return { ok: true };
  },
  async buildBrief(sessionId) {
    const text = await durableRecoveryBrief(sessionId, {
      heading: 'MIXED MODE HANDOFF BRIEF — assembled by Chat Marks from the durable session history.\n' +
        'The previous engine of this chat is handing over. This is a bounded extraction of durable evidence, not a claim that all work succeeded. ' +
        'Continue the latest unfinished user request; inspect the repository and logs for anything omitted. No attachments were included.\n\n',
      files: true, scale: 1
    });
    return fitBrief(text, MIGRATION_BRIEF_FULL_CHARS).text;
  },
  async busy(sessionId) {
    const summary = await getSession(sessionId);
    if (summary && accountMigrationBusy(summary)) return 'a turn, tool or approval is open';
    if ((await storedChatRecord(sessionId))?.openTurn) return 'an API turn is open';
    return null;
  },
  continuationOpen: sessionId => continuationForSession(sessionId) !== null,
  async create(identity, reserved, sessionId) {
    const summary = await getSession(sessionId);
    const view = await createAgentChat(identity.engine as AgentEngineId, {
      projectId: summary?.projectId ?? null, sessionId: reserved,
      ...(identity.model ? { model: identity.model } : {}), ...(identity.route ? { route: identity.route } : {})
    });
    return { physicalSessionId: view.sessionId, conversationId: null };
  },
  async exists(physicalSessionId) { return (await chatEngine(physicalSessionId)) !== null; },
  async send(segment, brief, key) {
    const text = `${MARK(key)}\n${brief}`;
    if (segment.identity.engine === 'chatgpt') {
      await sendDesktopInput({ id: key, sessionId: segment.physicalSessionId, text, mode: 'auto', dueAt: Date.now(), model: null, reasoningEffort: null });
      return;
    }
    await (await engineForChat(segment.physicalSessionId!)).send(segment.physicalSessionId!, text);
  },
  async delivered(segment, key) {
    if (!segment.physicalSessionId) return false;
    if (segment.identity.engine === 'chatgpt') return (await listInputs()).some(entry => entry.id === key);
    try {
      const events = await readEvents(segment.physicalSessionId);
      return events.some(event => event.kind === 'user_message' && (event.authoredText ?? event.message.text).includes(MARK(key)));
    } catch { return 'unknown'; }
  },
  // Explicit native human decision. No visible app window means no consent;
  // cancel/close/default refuse. The complete bounded brief stays local to the dialog.
  async consent(preview) {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(item => !item.isDestroyed());
    if (!window || window.isDestroyed()) return false;
    const from = `${preview.from.engine} / ${preview.from.endpointProfile}`;
    const to = `${preview.to.engine} / ${preview.to.endpointProfile}`;
    const answer = await dialog.showMessageBox(window, {
      type: 'warning', title: mainText('Chat Marks — Mixed Mode'),
      message: mainText('Review the complete handoff before sending it to another engine'),
      detail: mainText('Source: {0}\nDestination: {1}\nModel: {2}\n\nThe following exact payload will be transferred. Attachments are not included.\n\n{3}')
        .replace('{0}', () => from).replace('{1}', () => to)
        .replace('{2}', () => preview.to.model ?? mainText('account default')).replace('{3}', () => preview.brief),
      buttons: [mainText('Cancel'), mainText('Approve this transfer')], defaultId: 0, cancelId: 0, noLink: true
    });
    return answer.response === 1;
  },
  // The journal is the authority of the active segment; the engine ledger already holds each physical chat.
  project: async () => undefined,
  budget: { read: identity => budget.read(identity) },
  notify: (sessionId, notice) => { logInfo(`mixed-mode: ${sessionId} — ${notice}`); }
};

export async function installMixedRuntime(): Promise<void> {
  configureMixedRuntime(mixedHostPorts);
  await recoverMixedRuntime();
  // A committed failed turn is observed once, without polling or changing the
  // engine adapter's execution lifetime. Wait for its ledger openTurn to close.
  onCommittedTurnEnd((sessionId, _conversationId, event) => {
    if (event.outcome !== 'failed' || !event.turnId) return;
    setImmediate(() => {
      void (async () => {
        const session = await getSession(sessionId);
        if (!session || session.activeTurnId || session.lastTurnOutcome !== 'failed' ||
            (await storedChatRecord(sessionId))?.openTurn) return;
        const latest = await readRecentEvents(sessionId, 24, { kinds: ['turn_end', 'chat_error'] });
        const end = [...latest].reverse().find(row => row.kind === 'turn_end');
        if (!end || end.turnId !== event.turnId) return;
        // An explicit provider limit is not evidence of engine failure.
        if (latest.some(row => row.kind === 'chat_error' && row.turnId === event.turnId &&
            /429|rate.?limit|quota|usage.?limit|billing|credit/i.test(row.message.text))) return;
        await considerMixedEngineFailure(sessionId, event.outcome);
      })().catch(error => logInfo(`mixed-mode: auto failover withheld (${error instanceof Error ? error.message : String(error)})`));
    });
  });
}
