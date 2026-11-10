import { COMPANY_ROLES, type CompanySnapshot } from './company.js';

/**
 * Chat title pattern for Company chats: leaders are `[*coo]`, `[*cto]`, ...; employees are
 * `[marks1]` or the CEO's display alias of the seat (`[Fulano]`). Derived from the bindings the
 * Company already holds; a title is a label only and grants nothing.
 */
const TAG_LIMIT = 60;
const clean = (value: string): string => value.replace(/[[\]\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/gu, '').trim().slice(0, TAG_LIMIT);

/** `[*coo]` for the role `marks-coo`; null for anything that is not a Company role. */
export function leaderTitle(role: string): string | null {
  return (COMPANY_ROLES as readonly string[]).includes(role) ? `[*${role.replace(/^marks-/, '')}]` : null;
}

/** `[marks3]`, or `[<alias>]` when the CEO named the seat. */
export function seatTitle(seat: string, alias?: string | null): string {
  const name = alias ? clean(alias) : '';
  return `[${name || seat}]`;
}

/**
 * Wanted title per local session id. A leader's explicitly selected chat wins over a seat
 * confirmation of the same session. A demo Company labels nothing.
 */
export function companyChatTitles(snapshot: CompanySnapshot): Map<string, string> {
  const wanted = new Map<string, string>();
  if (snapshot.demo) return wanted;
  for (const [seat, binding] of Object.entries(snapshot.confirmedChatBindings ?? {})) {
    if (!snapshot.company.seats.includes(seat)) continue;
    const alias = Object.hasOwn(snapshot.company.seatAliases, seat) ? snapshot.company.seatAliases[seat] : null;
    wanted.set(binding.sessionId, seatTitle(seat, alias));
  }
  for (const role of COMPANY_ROLES) {
    const sessionId = snapshot.chatBindings?.[role];
    const title = leaderTitle(role);
    if (sessionId && title) wanted.set(sessionId, title);
  }
  return wanted;
}
