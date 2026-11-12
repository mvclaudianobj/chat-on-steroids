/**
 * Durable at-most-once admission for automation control requests. A crash after
 * claiming the id makes its outcome uncertain, so replay is refused instead
 * of starting an automation or sending a scheduled message twice.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readDurable, writeDurableNow } from './durable.js';
import { RequestError } from './control-request-error.js';

const STATE = 'control-automation-requests';
const MAX_RECORDS = 300;
const RETAIN_MS = 30 * 24 * 60 * 60_000;
const rowSchema = z.object({
  id: z.string().uuid(), hash: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.enum(['claimed', 'done']), at: z.number().int().nonnegative(),
  result: z.object({ sessionId: z.string().max(64), operation: z.string().max(24), accepted: z.boolean() }).strict().optional()
}).strict();
const schema = z.object({ version: z.literal(1), requests: z.array(rowSchema).max(MAX_RECORDS) }).strict();
type Receipt = z.infer<typeof rowSchema>;
let chain: Promise<unknown> = Promise.resolve();

async function load(): Promise<Receipt[]> {
  const raw = await readDurable<unknown>(STATE, { strict: true });
  const parsed = schema.safeParse(raw ?? { version: 1, requests: [] });
  if (!parsed.success) throw new RequestError(409, 'automation_ledger_unreadable');
  return parsed.data.requests;
}
const save = (requests: Receipt[]) => writeDurableNow(STATE, { version: 1, requests });

export interface AutomationReceipt { sessionId: string; operation: string; accepted: boolean; replayed?: boolean }

/** Serial admission includes the actual owner action so concurrent retries cannot overlap. */
export function withAutomationRequest(id: string, payload: unknown,
  operation: () => Promise<Omit<AutomationReceipt, 'replayed'>>): Promise<AutomationReceipt> {
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const task = chain.then(async () => {
    const records = await load();
    const previous = records.find(row => row.id === id);
    if (previous) {
      if (previous.hash !== hash) throw new RequestError(409, 'id_conflict');
      if (previous.state !== 'done' || !previous.result) throw new RequestError(409, 'automation_outcome_uncertain');
      return { ...previous.result, replayed: true };
    }
    const now = Date.now();
    const retained = records.filter(row => row.at >= now - RETAIN_MS).slice(-(MAX_RECORDS - 1));
    const claimed: Receipt = { id, hash, state: 'claimed', at: now };
    await save([...retained, claimed]);
    // A failure here leaves the claim on disk; never repeat an ambiguous send on retry.
    const result = await operation();
    await save([...retained, { ...claimed, state: 'done', result }]);
    return { ...result, replayed: false };
  });
  chain = task.catch(() => undefined);
  return task;
}
