/**
 * CEO-confirmed Company controls. Each mutation reuses its authoritative owner.
 * A local API credential cannot impersonate a company seat or approve a grant;
 * native consent plus current authenticated panel access gates every change.
 */
import { z } from 'zod';
import { companyRoleAssignmentSchema, companyRoleSchema } from '../shared/company.js';
import { isApiConversationId } from '../shared/api-chat.js';
import { getCompany, mutateCompany } from './company-store.js';
import { companyBoundPrincipal, companyLinkedSessions } from './company-live.js';
import { cooHostApprover } from './company-coo-approval.js';
import { getConfig, updateConfig } from './config.js';
import { confirmControlMutation } from './control-native-consent.js';
import { RequestError } from './control-request-error.js';
import { goalSwitchFor, setGoalSwitchNow } from './goal.js';
import { isChatBlocked, setChatBlockedNow } from './session/blocked-chats.js';
import { isChatTrusted, setChatTrusted } from './session/trusted-chats.js';
import { getSession, indexedSessions } from './session/store.js';
import { requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { requireMarksFeature } from './platform.js';
import { logInfo } from './logger.js';

const NAMES = ['seats', 'roles', 'limits', 'goal', 'access'] as const;
const routePattern = /^\/v1\/company\/config\/(seats|roles|limits|goal|access)$/;
const sessionId = z.string().regex(/^[0-9a-z-]{8,64}$/);
const forms = {
  seats: z.object({ name: z.string().trim().min(1).max(100), seatCount: z.number().int().min(1).max(10) }).strict(),
  roles: z.object({ role: companyRoleSchema, assignment: companyRoleAssignmentSchema }).strict(),
  limits: z.object({ maxWorkers: z.number().int().min(1).max(8), globalMaxWorkers: z.number().int().min(0).max(64) }).strict(),
  goal: z.object({ sessionId, enabled: z.boolean(), mode: z.enum(['goal', 'loop']) }).strict(),
  access: z.object({ sessionId, mode: z.enum(['blocked', 'trusted', 'normal']) }).strict()
};
type FormKey = keyof typeof forms;

export function isCompanyConfigActionPath(route: string): boolean {
  return /^\/v1\/company\/config\/[^/]+$/.test(route);
}

/** An allowlisted projection: no vault, credentials, model prompt or arbitrary Company snapshot. */
export async function companyConfigRead(query: URLSearchParams): Promise<unknown> {
  requireMarksFeature('company');
  if ([...query.keys()].some(key => key !== 'sessionId') || query.getAll('sessionId').length > 1)
    throw new RequestError(400, 'invalid_query');
  const company = await getCompany();
  const config = getConfig();
  const global = { name: company.company.name, seatCount: company.company.seatCount,
    seats: [...company.company.seats], roleAssignments: { ...company.company.roleAssignments },
    workerLimits: { maxWorkers: config.multiAgent.maxWorkers, globalMaxWorkers: config.multiAgent.globalMaxWorkers ?? 0 },
    strictChatAllowlist: config.multiAgent.strictChatAllowlist === true,
    goalGloballyEnabled: config.goal.enabled };
  const id = query.get('sessionId');
  if (id === null) return global;
  if (!sessionId.safeParse(id).success) throw new RequestError(400, 'invalid_query');
  const bound = await boundCompanyChat(id);
  const switchRow = goalSwitchFor(bound.conversationId);
  return { ...global, chat: { sessionId: id, principal: bound.principal,
    goal: { enabled: switchRow.enabled, mode: switchRow.mode },
    access: isChatBlocked(bound.conversationId) ? 'blocked' : isChatTrusted(bound.conversationId) ? 'trusted' : 'normal' } };
}

/** Require CEO-persisted exact binding; a [marksN] title cannot authorize local tools. */
async function boundCompanyChat(id: string): Promise<{ principal: string; conversationId: string }> {
  const [company, session, sessions] = await Promise.all([getCompany(), getSession(id), indexedSessions()]);
  if (company.demo || !session?.conversationId || session.archivedAt ||
      session.origin?.kind === 'worker' || session.origin?.kind === 'helper')
    throw new RequestError(409, 'company_chat_unverified');
  const principal = companyBoundPrincipal(company, id);
  const linked = companyLinkedSessions(company, sessions);
  if (!principal || linked[principal]?.conversationId !== session.conversationId || linked[principal]?.id !== id)
    throw new RequestError(409, 'company_chat_unverified');
  return { principal, conversationId: session.conversationId };
}

function readForm<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) throw new RequestError(400, 'invalid_body');
  return parsed.data;
}

export async function serveCompanyConfigAction(route: string, raw: unknown, allowed: () => void): Promise<{ status: number; body: unknown } | undefined> {
  if (!isCompanyConfigActionPath(route)) return undefined;
  const match = routePattern.exec(route);
  if (!match) throw new RequestError(404, 'not_found');
  requireMarksFeature('company');
  const kind = match[1] as FormKey;
  if (!NAMES.includes(kind)) throw new RequestError(404, 'not_found');
  const company = await getCompany();
  if (company.demo) throw new RequestError(409, 'company_demo');
  const guard = () => { allowed(); requireMarkspanelAccess(); };

  if (kind === 'seats') {
    const wanted = readForm(forms.seats, raw);
    if (company.company.name === wanted.name && company.company.seatCount === wanted.seatCount)
      return { status: 200, body: { ...wanted, replayed: true } };
    await confirmControlMutation('CEO: change Company seats or name?',
      `${company.company.name} (${company.company.seatCount}) → ${wanted.name} (${wanted.seatCount})`);
    guard();
    await mutateCompany('configure', { ...wanted,
      expectedName: company.company.name, expectedSeatCount: company.company.seatCount }, guard);
    logInfo('control API: CEO changed Company seats or name');
    return { status: 200, body: { ...wanted, replayed: false } };
  }
  if (kind === 'roles') {
    const wanted = readForm(forms.roles, raw);
    const current = company.company.roleAssignments[wanted.role];
    if (JSON.stringify(current) === JSON.stringify(wanted.assignment))
      return { status: 200, body: { role: wanted.role, replayed: true } };
    await confirmControlMutation('CEO: change Company role assignment?',
      `${wanted.role}\n${JSON.stringify(current)}\n→ ${JSON.stringify(wanted.assignment)}`);
    guard();
    if (wanted.role === 'marks-coo') await cooHostApprover().revoke('CEO changed COO role assignment');
    await mutateCompany('roleAssignment', { ...wanted, expectedAssignment: current }, guard);
    logInfo('control API: CEO changed Company role assignment ' + wanted.role);
    return { status: 200, body: { role: wanted.role, replayed: false } };
  }
  if (kind === 'limits') {
    const wanted = readForm(forms.limits, raw);
    const before = getConfig().multiAgent;
    if (before.maxWorkers === wanted.maxWorkers && (before.globalMaxWorkers ?? 0) === wanted.globalMaxWorkers)
      return { status: 200, body: { ...wanted, replayed: true } };
    await confirmControlMutation('CEO: change global worker limits?',
      `${before.maxWorkers} / ${before.globalMaxWorkers ?? 0} → ${wanted.maxWorkers} / ${wanted.globalMaxWorkers}`);
    guard();
    await updateConfig(current => {
      guard();
      if (current.multiAgent.maxWorkers !== before.maxWorkers ||
          (current.multiAgent.globalMaxWorkers ?? 0) !== (before.globalMaxWorkers ?? 0))
        throw new RequestError(409, 'worker_limits_changed');
      return { ...current, multiAgent: { ...current.multiAgent, ...wanted } };
    });
    logInfo('control API: CEO changed global worker admission limits');
    return { status: 200, body: { ...wanted, replayed: false } };
  }
  if (kind === 'goal') {
    const wanted = readForm(forms.goal, raw);
    const before = await boundCompanyChat(wanted.sessionId);
    if (isApiConversationId(before.conversationId)) throw new RequestError(409, 'company_goal_requires_chatgpt');
    if (wanted.enabled && !getConfig().goal.enabled) throw new RequestError(409, 'goal_globally_disabled');
    const previous = goalSwitchFor(before.conversationId);
    if (previous.enabled === wanted.enabled && previous.mode === wanted.mode)
      return { status: 200, body: { ...wanted, replayed: true } };
    await confirmControlMutation('CEO: change Goal or Loop for this Company chat?',
      `${before.principal} | session ${wanted.sessionId}\nconversation ${before.conversationId}\n${previous.enabled ? previous.mode : 'off'} → ${wanted.enabled ? wanted.mode : 'off'}`);
    guard();
    const current = await boundCompanyChat(wanted.sessionId);
    if (current.conversationId !== before.conversationId || current.principal !== before.principal ||
        JSON.stringify(goalSwitchFor(current.conversationId)) !== JSON.stringify(previous))
      throw new RequestError(409, 'company_chat_changed');
    const saved = await setGoalSwitchNow(current.conversationId, wanted.mode, wanted.enabled, false, 'CEO native Company control');
    logInfo('control API: CEO changed Goal switch for ' + wanted.sessionId);
    return { status: 200, body: { sessionId: wanted.sessionId, ...saved, replayed: false } };
  }
  const wanted = readForm(forms.access, raw);
  const before = await boundCompanyChat(wanted.sessionId);
  if (isApiConversationId(before.conversationId)) throw new RequestError(409, 'company_access_requires_chatgpt');
  const access = () => isChatBlocked(before.conversationId) ? 'blocked' :
    isChatTrusted(before.conversationId) ? 'trusted' : 'normal';
  const old = access();
  const priorTrust = isChatTrusted(before.conversationId);
  if (old === wanted.mode) return { status: 200, body: { ...wanted, replayed: true } };
  await confirmControlMutation('CEO: change local tool access for this Company chat?',
    `${before.principal} | session ${wanted.sessionId}\nconversation ${before.conversationId}\n${old} → ${wanted.mode}`);
  guard();
  const current = await boundCompanyChat(wanted.sessionId);
  if (current.conversationId !== before.conversationId || current.principal !== before.principal || access() !== old)
    throw new RequestError(409, 'company_chat_changed');
  if (wanted.mode === 'blocked') await setChatBlockedNow(before.conversationId, true);
  else {
    // Trust is durably committed while the block still denies tools. Releasing
    // the block comes last so a crash cannot grant access before trust is owned.
    await setChatTrusted(before.conversationId, wanted.mode === 'trusted');
    guard();
    // Trust publication can await disk while the CEO changes the seat binding.
    // Never release Block for a conversation that no longer belongs to this
    // exact Company principal; restore its previous trust flag on refusal.
    const renewed = await boundCompanyChat(wanted.sessionId).catch(() => null);
    guard();
    if (!renewed || renewed.conversationId !== before.conversationId || renewed.principal !== before.principal) {
      await setChatTrusted(before.conversationId, priorTrust);
      throw new RequestError(409, 'company_chat_changed');
    }
    await setChatBlockedNow(before.conversationId, false);
  }
  logInfo('control API: CEO changed Company chat local tool access ' + wanted.sessionId);
  return { status: 200, body: { ...wanted, replayed: false } };
}
