/** API control of the existing CLI automation driver and ChatGPT scheduled runs. */
import { z } from 'zod';
import { AUTOMATION_KINDS, MAX_INTERVAL_MS, MAX_PROMPT_CHARS, MAX_TURNS_LIMIT } from '../shared/cli-automation.js';
import { isApiConversationId } from '../shared/api-chat.js';
import { automationDriver } from './api-chat/automation.js';
import { withAutomationRequest } from './control-automation-idempotency.js';
import { RequestError } from './control-request-error.js';
import { logInfo } from './logger.js';
import { listSchedules, runScheduleNow, saveSchedule, scheduleRepeatSchema, setSchedulePaused } from './scheduled-runs.js';
import { deliveryProof, enqueueInput, listInputs } from './session/input.js';
import { getSession } from './session/store.js';

const ROUTE = /^\/v1\/sessions\/([0-9a-z-]{8,64})\/automation(?:\/(pause|run))?$/;
const uuid = z.string().uuid();
const begin = z.discriminatedUnion('kind', [
  z.object({ id: uuid, kind: z.literal('scheduled'), text: z.string().trim().min(1).max(200_000),
    repeat: scheduleRepeatSchema, until: z.number().int().nonnegative().nullable(), catchUp: z.boolean().optional() }).strict(),
  z.object({ id: uuid, kind: z.enum(AUTOMATION_KINDS), prompt: z.string().trim().min(1).max(MAX_PROMPT_CHARS),
    maxTurns: z.number().int().min(1).max(MAX_TURNS_LIMIT), intervalMs: z.number().int().min(0).max(MAX_INTERVAL_MS),
    firstRunAt: z.number().int().nonnegative().nullable() }).strict()
]);
const pause = z.object({ id: uuid, paused: z.boolean() }).strict();
const run = z.object({ id: uuid }).strict();

export const isAutomationActionPath = (route: string): boolean =>
  /^\/v1\/sessions\/[^/]+\/automation(?:\/(pause|run))?$/.test(route);

function decode<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) throw new RequestError(400, 'invalid_body');
  return parsed.data;
}

export async function serveAutomationAction(route: string, body: unknown, allowed: () => void): Promise<{ status: number; body: unknown } | undefined> {
  const match = ROUTE.exec(route);
  if (!match) return undefined;
  const sessionId = match[1]!;
  const action = match[2];
  const input = action === 'pause' ? decode(pause, body) : action === 'run' ? decode(run, body) : decode(begin, body);
  const session = await getSession(sessionId);
  if (!session) throw new RequestError(404, 'session_not_found');
  if (session.origin?.kind === 'worker' || session.origin?.kind === 'helper') throw new RequestError(409, 'session_not_controllable');
  if (!session.conversationId || session.archivedAt) throw new RequestError(409, 'session_not_controllable');
  const api = isApiConversationId(session.conversationId);
  if (!action && ((input as z.infer<typeof begin>).kind === 'scheduled') === api)
    throw new RequestError(409, 'automation_engine_mismatch');
  allowed();

  const receipt = await withAutomationRequest(input.id, { route, sessionId, input }, async () => {
    allowed();
    if (!action) {
      const creation = input as z.infer<typeof begin>;
      if (creation.kind === 'scheduled') {
        const existing = (await listSchedules()).find(row => row.sessionId === sessionId);
        if (existing && !existing.paused) throw new RequestError(409, 'automation_already_active');
        const record = await saveSchedule({ sessionId, text: creation.text, repeat: creation.repeat,
          until: creation.until, catchUp: creation.catchUp });
        logInfo('control API: scheduled run configured for ' + sessionId);
        return { sessionId, operation: 'create', accepted: !!record };
      }
      const record = await automationDriver().start(sessionId, { kind: creation.kind, prompt: creation.prompt,
        maxTurns: creation.maxTurns, intervalMs: creation.intervalMs, firstRunAt: creation.firstRunAt });
      logInfo('control API: API automation created for ' + sessionId);
      return { sessionId, operation: 'create', accepted: !!record };
    }
    if (action === 'pause') {
      const request = input as z.infer<typeof pause>;
      if (api) {
        const driver = automationDriver();
        const current = await driver.get(sessionId);
        if (!current || current.status === 'done' || current.status === 'stopped') throw new RequestError(404, 'automation_not_found');
        if ((current.status === 'paused') !== request.paused)
          await driver.control(sessionId, request.paused ? 'pause' : 'resume');
      } else {
        const current = (await listSchedules()).find(row => row.sessionId === sessionId);
        if (!current) throw new RequestError(404, 'automation_not_found');
        if (current.paused !== request.paused) await setSchedulePaused(sessionId, request.paused);
      }
      logInfo('control API: automation pause setting changed for ' + sessionId);
      return { sessionId, operation: request.paused ? 'pause' : 'resume', accepted: true };
    }
    if (api) {
      const driver = automationDriver();
      const current = await driver.get(sessionId);
      if (!current || current.status !== 'active') throw new RequestError(409, 'automation_not_active');
      await driver.runNow(sessionId);
    } else {
      const current = (await listSchedules()).find(row => row.sessionId === sessionId);
      if (!current || current.paused) throw new RequestError(409, 'automation_not_active');
      const queued = await runScheduleNow(sessionId, Date.now(), {
        session: async id => {
          const row = await getSession(id);
          return row ? { id: row.id, conversationId: row.conversationId ?? null, activeTurnId: row.activeTurnId ?? null } : null;
        }, enqueue: (request, options) => enqueueInput(request, undefined, options),
        inputs: async () => (await listInputs()).map(row => ({ id: row.id, state: row.state, deliveredAt: row.deliveredAt, scheduled: row.scheduled,
          sendAuthorizedAt: row.sendAuthorizedAt, deliveryProof: deliveryProof(row) })), log: logInfo
      });
      if (!queued) throw new RequestError(409, 'automation_not_active');
    }
    logInfo('control API: automation run requested for ' + sessionId);
    return { sessionId, operation: 'run', accepted: true };
  });
  return { status: action === 'run' ? 202 : 200, body: receipt };
}
