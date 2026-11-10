/**
 * Compact & Resume must never loop (CONTEXT-BUDGET).
 *
 * The compaction brief is written BY the chat: 10-30k tokens of answer, which on a 300-700k token
 * chat times out ("A entrega da mensagem atingiu o tempo limite") and then used to be filed again.
 * This guard watches the open tickets that still wait for a model-written brief and, past a
 * deadline, lets the app's own brief take the same ticket (the first stored handoff always wins,
 * so a late model brief changes nothing). It also caps how often one chat may be re-filed.
 */
export const BRIEF_DEADLINE_MS = 8 * 60_000;
export const BRIEF_DEADLINE_PRO_MS = 20 * 60_000;
export const COMPACTION_REFILE_CAP = 3;
export const COMPACTION_REFILE_WINDOW_MS = 60 * 60_000;

export interface WaitingTicket {
  token: string;
  sessionId: string;
  from: string;
  state: string;
  handoffId: string | null;
  askedAt: number | null;
  openedAt: number;
  pro: boolean;
}

export interface WatchdogDeps {
  pending(): WaitingTicket[];
  brief(sessionId: string): Promise<string>;
  adopt(sessionId: string, token: string, brief: string): Promise<boolean>;
  now?: () => number;
  log?: (line: string) => void;
}

const stalls = new Map<string, number[]>();
const inFlight = new Set<string>();

export function noteCompactionStall(conversationId: string, now = Date.now()): number {
  const list = (stalls.get(conversationId) ?? []).filter(at => now - at < COMPACTION_REFILE_WINDOW_MS);
  list.push(now);
  stalls.set(conversationId, list);
  if (stalls.size > 300) for (const key of [...stalls.keys()].slice(0, 100)) stalls.delete(key);
  return list.length;
}

/** True once this chat's compaction stalled too often to be filed again: the fast path takes over. */
export function compactionRefileBlocked(conversationId: string, now = Date.now()): boolean {
  return (stalls.get(conversationId) ?? []).filter(at => now - at < COMPACTION_REFILE_WINDOW_MS).length >= COMPACTION_REFILE_CAP;
}

/** Adopts the app's brief on every ticket whose model brief is overdue. Returns how many. */
export async function compactionWatchdog(deps: WatchdogDeps): Promise<number> {
  const now = (deps.now ?? Date.now)();
  let adopted = 0;
  for (const ticket of deps.pending()) {
    if (ticket.state !== 'awaiting-summary' || ticket.handoffId) continue;
    const limit = ticket.pro ? BRIEF_DEADLINE_PRO_MS : BRIEF_DEADLINE_MS;
    if (now - (ticket.askedAt ?? ticket.openedAt) < limit || inFlight.has(ticket.token)) continue;
    inFlight.add(ticket.token);
    try {
      noteCompactionStall(ticket.from, now);
      const brief = await deps.brief(ticket.sessionId);
      if (await deps.adopt(ticket.sessionId, ticket.token, brief)) {
        adopted++;
        deps.log?.(`compaction-guard: the model brief of ${ticket.from} did not arrive in ${Math.round(limit / 60_000)} min; the app brief took its ticket`);
      }
    } catch (err) {
      deps.log?.(`compaction-guard: could not build the app brief for ${ticket.sessionId} — ${err instanceof Error ? err.message : String(err)}`);
    } finally { inFlight.delete(ticket.token); }
  }
  return adopted;
}

export function resetCompactionGuardForTests(): void { stalls.clear(); inFlight.clear(); }
