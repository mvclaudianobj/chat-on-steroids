/** Renderer can request an in-app CEO gesture, but only main verifies identity and mutates Company. */
import { dialog, type BrowserWindow } from 'electron';
import { z } from 'zod';
import { registerMarkspanelProtectedIpc, requireMarkspanelAccess } from './markspanel-ipc-guard.js';
import { COMPANY_ROLES, companyChiefSchema, type CompanySnapshot } from '../shared/company.js';
import { getCompany, mutateCompany } from './company-store.js';
import { getSession } from './session/store.js';
import { companyChatLinkEligibility } from './company-chat-link-eligibility.js';
import { mainText } from './main-texts.js';
import { requireMarksFeature } from './platform.js';

export type CompanyChatLinkView = {
  sessionId: string;
  selectedTitle: string | null;
  eligible: boolean;
  unavailableReason?: 'ended-without-conversation';
  principals: Array<{ id: string; label: string; kind: 'seat' | 'role'; occupantSessionId: string | null; occupantTitle: string | null }>;
  currentPrincipals: string[];
};
const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('view'), sessionId: z.string().min(8).max(64) }).strict(),
  z.object({ action: z.literal('link'), sessionId: z.string().min(8).max(64), principal: companyChiefSchema }).strict(),
  z.object({ action: z.literal('unlink'), sessionId: z.string().min(8).max(64), principal: companyChiefSchema }).strict()
]);
function ownerOf(snapshot: CompanySnapshot, principal: string): string | null {
  return snapshot.company.seats.includes(principal)
    ? snapshot.confirmedChatBindings[principal]?.sessionId ?? snapshot.chatBindings[principal] ?? null
    : snapshot.chatBindings[principal] ?? null;
}
async function readView(sessionId: string): Promise<CompanyChatLinkView> {
  const [company, selected] = await Promise.all([getCompany(), getSession(sessionId)]);
  const eligibility = companyChatLinkEligibility(selected);
  const eligible = !company.demo && eligibility === 'eligible';
  const ids = [...company.company.seats, ...COMPANY_ROLES];
  const owners = await Promise.all(ids.map(principal => ownerOf(company, principal)).map(id => id ? getSession(id) : Promise.resolve(null)));
  return { sessionId, selectedTitle: selected?.title ?? null, eligible,
    ...(company.demo || eligibility !== 'ended-without-conversation' ? {} :
      { unavailableReason: eligibility }),
    currentPrincipals: ids.filter(id => ownerOf(company, id) === sessionId),
    principals: ids.map((id, index) => {
      const seat = company.company.seats.includes(id);
      const alias = seat ? company.company.seatAliases[id] : company.company.roleAliases[id];
      return { id, label: alias || (seat ? id : id.replace(/^marks-/, '').toUpperCase()),
      kind: (company.company.seats.includes(id) ? 'seat' : 'role') as 'seat' | 'role',
      occupantSessionId: ownerOf(company, id), occupantTitle: owners[index]?.title ?? null };
    }) };
}
const serializedBindings = (snapshot: CompanySnapshot): string => JSON.stringify({
  chatBindings: snapshot.chatBindings, confirmedChatBindings: snapshot.confirmedChatBindings
});

/** Never exposed to the control API, plugins, or local MCP server. */
export function registerCompanyChatLinkMenuIpc(getWindow: () => BrowserWindow | null): void {
  registerMarkspanelProtectedIpc('marksCompany:chatLinkMenu', async (event, payload: unknown) => {
    const window = getWindow();
    const assertAuthorized = (): void => {
      requireMarkspanelAccess();
      if (!window || getWindow() !== window || window.isDestroyed() ||
          event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
        throw new Error('Unauthorized company window');
    };
    if (!window || getWindow() !== window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      return { ok: false, error: 'Unauthorized company window' };
    const parsed = requestSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, error: 'Invalid Company chat binding request' };
    try {
      const request = parsed.data;
      if (request.action === 'view') {
        const data = await readView(request.sessionId);
        assertAuthorized();
        return { ok: true, data };
      }
      requireMarksFeature('company');
      requireMarkspanelAccess();
      const [before, selected] = await Promise.all([getCompany(), getSession(request.sessionId)]);
      const eligibility = companyChatLinkEligibility(selected);
      if (before.demo || eligibility !== 'eligible') throw new Error(
        eligibility === 'ended-without-conversation' && !before.demo
          ? mainText('This chat has ended without a linked conversation. Send a message to reopen it before linking.')
          : 'Chat cannot be linked to Company');
      const principal = request.principal;
      if (!before.company.seats.includes(principal) && !before.company.roles.includes(principal as typeof COMPANY_ROLES[number]))
        throw new Error('Company principal is no longer configured');
      const ownerId = ownerOf(before, principal);
      if (request.action === 'unlink' && ownerId !== request.sessionId) throw new Error('Chat is not linked to this principal');
      // Legacy seat entries in chatBindings are not CEO-confirmed. Upgrade them only
      // after native consent, even when the Session ID already happens to match.
      const alreadyConfirmed = before.company.seats.includes(principal)
        ? before.confirmedChatBindings[principal]?.sessionId === request.sessionId &&
          before.confirmedChatBindings[principal]?.conversationId === selected!.conversationId
        : ownerId === request.sessionId;
      if (request.action === 'link' && alreadyConfirmed) return { ok: true, data: await readView(request.sessionId) };
      const previous = ownerId ? await getSession(ownerId) : null;
      const cutoff = Math.max(0, Date.now() - 1);
      const isReplacement = request.action === 'link' && !!ownerId && ownerId !== request.sessionId;
      const actionName = request.action === 'unlink' ? mainText('Unlink chat') :
        isReplacement ? mainText('Confirm replacement') : mainText('Link chat');
      const label = before.company.seatAliases[principal] ?? before.company.roleAliases[principal];
      const detail = `${mainText('Company seat or role')}: ${label ? `${label} (${principal})` : principal}\n${mainText('Currently linked chat')}: ${previous?.title ?? '—'} (${ownerId ?? '—'})\n${mainText('Chat to link')}: ${selected!.title} (${selected!.id})\n\n${mainText('This decision grants no permission for risky commands; risks stay with the CEO.')}`;
      const result = await dialog.showMessageBox(window, {
        type: 'warning', title: mainText('Confirm Company chat links'),
        message: actionName, detail,
        buttons: [mainText('Cancel'), mainText('Confirm')], defaultId: 0, cancelId: 0, noLink: true
      });
      if (result.response !== 1)
        return { ok: false, error: 'Explicit native CEO confirmation required' };
      assertAuthorized();
      const now = await getSession(request.sessionId);
      assertAuthorized();
      if (companyChatLinkEligibility(now) !== 'eligible' || now!.conversationId !== selected!.conversationId)
        throw new Error('Chat changed during confirmation');
      // The atomic store mutation checks the exact binding snapshot from before native consent.
      await mutateCompany('chatLinkMenu', {
        operation: request.action, principal, sessionId: selected!.id,
        conversationId: selected!.conversationId!, expected: serializedBindings(before), confirmedAt: cutoff
      }, assertAuthorized);
      const data = await readView(request.sessionId);
      assertAuthorized();
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message.slice(0, 200) : 'Company chat link unavailable' };
    }
  });
}
