/** A bounded, privacy-redacted history of observed approval cards for CEO diagnosis. */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readDurable, writeDurableNow } from './durable.js';
import { cooApprovalCardExcerpt } from './company-coo-approval.js';
import { redactSecretText } from './redaction.js';
import { practicalRisk } from './approval-practical-risk.js';
import type { ApprovalCardFacts } from './approval-wait.js';
import { cardApprovalKind } from './approval-grant-identity.js';
import type { ProjectApprovalScope, ProjectGrantMissReason } from './approval-project-grants.js';

const KEY = 'approval-card-diagnostics';
const LIFECYCLE_KEY = 'approval-approval-lifecycle';
const MAX = 200;
export const APPROVAL_ROUTES = ['blanket-project', 'blanket-seat', 'blanket-chat', 'global-until-restart', 'coo', 'ceo-click', 'held', 'retry'] as const;
const APPROVAL_RULES = ['project-grant','exact','blanket','global','coo','none'] as const;
const APPROVAL_RULE_RESULTS = ['matched','no-match','held'] as const;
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
  /** A digest of the full project/seat/tool/action tuple, never raw project ID or args. */
  grantKey: z.string().regex(/^[a-f0-9]{12}$/).optional(),
  connector: z.string().max(80).optional(),
  actionHash: z.string().regex(/^[a-f0-9]{12}$/).optional(),
  grantReason: z.enum(['no-tool','scope-mismatch','suspicious-not-opted',
    'already-used','storage-unavailable','inactive-grant','request-unsafe',
    'native-proof-missing','native-tool-mismatch','remembered','matched',
    'blanket-not-found','blanket-card-incomplete','blanket-suspicious','coo-not-owner','coo-held']).optional(),
  /** Principal and lineage are one-way digests; they identify a worker family without storing chat IDs. */
  principal: z.enum(['desktop','worker','api','unknown']).optional(),
  prime: z.string().regex(/^[a-f0-9]{12}$/).optional(),
  layout: z.enum(['structured','unrecognized','incomplete']).optional(),
  rule: z.enum(APPROVAL_RULES).optional(),
  ruleResult: z.enum(APPROVAL_RULE_RESULTS).optional(),
  ruleReason: z.string().regex(/^[a-z0-9_-]{1,40}$/).optional(),
  decision: decisionSchema.optional()
}).strict();
export type ApprovalDiagnosticRow = z.infer<typeof rowSchema>;
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12);
let queue: Promise<void> = Promise.resolve();
let lifecycleQueue: Promise<void> = Promise.resolve();
const last = new Map<string, string>();
const lastDecision = new Map<string, string>();

export function resetApprovalCardDiagnosticsForTests(): void {
  queue = Promise.resolve(); lifecycleQueue = Promise.resolve(); last.clear(); lastDecision.clear();
}

const lifecycleSchema = z.object({
  at: z.number().int().nonnegative(), chat: z.string().regex(/^[a-f0-9]{12}$/),
  card: z.string().regex(/^[a-f0-9]{12}$/),
  /** Full bounded card text after the existing secret redactor; raw secrets never enter audit. */
  cardText: z.string().max(14_000).optional(),
  phase: z.enum(['consent','token','click','revoke','open']),
  outcome: z.enum(['accepted','issued','clicked','dismissed','allowed','waiting-second-step','needs-ceo','not_confirmed',
    'card_changed','unavailable','already_pressed','expired','revoked','opened-in-browser']),
  actor: z.enum(['ceo','grant','coo','other']),
  choice: z.enum(['allow-once','chat','task','project','four-hours','seat','until-restart','global-until-restart','deny']).optional(),
  persistent: z.boolean().optional()
}).strict();
export type ApprovalLifecycleEvent = z.infer<typeof lifecycleSchema>;

/** A consent is not a minted token, and a token is not an observed host click.
 * No raw form value, native request identifier, secret or command is persisted.
 */
export function recordApprovalLifecycleEvent(conversationId: string, cardId: string,
  phase: ApprovalLifecycleEvent['phase'], outcome: ApprovalLifecycleEvent['outcome'],
  actor: ApprovalLifecycleEvent['actor'], now = Date.now(),
  choice?: ApprovalLifecycleEvent['choice'], persistent?: boolean, cardText?: string): Promise<void> {
  if (!/^[0-9a-f-]{8,64}$/i.test(conversationId) || !/^[A-Za-z0-9-]{8,64}$/.test(cardId))
    return Promise.reject(new Error('Invalid approval lifecycle identity'));
  const event = lifecycleSchema.parse({at:now,chat:digest(conversationId),card:digest(cardId),phase,outcome,actor,
    ...(choice ? {choice} : {}), ...(persistent === undefined ? {} : {persistent}),
    ...(cardText === undefined ? {} : {cardText:redactSecretText(cardText).slice(0,14_000)})});
  const next = lifecycleQueue.then(async () => {
    const raw = await readDurable<unknown>(LIFECYCLE_KEY);
    const parsed = z.array(lifecycleSchema).max(MAX).safeParse(raw ?? []);
    if (!parsed.success) throw new Error('Approval lifecycle history invalid');
    await writeDurableNow(LIFECYCLE_KEY,[...parsed.data,event].slice(-MAX));
  });
  lifecycleQueue = next.catch(() => undefined);
  return next;
}
export async function approvalLifecycleEvents(): Promise<ApprovalLifecycleEvent[]> {
  await lifecycleQueue;
  const raw=await readDurable<unknown>(LIFECYCLE_KEY);
  const parsed=z.array(lifecycleSchema).max(MAX).safeParse(raw ?? []);
  return parsed.success ? parsed.data : [];
}

export async function approvalCardDiagnostics(): Promise<ApprovalDiagnosticRow[]> {
  const raw = await readDurable<unknown>(KEY);
  const parsed = z.array(rowSchema).max(MAX).safeParse(raw ?? []);
  return parsed.success ? parsed.data : [];
}

/** Raw fields are never saved. The excerpt uses the existing audited redactor. */
export function recordApprovalCardDiagnostic(conversationId: string, card: ApprovalCardFacts | null,
  owner: { principal: 'desktop' | 'worker' | 'api' | 'unknown'; primeConversationId?: string } = { principal: 'unknown' }): Promise<void> {
  if (!/^[0-9a-f-]{8,64}$/i.test(conversationId)) return Promise.resolve();
  const chatKey = digest(conversationId);
  const fingerprint = digest(JSON.stringify([card?.id, card?.raw, card?.complete, card?.allow,
    card?.nativeRequestId, card?.structuredTool, owner.principal,
    owner.primeConversationId ? digest(owner.primeConversationId) : null]));
  const next = queue.then(async () => {
    if (last.get(chatKey) === fingerprint) return;
    const risk = card?.complete ? practicalRisk(card.raw ?? '', true) : 'card_truncated';
    const status = risk === 'card_truncated' ? 'truncated' : risk ?? 'complete';
    const kind = card ? cardApprovalKind(card) : null;
    const row: ApprovalDiagnosticRow = {
      at: Date.now(), chat: digest(conversationId), card: digest(card?.id ?? 'invalid'),
      tool: kind?.tool ?? 'unknown',
      allow: card?.allow ?? false, status,
      principal: owner.principal,
      ...(owner.primeConversationId ? { prime:digest(owner.primeConversationId) } : {}),
      layout: !card || card.complete === false ? 'incomplete' : card.structuredTool ? 'structured' : 'unrecognized',
      ...(kind ? {connector:kind.connector,actionHash:digest(kind.action)} : {grantReason:'no-tool' as const}),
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

/** Attach a bounded policy evaluation to the exact observed card row. */
export function recordApprovalRuleDiagnostic(conversationId: string, cardId: string,
  rule: ApprovalDiagnosticRow['rule'], result: ApprovalDiagnosticRow['ruleResult'],
  reason?: ApprovalDiagnosticRow['ruleReason']): Promise<void> {
  if (!/^[0-9a-f-]{8,64}$/i.test(conversationId) || !/^[A-Za-z0-9-]{8,64}$/.test(cardId) || !rule || !result)
    return Promise.resolve();
  const chat = digest(conversationId), card = digest(cardId);
  const next = queue.then(async () => {
    const rows = await approvalCardDiagnostics();
    const index = rows.findLastIndex(row => row.chat === chat && row.card === card);
    if (index < 0) return;
    const before = rows[index]!;
    const after = rowSchema.parse({...before,rule,ruleResult:result,...(reason ? {ruleReason:reason} : {})});
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    rows[index] = after;
    await writeDurableNow(KEY, rows.slice(-MAX));
  });
  queue = next.catch(() => undefined);
  return next;
}

/** Update an already-observed card without persisting project IDs, raw command,
 * approval request identity, connector credentials or free-form description. */
export function recordApprovalGrantDiagnostic(conversationId: string, cardId: string,
  scope: ProjectApprovalScope | null,
  reason: ProjectGrantMissReason | 'remembered' | 'matched'): Promise<void> {
  if (!/^[0-9a-f-]{8,64}$/i.test(conversationId) || !/^[A-Za-z0-9-]{8,64}$/.test(cardId))
    return Promise.resolve();
  const chat = digest(conversationId), card = digest(cardId);
  const next = queue.then(async () => {
    const rows = await approvalCardDiagnostics();
    const index = rows.findLastIndex(row => row.chat === chat && row.card === card);
    if (index < 0) return;
    const before = rows[index]!;
    const safe = scope ? {
      grantKey:digest(JSON.stringify([scope.projectId,scope.agent,scope.connector,scope.tool,scope.action,scope.slot,scope.setupProfileId])),
      connector:scope.connector,tool:scope.tool,actionHash:digest(scope.action)
    } : {};
    const after = rowSchema.parse({...before,...safe,grantReason:reason});
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    rows[index] = after;
    await writeDurableNow(KEY, rows.slice(-MAX));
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
    const parsed = decisionSchema.safeParse({ ...decision, at: now });
    // A suspicious CEO approval requires a persisted audit. Never report a
    // successful (deduplicated) write when validation prevented persistence.
    if (!parsed.success) throw new Error('Invalid approval decision audit');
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
    // Only deduplicate after storage confirms success: a failed first write
    // must not let a second consent bypass its required durable audit.
    lastDecision.set(chat + card, signature);
    if (lastDecision.size > MAX * 2) lastDecision.delete(lastDecision.keys().next().value!);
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
  const lifecycle = await approvalLifecycleEvents();
  return [
    'Chat Marks — últimos cartões de aprovação (dados redigidos)',
    ...entries.map(row => `${new Date(row.at).toISOString()} | chat ${row.chat} | cartão ${row.card} | origem ${row.principal ?? 'unknown'}${row.prime ? ` · prime ${row.prime}` : ''} | layout ${row.layout ?? 'unavailable'} | ferramenta ${row.tool} | conector ${row.connector ?? 'não comprovado'} | hash ação ${row.actionHash ?? 'indisponível'} | chave ${row.grantKey ?? 'indisponível'} | grant ${row.grantReason ?? 'sem avaliação'} | regra ${row.rule ?? 'sem avaliação'}/${row.ruleResult ?? 'sem resultado'}${row.ruleReason ? `/${row.ruleReason}` : ''} | ${row.status} | ${row.allow ? 'Allow disponível' : 'Allow indisponível'}${row.decision ? ` | ${row.decision.route}/${row.decision.decision}/${row.decision.reason}` : ''}\n  ${row.excerpt.join(' · ')}`),
    'Ciclo da aprovação: consentimento != token != clique; dismissed = cartão desapareceu, não prova aceite do provedor',
    ...lifecycle.map(row => `${new Date(row.at).toISOString()} | chat ${row.chat} | cartão ${row.card} | ${row.phase === 'open' && row.outcome === 'opened-in-browser' ? 'aberto no navegador' : `${row.phase}/${row.outcome}/${row.actor}`}${row.choice ? `/${row.choice}` : ''}${row.cardText ? `\n  cartão (segredos redigidos): ${row.cardText}` : ''}`)
  ].join('\n').slice(0, 150_000);
}
