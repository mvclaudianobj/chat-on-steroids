/**
 * Company control API can propose exact seat/chat pairs, but only an authenticated
 * CEO click in the native app authorizes changing an ownership binding.
 * Titles merely propose candidates; they never prove an employee identity.
 */
import { z } from 'zod';
import { companyRoleSchema, companySeatSchema } from '../shared/company.js';
import { getCompany, mutateCompany } from './company-store.js';
import { companySeatCandidates } from './company-live.js';
import { companyChatLinkEligibility, companyChatSourceEligible } from './company-chat-link-eligibility.js';
import { cooHostApprover, sweepCooHostApprovals } from './company-coo-approval.js';
import { confirmControlMutation } from './control-native-consent.js';
import { RequestError } from './control-request-error.js';
import { requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { requireMarksFeature } from './platform.js';
import { indexedSessions } from './session/store.js';
import type { SessionSummary } from '../shared/session.js';
import { logInfo } from './logger.js';

const sessionId = z.string().regex(/^[0-9a-z-]{8,64}$/);
const pair = z.object({ seat: companySeatSchema, sessionId, conversationId: z.string().min(1).max(160) }).strict();
const confirm = z.object({ entries: z.array(pair).min(1).max(10) }).strict();
const revoke = z.object({ seat: companySeatSchema }).strict();
const role = z.object({ principal: companyRoleSchema, sessionId: sessionId.nullable() }).strict();

function parse<T>(schema: z.ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload ?? {});
  if (!parsed.success) throw new RequestError(400, 'invalid_body');
  return parsed.data;
}

export function isCompanyBindingActionPath(route: string): boolean {
  return route === '/v1/company/bindings/confirm' || route === '/v1/company/bindings/revoke' ||
    route === '/v1/company/bindings/role';
}

export async function companyBindingRead(query: URLSearchParams): Promise<unknown> {
  if (query.size) throw new RequestError(400, 'invalid_query');
  requireMarksFeature('company');
  const company = await getCompany();
  const sessions = await indexedSessions();
  return { demo: company.demo, seats: [...company.company.seats], roles: [...company.company.roles],
    confirmed: Object.entries(company.confirmedChatBindings).map(([seat, binding]) => ({ seat,
      sessionId: binding.sessionId, conversationId: binding.conversationId, confirmedAt: binding.confirmedAt })),
    rolesLinked: company.company.roles.map(principal => ({ principal, sessionId: company.chatBindings[principal] ?? null })),
    candidates: company.company.seats.map(seat => ({ seat, chats: companySeatCandidates(sessions, seat)
      .map(row => ({ sessionId: row.id, conversationId: row.conversationId, title: row.title.slice(0, 160) })) })) };
}

const seatCandidate = (rows: readonly SessionSummary[], seat: string, id: string, conversation: string) =>
  companySeatCandidates(rows, seat).find(row => row.id === id && row.conversationId === conversation);

/** A new or retitled seat chat during CEO consent invalidates the previous candidate catalog. */
export function seatCatalogChanged(before: readonly SessionSummary[], after: readonly SessionSummary[], seat: string): boolean {
  const named = (rows: readonly SessionSummary[]) => rows.filter(row => companyChatSourceEligible(row) &&
    row.title.toLowerCase().startsWith(`${seat.toLowerCase()} — [`));
  const previous = new Map(named(before).map(row => [row.id, row]));
  return named(after).some(row => !previous.has(row.id) || previous.get(row.id)!.title !== row.title ||
    previous.get(row.id)!.conversationId !== row.conversationId);
}

export async function serveCompanyBindingAction(route: string, raw: unknown, allowed: () => void): Promise<{ status: number; body: unknown } | undefined> {
  if (!isCompanyBindingActionPath(route)) return undefined;
  requireMarksFeature('company');
  const payload = route.endsWith('/confirm') ? parse(confirm, raw) : route.endsWith('/revoke') ? parse(revoke, raw) : parse(role, raw);
  const before = await getCompany();
  if (before.demo) throw new RequestError(409, 'company_demo');
  if (route.endsWith('/confirm')) {
    const { entries } = payload as z.infer<typeof confirm>;
    if (entries.length > before.company.seats.length || new Set(entries.map(row => row.seat)).size !== entries.length ||
        entries.some(row => !before.company.seats.includes(row.seat))) throw new RequestError(400, 'invalid_body');
    const repeated = entries.every(row => {
      const current = before.confirmedChatBindings[row.seat];
      return current?.sessionId === row.sessionId && current.conversationId === row.conversationId;
    });
    if (repeated) return { status: 200, body: { seats: entries.map(row => row.seat), replayed: true } };
    const candidates = await indexedSessions();
    if (entries.some(entry => !seatCandidate(candidates, entry.seat, entry.sessionId, entry.conversationId)))
      throw new RequestError(409, 'company_chat_candidate_changed');
    const consentStartedAt = Math.max(0, Date.now() - 1);
    const detail = entries.map(entry => {
      const row = seatCandidate(candidates, entry.seat, entry.sessionId, entry.conversationId)!;
      return `${entry.seat} | ${row.title}\nsession ${entry.sessionId}\nconversation ${entry.conversationId}`;
    }).join('\n\n');
    await confirmControlMutation('CEO: confirm these chats belong to their seats for COO approvals?', detail);
    allowed(); requireMarkspanelAccess();
    const updatedCatalog = await indexedSessions();
    if (entries.some(entry => !seatCandidate(updatedCatalog, entry.seat, entry.sessionId, entry.conversationId) ||
        seatCatalogChanged(candidates, updatedCatalog, entry.seat))) throw new RequestError(409, 'company_chat_candidate_changed');
    const state = await getCompany();
    if (state.demo || state.company.seatCount !== before.company.seatCount ||
        entries.some(entry => JSON.stringify(state.confirmedChatBindings[entry.seat] ?? null) !==
          JSON.stringify(before.confirmedChatBindings[entry.seat] ?? null)))
      throw new RequestError(409, 'company_binding_changed');
    await cooHostApprover().revoke('CEO changed confirmed chat bindings');
    allowed(); requireMarkspanelAccess();
    const saved = await mutateCompany('confirmChatBindings', { entries, confirmedAt: consentStartedAt,
      expectedSeatCount: before.company.seatCount, expectedBindings: entries.map(row => ({
        seat: row.seat, sessionId: before.confirmedChatBindings[row.seat]?.sessionId ?? null,
        conversationId: before.confirmedChatBindings[row.seat]?.conversationId ?? null,
        confirmedAt: before.confirmedChatBindings[row.seat]?.confirmedAt ?? null
      })) }, () => {
      allowed(); requireMarkspanelAccess();
    });
    if (saved.cooHostApproval.enabled) void sweepCooHostApprovals().catch(() => undefined);
    logInfo('control API: CEO confirmed company chat seats ' + entries.map(row => row.seat).join(','));
    return { status: 200, body: { seats: entries.map(row => row.seat), replayed: false } };
  }
  if (route.endsWith('/revoke')) {
    const { seat } = payload as z.infer<typeof revoke>;
    if (!before.company.seats.includes(seat)) throw new RequestError(404, 'company_seat_not_found');
    const current = before.confirmedChatBindings[seat];
    if (!current) return { status: 200, body: { seat, revoked: true, replayed: true } };
    await confirmControlMutation('CEO: revoke the confirmed ownership of this chat?',
      `${seat}\nsession ${current.sessionId}\nconversation ${current.conversationId}`);
    allowed(); requireMarkspanelAccess();
    const latest = await getCompany();
    if (JSON.stringify(latest.confirmedChatBindings[seat] ?? null) !== JSON.stringify(current))
      throw new RequestError(409, 'company_binding_changed');
    await cooHostApprover().revoke('CEO revoked confirmed chat binding');
    await mutateCompany('revokeConfirmedChatBinding', { seat,
      expected: { sessionId: current.sessionId, conversationId: current.conversationId, confirmedAt: current.confirmedAt }
    }, () => { allowed(); requireMarkspanelAccess(); });
    logInfo('control API: CEO revoked confirmed company chat seat ' + seat);
    return { status: 200, body: { seat, revoked: true, replayed: false } };
  }
  const { principal, sessionId: selected } = payload as z.infer<typeof role>;
  if (!before.company.roles.includes(principal)) throw new RequestError(404, 'company_role_not_found');
  if ((before.chatBindings[principal] ?? null) === selected)
    return { status: 200, body: { principal, sessionId: selected, replayed: true } };
  const candidates = await indexedSessions();
  const target = selected ? candidates.find(row => row.id === selected &&
    companyChatLinkEligibility(row) === 'eligible') : null;
  if (selected && !target) throw new RequestError(409, 'company_chat_candidate_changed');
  await confirmControlMutation('CEO: confirm these chats belong to their seats for COO approvals?',
    `${principal} | ${target?.title ?? 'Unlink'}\nsession ${selected ?? '(none)'}\nconversation ${target?.conversationId ?? '(none)'}`);
  allowed(); requireMarkspanelAccess();
  const latest = await getCompany();
  const updated = await indexedSessions();
  const still = selected ? updated.find(row => row.id === selected && row.conversationId === target?.conversationId &&
    row.title === target?.title && companyChatLinkEligibility(row) === 'eligible') : null;
  if (latest.demo || (latest.chatBindings[principal] ?? null) !== (before.chatBindings[principal] ?? null) ||
      (selected && !still)) throw new RequestError(409, 'company_binding_changed');
  if (principal === 'marks-coo') await cooHostApprover().revoke('CEO changed COO role chat binding');
  await mutateCompany('bindChat', { principal, sessionId: selected,
    expectedSessionId: before.chatBindings[principal] ?? null
  }, () => { allowed(); requireMarkspanelAccess(); });
  logInfo('control API: CEO changed company role chat ' + principal);
  return { status: 200, body: { principal, sessionId: selected, replayed: false } };
}
