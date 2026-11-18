/** Durable owner for generated workflows. Browser inputs are only transport receipts; they do
 * not own the workflow or the next-step decision. */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readDurable, writeDurableNow } from '../durable.js';

export const DEFAULT_PLAN_STEP_TIMEOUT_MS = 10 * 60_000;
export const MAX_PLAN_STEP_RETRIES = 2;
const STATE_NAME = 'plan-pipelines';
const STATE_VERSION = 1;
const stepSchema = z.object({
  id: z.string().uuid(), text: z.string().trim().min(1).max(16_000),
  state: z.enum(['pending', 'sent', 'completed', 'failed', 'paused']),
  attempts: z.number().int().min(0).max(MAX_PLAN_STEP_RETRIES + 1),
  inputId: z.string().uuid().optional(), deadlineAt: z.number().finite().nonnegative().optional(), error: z.string().max(1000).optional()
}).strict();
const pipelineSchema = z.object({
  id: z.string().uuid(), sessionId: z.string().min(8).max(64), objective: z.string().trim().min(1).max(12_000),
  currentConversationId: z.string().max(200).nullable(), timeoutMs: z.number().int().min(30_000).max(60 * 60_000),
  updatedAt: z.number().finite().nonnegative(), steps: z.array(stepSchema).min(1).max(12)
}).strict();
type Pipeline = z.infer<typeof pipelineSchema>;
type Saved = { version: number; pipelines: Pipeline[] };
const pipelines = new Map<string, Pipeline>();
let loaded = false;
let serial: Promise<void> = Promise.resolve();
function transact<T>(fn: () => Promise<T>): Promise<T> {
  const task = serial.then(fn, fn); serial = task.then(() => undefined, () => undefined); return task;
}
async function load() {
  if (loaded) return;
  const saved = await readDurable<Saved>(STATE_NAME);
  if (saved?.version === STATE_VERSION && Array.isArray(saved.pipelines)) for (const raw of saved.pipelines) {
    const parsed = pipelineSchema.safeParse(raw); if (parsed.success) pipelines.set(parsed.data.sessionId, parsed.data);
  }
  loaded = true;
}
async function persist() { await writeDurableNow(STATE_NAME, pipelines.size ? { version: STATE_VERSION, pipelines: [...pipelines.values()] } : null); }
function clone(p: Pipeline): Pipeline { return structuredClone(p); }

/** Installs one app-owned workflow for a durable session. */
export function createPlanPipeline(input: { sessionId: string; objective: string; steps: string[]; conversationId?: string | null; timeoutMs?: number }): Promise<Pipeline> {
  return transact(async () => {
    await load();
    const pipeline = pipelineSchema.parse({ id: randomUUID(), sessionId: input.sessionId, objective: input.objective.trim(),
      currentConversationId: input.conversationId ?? null, timeoutMs: input.timeoutMs ?? DEFAULT_PLAN_STEP_TIMEOUT_MS, updatedAt: Date.now(),
      steps: input.steps.map(text => ({ id: randomUUID(), text, state: 'pending', attempts: 0 })) });
    const previous = pipelines.get(input.sessionId); pipelines.set(input.sessionId, pipeline);
    try { await persist(); } catch (error) { if (previous) pipelines.set(input.sessionId, previous); else pipelines.delete(input.sessionId); throw error; }
    return clone(pipeline);
  });
}
export function getPlanPipeline(sessionId: string): Promise<Pipeline | null> {
  return transact(async () => { await load(); const p = pipelines.get(sessionId); return p ? clone(p) : null; });
}
/** C&R, slot migration and browser recovery transfer only the frontend binding. */
export function rebindPlanPipeline(sessionId: string, conversationId: string): Promise<boolean> {
  return transact(async () => {
    await load(); const p = pipelines.get(sessionId); if (!p) return false;
    const next = clone(p); next.currentConversationId = conversationId;
    for (const step of next.steps) if (step.state === 'sent') { step.state = 'paused'; delete step.deadlineAt; }
    next.updatedAt = Date.now(); pipelines.set(sessionId, next);
    try { await persist(); } catch (error) { pipelines.set(sessionId, p); throw error; }
    return true;
  });
}
/** Persists a browser handoff receipt and bounded timeout for exactly the next step. */
export function markPlanStepSent(sessionId: string, stepId: string, inputId: string, now = Date.now()): Promise<boolean> {
  return transact(async () => {
    await load(); const p = pipelines.get(sessionId); const step = p?.steps.find(s => s.id === stepId);
    if (!p || !step || step.state !== 'pending' || p.steps.find(s => s.state === 'sent')) return false;
    const next = clone(p); const target = next.steps.find(s => s.id === stepId)!;
    target.state = 'sent'; target.attempts++; target.inputId = inputId; target.deadlineAt = now + next.timeoutMs; next.updatedAt = now;
    pipelines.set(sessionId, next); try { await persist(); } catch (error) { pipelines.set(sessionId, p); throw error; } return true;
  });
}
/** Completion is explicit and advances no more than one step. */
export function completePlanStep(sessionId: string, stepId: string): Promise<boolean> {
  return transact(async () => {
    await load(); const p = pipelines.get(sessionId); if (!p) return false;
    const step = p.steps.find(s => s.id === stepId); if (!step || step.state !== 'sent') return false;
    const next = clone(p); const target = next.steps.find(s => s.id === stepId)!; target.state = 'completed'; delete target.deadlineAt; next.updatedAt = Date.now();
    pipelines.set(sessionId, next); try { await persist(); } catch (error) { pipelines.set(sessionId, p); throw error; } return true;
  });
}
export function expirePlanStep(sessionId: string, stepId: string, now = Date.now()): Promise<'missing' | 'waiting' | 'retry' | 'failed'> {
  return transact(async () => {
    await load(); const p = pipelines.get(sessionId); const step = p?.steps.find(s => s.id === stepId);
    if (!p || !step || step.state !== 'sent' || step.deadlineAt === undefined) return 'missing';
    if (step.deadlineAt > now) return 'waiting';
    const next = clone(p); const target = next.steps.find(s => s.id === stepId)!;
    target.state = target.attempts <= MAX_PLAN_STEP_RETRIES ? 'pending' : 'failed'; delete target.deadlineAt;
    target.error = target.state === 'failed' ? 'Step timed out after the retry limit.' : undefined; next.updatedAt = now;
    pipelines.set(sessionId, next); try { await persist(); } catch (error) { pipelines.set(sessionId, p); throw error; }
    return target.state === 'pending' ? 'retry' : 'failed';
  });
}
export function pausePlanPipeline(sessionId: string): Promise<boolean> {
  return transact(async () => { await load(); const p = pipelines.get(sessionId); if (!p) return false; const next = clone(p);
    for (const s of next.steps) if (s.state === 'pending' || s.state === 'sent') { s.state = 'paused'; delete s.deadlineAt; }
    next.updatedAt = Date.now(); pipelines.set(sessionId, next); try { await persist(); } catch (error) { pipelines.set(sessionId, p); throw error; } return true; });
}
export function resumePlanPipeline(sessionId: string): Promise<boolean> {
  return transact(async () => { await load(); const p = pipelines.get(sessionId); if (!p) return false; const next = clone(p);
    for (const s of next.steps) if (s.state === 'paused') s.state = 'pending';
    next.updatedAt = Date.now(); pipelines.set(sessionId, next); try { await persist(); } catch (error) { pipelines.set(sessionId, p); throw error; } return true; });
}
export function resetPlanPipelinesForTests() { pipelines.clear(); loaded = false; serial = Promise.resolve(); }
