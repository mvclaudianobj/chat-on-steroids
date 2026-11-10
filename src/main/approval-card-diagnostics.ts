/** A bounded, privacy-redacted history of observed approval cards for CEO diagnosis. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readDurable, writeDurableNow } from './durable.js';
import { cooApprovalCardExcerpt } from './company-coo-approval.js';
import { redactSecretText } from './redaction.js';
import { practicalRisk } from './approval-practical-risk.js';
import type { ApprovalCardFacts } from './approval-wait.js';

const KEY = 'approval-card-diagnostics';
const MAX = 200;
export const APPROVAL_ROUTES = ['blanket-project', 'blanket-seat', 'blanket-chat', 'coo', 'ceo-click', 'held', 'retry'] as const;
const decisionSchema = z.object({
  origin: z.enum(['desktop', 'worker', 'api']),
  route: z.enum(APPROVAL_ROUTES),
  decision: z.enum(['approved', 'declined', 'held']),
  /** Bounded category word only: never command, path or card text. */
  reason: z.string().regex(/^[a-z0-9_-]{1,40}$/),
  by: z.enum(['grant', 'coo', 'ceo', 'none']),
  at: z.number().int().nonnegative()
}).strict();
export type ApprovalDecisionRecord = z.infer<typeof decisionSchema>;
const rowSchema = z.object({
  at: z.number().int().nonnegative(),
  chat: z.string().regex(/^[a-f0-9]{12}$/),
  card: z.string().regex(/^[a-f0-9]{12}$/),
  tool: z.string().max(80),
  allow: z.boolean(),
  status: z.enum(['complete', 'truncated', 'secrets', 'disaster']),
  excerpt: z.array(z.string().max(300)).max(8),
  decision: decisionSchema.optional()
}).strict();
export type ApprovalDiagnosticRow = z.infer<typeof rowSchema>;
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12);
let queue: Promise<void> = Promise.resolve();
const last = new Map<string, string>();
const lastDecision = new Map<string, string>();

export function resetApprovalCardDiagnosticsForTests(): void { queue = Promise.resolve(); last.clear(); lastDecision.clear(); }

export async function approvalCardDiagnostics(): Promise<ApprovalDiagnosticRow[]> {
  const raw = await readDurable<unknown>(KEY);
  const parsed = z.array(rowSchema).max(MAX).safeParse(raw ?? []);
  return parsed.success ? parsed.data : [];
}

/** Raw fields are never saved. The excerpt uses the existing audited redactor. */
export function recordApprovalCardDiagnostic(conversationId: string, card: ApprovalCardFacts | null): Promise<void> {
  if (!/^[0-9a-f-]{8,64}$/i.test(conversationId)) return Promise.resolve();
  const chatKey = digest(conversationId);
  const fingerprint = digest(JSON.stringify([card?.id, card?.raw, card?.complete, card?.allow]));
  const next = queue.then(async () => {
    if (last.get(chatKey) === fingerprint) return;
    const risk = card?.complete ? practicalRisk(card.raw ?? '', true) : 'card_truncated';
    const status = risk === 'card_truncated' ? 'truncated' : risk ?? 'complete';
    const toolLines = card?.lines.map(line => /^Tool:\s*([a-z][a-z0-9_.-]{0,79})$/i.exec(line.trim())).filter(Boolean) ?? [];
    const row: ApprovalDiagnosticRow = {
      at: Date.now(), chat: digest(conversationId), card: digest(card?.id ?? 'invalid'),
      tool: toolLines.length === 1
        ? (toolLines[0]![1]!.toLowerCase() === 'command_exec' ? 'exec_command' : toolLines[0]![1]!.toLowerCase())
        : 'unknown',
      allow: card?.allow ?? false, status,
      excerpt: card ? cooApprovalCardExcerpt(card.lines, redactSecretText) : []
    };
    const previous = await approvalCardDiagnostics();
    await writeDurableNow(KEY, [...previous, row].slice(-MAX));
    last.set(chatKey, fingerprint);
    if (last.size > MAX) last.delete(last.keys().next().value!);
  });
  queue = next.catch(() => undefined);
  return next;
}

/** Attach the decision to the card's row (once per identical outcome), or append a minimal row. */
export function recordApprovalDecision(conversationId: string, cardId: string,
  decision: Omit<ApprovalDecisionRecord, 'at'>, now = Date.now()): Promise<void> {
  if (!/^[0-9a-f-]{8,64}$/i.test(conversationId) || !cardId) return Promise.resolve();
  const chat = digest(conversationId), card = digest(cardId);
  // Cheap in-memory repeat filter: the bridge re-evaluates a waiting card on every poll.
  const signature = `${decision.route}|${decision.decision}|${decision.reason}`;
  if (lastDecision.get(chat + card) === signature) return Promise.resolve();
  const next = queue.then(async () => {
    lastDecision.set(chat + card, signature);
    if (lastDecision.size > MAX * 2) lastDecision.delete(lastDecision.keys().next().value!);
    const parsed = decisionSchema.safeParse({ ...decision, at: now });
    if (!parsed.success) return;
    const rows = await approvalCardDiagnostics();
    let index = -1;
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.chat === chat && rows[i]!.card === card) { index = i; break; }
    if (index >= 0) {
      const previous = rows[index]!.decision;
      if (previous && previous.route === decision.route && previous.decision === decision.decision &&
          previous.reason === decision.reason) return;
      rows[index] = { ...rows[index]!, decision: parsed.data };
    } else {
      rows.push({ at: now, chat, card, tool: 'unknown', allow: true, status: 'complete', excerpt: [], decision: parsed.data });
    }
    await writeDurableNow(KEY, rows.slice(-MAX));
  });
  queue = next.catch(() => undefined);
  return next;
}

export interface ApprovalDecisionSummary {
  /** Counts over the last hour. */
  auto: number; ceo: number; held: number;
  recent: Array<ApprovalDecisionRecord & { tool: string }>;
}
export async function approvalDecisionSummary(now = Date.now()): Promise<ApprovalDecisionSummary> {
  await queue;
  const rows = (await approvalCardDiagnostics()).filter(row => row.decision);
  const hour = rows.filter(row => now - row.decision!.at < 3_600_000 && row.decision!.at <= now + 60_000);
  const count = (test: (d: ApprovalDecisionRecord) => boolean) => hour.filter(row => test(row.decision!)).length;
  return {
    auto: count(d => d.by === 'grant' || d.by === 'coo'),
    ceo: count(d => d.by === 'ceo'),
    held: count(d => d.route === 'held'),
    recent: rows.map(row => ({ ...row.decision!, tool: row.tool })).sort((a, b) => b.at - a.at).slice(0, 8)
  };
}

export async function copyableApprovalCardDiagnostics(): Promise<string> {
  await queue;
  const entries = await approvalCardDiagnostics();
  return [
    'Chat Marks — últimos cartões de aprovação (dados redigidos)',
    ...entries.map(row => `${new Date(row.at).toISOString()} | chat ${row.chat} | cartão ${row.card} | ferramenta ${row.tool} | ${row.status} | ${row.allow ? 'Allow disponível' : 'Allow indisponível'}${row.decision ? ` | ${row.decision.route}/${row.decision.decision}/${row.decision.reason}` : ''}\n  ${row.excerpt.join(' · ')}`)
  ].join('\n').slice(0, 150_000);
}
