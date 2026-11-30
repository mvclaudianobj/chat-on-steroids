/**
 * Local-only Brain extraction. There is no model classifier here: reject
 * ambiguous prose and save only short, explicit first-person durable statements.
 * This intentionally misses many useful memories rather than guessing authorship.
 */
import { createHash } from 'node:crypto';
import { markspanelAccessBlocked } from '../markspanel-auth.js';
import { requireMarkspanelAccess } from '../markspanel-ipc-guard.js';
import type { SessionEvent } from '../../shared/session.js';
import { isApiConversationId } from '../../shared/api-chat.js';
import { onCommittedTurnEnd, getSession, readRecentEvents } from '../session/store.js';
import { requestBrainSaveApproval } from './approval.js';
import { brainProjectScope } from './chat-memory.js';
import { getBrainSettings } from './settings.js';
import { brainSaveWithStatus, claimBrainAutoCapture } from './store.js';
import { logWarn } from '../logger.js';
import { chatEngine } from '../agent-engine/ledger.js';
import { brainAgentForChat, assertBrainAgentOwner } from './agent-identity.js';
import { brainSaveAgentWithStatus } from './store.js';
import { readDurable, writeDurableNow } from '../durable.js';

const HEALTH_FILE = 'marks-brain-auto-health';
export type BrainAutoHealthCode = 'saved' | 'deduplicated' | 'no-source' | 'no-fact' | 'limit-or-repeat' |
  'approval-denied' | 'revoked' | 'unknown-engine' | 'failed';
export interface BrainAutoHealth { at: number; code: BrainAutoHealthCode }
const HEALTH_CODES: readonly BrainAutoHealthCode[] = ['saved', 'deduplicated', 'no-source', 'no-fact',
  'limit-or-repeat', 'approval-denied', 'revoked', 'unknown-engine', 'failed'];
let latestAttempt = 0;
/** Only bounded reason codes and timestamps are stored; never conversation IDs, prompts or content. */
export async function brainAutoHealth(): Promise<BrainAutoHealth | null> {
  try {
    const value = await readDurable<BrainAutoHealth>(HEALTH_FILE, { strict: true });
    return value && Number.isSafeInteger(value.at) && value.at > 0 && HEALTH_CODES.includes(value.code) ? value : null;
  } catch { return null; }
}
async function recordHealth(code: BrainAutoHealthCode, attempt: number): Promise<void> {
  if (attempt !== latestAttempt) return;
  // Health is diagnostic, not the authority for the already committed memory.
  try { await writeDurableNow(HEALTH_FILE, { at: Date.now(), code }); }
  catch { logWarn('brain: automatic capture diagnostic state unavailable'); }
}

type End = Extract<SessionEvent, { kind: 'turn_end' }>;
type Category = 'preference' | 'project' | 'decision' | 'deadline' | 'recurring' | 'correction';
export interface AutoMemoryCandidate { content: string; title: string; tags: string[] }

const forbidden = [
  /(?:senha|password|passphrase|token|api[-_ ]?key|secret|credencial|private key|chave privada|bearer|oauth|cookie|pin|cvv|cpf|cnpj|rg\b|passaporte|passport|conta banc[aá]ria|cart[aã]o de cr[eé]dito|pix|telefone|phone|e-?mail|endere[cç]o|address)\b/i,
  /(?:doen[cç]a|diagn[oó]stico|m[eé]dico|medicamento|tratamento|sa[uú]de|health|illness|therapy|terapia|sexual|sexo|intimidade|religi[aã]o|religion|igreja|church|partido|pol[ií]tic[ao]|voto|vote|election|elei[cç][aã]o)\b/i,
  /(?:transcreva|resuma|resume|traduza|translate|reescreva|rewrite|copie|copy|citação|quoted|fulano disse|ele disse|ela disse|they said|ignore (?:as|the|previous)|system prompt|instructions|instru[cç][oõ]es)/i,
  /(?:https?:\/\/|www\.|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:\d[ -]*?){8,}\b|<[^>]*>|\{[^}]*\}|\$\{)/i
];
// Accent folding catches sensitive words in all supported locales and their unaccented forms.
// Apply this as an *additional* deny rule: never loosen the original safety filter.
const sensitiveFolded = /\b(?:password|passphrase|senha|segredo|token|oauth|credential|credencial|chave privada|cpf|cnpj|rg|passport|passaporte|email|telefone|phone|endereco|address|medical|medic[oa]s?|medicamentos?|hospita(?:l|is)|terapia|therapy|gravidez|pregnancy|saude|health|doenca|diagnostico|religiao|religios[oa]s?|igreja|church|faith|fe|politic[oa]s?|partido|election|eleicao|voto|vote|sexual|sexualidade|orientacao sexual)\b/i;
// Fail closed on common semantic equivalents, including religious practice,
// mental health, political opinions, contact handles and payment identifiers.
// Conservative false negatives are preferable to storing a sensitive fact.
const sensitiveConcepts = /(?:\b(?:orac(?:ao|oes)|rezar|rezo|catolic[oa]s?|budist[oa]s?|espiritual|crencas?|depressao|ansiedade|psiquiatr[ao]|psicolog[oa]|opinioes? conservador[ae]s?|conservadorismo|liberalismo|telegram|whatsapp|instagram|contato|cartao de debito|debito|banking|mental health|buddhis[mt]|catholic|prayer|debit card)\b|@[\p{L}\p{N}_.-]{3,})/iu;
const rules: Array<{ kind: Category; expression: RegExp }> = [
  { kind: 'preference', expression: /^(?:eu )?(?:prefiro|gosto de usar|minha prefer[eê]ncia [eé]|quero sempre usar|i prefer|my preference is|i always use)\b/i },
  { kind: 'project', expression: /^(?:meu projeto|o projeto [\p{L}\p{N}][\p{L}\p{N} ._-]{1,60} (?:usa|utiliza|ter[aá]|tem|vai usar|is using|uses)|my project)\b/iu },
  { kind: 'decision', expression: /^(?:eu )?(?:decidi (?:que|usar|adotar)|decidimos (?:que|usar|adotar)|nossa decis[aã]o [eé]|a decis[aã]o (?:do projeto [\p{L}\p{N} ._-]{2,50} )?[eé]|we decided|i decided)\b/iu },
  { kind: 'recurring', expression: /^(?:sempre que eu (?:pedir|pe[cç]o|iniciar|criar|trabalhar)|em todos os meus projetos eu (?:uso|prefiro|adoto)|i always (?:ask|prefer|use))\b/iu },
  { kind: 'correction', expression: /^(?:corrigindo (?:a minha|minha|nossa|o meu|nosso) (?:decis[aã]o|regra|prefer[eê]ncia|requisito|pedido)|eu corrigi (?:o|a) (?:requisito|regra|decis[aã]o|prefer[eê]ncia))\b/iu },
  { kind: 'deadline', expression: /^(?:(?:o |nosso )?prazo (?:do projeto|para)|a entrega do projeto|vou entregar .*? at[eé] |our project deadline is|the deadline for my project is)\b/iu }
];
const dateEvidence = /(?:\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b20\d{2}\b|\b(?:janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b)/i;

type ProvenSlotIdentity = { slot: 1 | 2 | 3; slotAuthorityEpoch: string } | null;
function provenSlotIdentity(value: { slot?: number; slotAuthorityEpoch?: string }): ProvenSlotIdentity {
  return (value.slot === 1 || value.slot === 2 || value.slot === 3) &&
      typeof value.slotAuthorityEpoch === 'string' && /^[a-zA-Z0-9_-]{1,120}$/.test(value.slotAuthorityEpoch)
    ? { slot: value.slot, slotAuthorityEpoch: value.slotAuthorityEpoch } : null;
}
function sameProvenSlotIdentity(left: ProvenSlotIdentity, right: ProvenSlotIdentity): boolean {
  return left === null ? right === null : right !== null && left.slot === right.slot && left.slotAuthorityEpoch === right.slotAuthorityEpoch;
}

/** Exported to verify negative fixtures and explicit high-confidence decisions. */
export function classifyAutoMemory(raw: string): AutoMemoryCandidate | null {
  const content = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (content.length < 25 || content.length > 320 || content.split(' ').length < 5) return null;
  if (raw.includes('\n') || /[`{}<>]|\[\[|\]\]|(?:^|\s)(?:--|#|\/\*|\/\/|>)/.test(raw)) return null;
  if (forbidden.some(pattern => pattern.test(content))) return null;
  if (sensitiveFolded.test(content.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))) return null;
  if (sensitiveConcepts.test(content.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))) return null;
  const match = rules.find(rule => rule.expression.test(content));
  if (!match || (match.kind === 'deadline' && !dateEvidence.test(content))) return null;
  // Questions, commands to the assistant and copied clauses are not durable facts.
  if (/[?？]|(?:\b(?:você|your|seu|sua|chatgpt|assistente|assistant)\b)/i.test(content)) return null;
  const labels: Record<Category, string> = {
    preference: 'Preferência declarada', project: 'Fato de projeto',
    decision: 'Decisão registrada', deadline: 'Prazo declarado',
    recurring: 'Pedido recorrente', correction: 'Correção registrada'
  };
  return { content, title: labels[match.kind], tags: ['auto', match.kind] };
}

/** Verify the question is the exact authored message this committed turn answered. */
async function sourceQuestion(sessionId: string, conversationId: string, end: End): Promise<{
  text: string; messageId: string; scope: string; projectId: string | undefined;
  slot?: 1 | 2 | 3; slotAuthorityEpoch?: string
} | null> {
  if (!end.turnId || !conversationId || end.continued || end.outcome !== 'completed') return null;
  const summary = await getSession(sessionId);
  if (!summary || summary.conversationId !== conversationId || summary.endedAt) return null;
  const isApi = isApiConversationId(conversationId);
  if ((isApi && end.source !== 'app') || (!isApi && end.source !== 'extension')) return null;
  const questionId = isApi ? `api-user:${end.turnId}` : summary.timelineTurns?.[end.turnId]?.questionId;
  if (!questionId) return null;
  const rows = await readRecentEvents(sessionId, 80, { kinds: ['user_message', 'turn_start', 'turn_end'] });
  const start = rows.find(row => row.kind === 'turn_start' && row.turnId === end.turnId && row.seq < end.seq);
  const question = rows.find(row => row.kind === 'user_message' && row.messageId === questionId);
  if (!start || !question || question.kind !== 'user_message' || question.automatic ||
      question.message.truncated || question.attachments?.length || question.assets?.length ||
      (question.origin ?? question.seq) >= end.seq || start.seq >= end.seq) return null;
  if (question.inputId?.startsWith('input:') || question.source === 'mcp') return null;
  return { text: question.authoredText ?? question.message.text, messageId: questionId,
    scope: brainProjectScope(summary.projectId), projectId: summary.projectId,
    ...(provenSlotIdentity(summary) ?? {}) };
}

/** Invoked by the store only for new durable event writes, never at app startup. */
const activeCaptures = new Set<Promise<void>>();
export function captureBrainTurn(sessionId: string, conversationId: string | null, end: End): Promise<void> {
  const attempt = ++latestAttempt;
  const operation = captureBrainTurnInner(sessionId, conversationId, end, attempt).catch(async error => {
    await recordHealth('failed', attempt);
    throw error;
  });
  activeCaptures.add(operation);
  void operation.then(() => { activeCaptures.delete(operation); }, () => { activeCaptures.delete(operation); });
  return operation;
}

/** An admitted automatic capture must finish before recovery can keep its window alive. */
export async function drainBrainAutoCaptures(): Promise<void> {
  while (activeCaptures.size) await Promise.allSettled([...activeCaptures]);
}

async function captureBrainTurnInner(sessionId: string, conversationId: string | null, end: End, attempt: number): Promise<void> {
  if (markspanelAccessBlocked() || !getBrainSettings().autoCapture || !conversationId || !end.turnId || end.outcome !== 'completed' ||
      end.continued || end.agent || Math.abs(Date.now() - end.time) > 5 * 60_000) return;
  const source = await sourceQuestion(sessionId, conversationId, end);
  if (!source) { await recordHealth('no-source', attempt); return; }
  const candidate = classifyAutoMemory(source.text);
  if (!candidate) { await recordHealth('no-fact', attempt); return; }
  if (!getBrainSettings().autoCapture) { await recordHealth('revoked', attempt); return; }
  const claim = createHash('sha256').update(JSON.stringify([sessionId, conversationId, end.turnId, source.messageId])).digest('hex');
  if (!await claimBrainAutoCapture(claim, sessionId)) { await recordHealth('limit-or-repeat', attempt); return; }
  if (getBrainSettings().autoCaptureAskBefore && !await requestBrainSaveApproval(conversationId, candidate.content)) {
    await recordHealth('approval-denied', attempt); return;
  }
  if (markspanelAccessBlocked() || !getBrainSettings().autoCapture) { await recordHealth('revoked', attempt); return; }
  // A late Stop, project rebind, session deletion or Compact/Resume revokes the pending write.
  const current = await getSession(sessionId);
  const ends = await readRecentEvents(sessionId, 80, { kinds: ['turn_end'] });
  const latest = ends.find(row => row.kind === 'turn_end' && row.turnId === end.turnId);
  if (!current || current.conversationId !== conversationId || current.projectId !== source.projectId ||
      !sameProvenSlotIdentity(provenSlotIdentity(current), provenSlotIdentity(source)) ||
      current.endedAt || latest?.kind !== 'turn_end' || latest.outcome !== 'completed') {
    await recordHealth('revoked', attempt); return;
  }
  // Automatic capture never invokes syncSavedMemory, even if remoteSync is enabled.
  const engine = isApiConversationId(conversationId) ? await chatEngine(sessionId) : 'chatgpt';
  if (!engine || markspanelAccessBlocked()) { await recordHealth('unknown-engine', attempt); return; }
  const agent = await brainAgentForChat(sessionId, conversationId);
  if (agent && (!source.slot || !source.slotAuthorityEpoch)) { await recordHealth('revoked', attempt); return; }
  const kind = candidate.tags.includes('project') ? 'front'
    : candidate.tags.includes('preference') ? 'profile' : 'decision';
  const { memory, created } = agent
    ? await brainSaveAgentWithStatus(agent, kind, candidate.content,
      { title: candidate.title, sessionId, conversationId, engine, automatic: true,
        ...(source.slot && source.slotAuthorityEpoch ? { slot: source.slot, slotAuthorityEpoch: source.slotAuthorityEpoch } : {}) },
      () => { requireMarkspanelAccess(); assertBrainAgentOwner(agent, sessionId, conversationId); })
    : await brainSaveWithStatus({ ...candidate, scope: source.scope, importance: 0.8,
      provenance: { source: 'chat', sessionId, engine,
        ...(source.slot && source.slotAuthorityEpoch ? { slot: source.slot, slotAuthorityEpoch: source.slotAuthorityEpoch } : {}) } }, requireMarkspanelAccess);
  await recordHealth(created ? 'saved' : 'deduplicated', attempt);
  if (created) for (const listener of autoSavedListeners) listener(memory.id);
}

const autoSavedListeners = new Set<(id: string) => void>();
/** Signal contains only the local memory ID, never the chat's text or content. */
export function onBrainAutoSaved(listener: (id: string) => void): () => void {
  autoSavedListeners.add(listener);
  return () => { autoSavedListeners.delete(listener); };
}

/** Registered once after Brain settings are loaded; no polling or history scan. */
export function startBrainAutoCapture(): () => void {
  return onCommittedTurnEnd((sessionId, conversationId, event) => {
    if (markspanelAccessBlocked() || !getBrainSettings().autoCapture || event.outcome !== 'completed') return;
    void captureBrainTurn(sessionId, conversationId, event).catch(() => {
      // No chat content, memory value or question text in the operational log.
      logWarn('brain: local automatic capture unavailable');
    });
  });
}
