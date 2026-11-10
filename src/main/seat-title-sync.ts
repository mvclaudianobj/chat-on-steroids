import { onCompanySaved, getCompany } from './company-store.js';
import { companyChatTitles } from '../shared/seat-title.js';
import { applySeatTitle, indexedSessions, releaseSeatTitle } from './session/store.js';
import { logError } from './logger.js';

/**
 * Keeps each Company chat's title in the seat pattern (`[*coo]`, `[marks2]` or the seat's alias).
 * Runs after every Company save (a confirmed binding, a changed alias, a chat moved to a new
 * session), and once at start. A name the user typed is never replaced (`applySeatTitle`), and a
 * chat that left its seat is named by its request again (`releaseSeatTitle`). Idempotent. The release scan reads the uncapped catalog (archived chats too), never the UI's 200-row list.
 */
let running: Promise<void> = Promise.resolve();

export function syncSeatTitles(onChanged?: (sessionId: string) => void): Promise<void> {
  const run = running.then(async () => {
    const wanted = companyChatTitles(await getCompany());
    for (const [id, title] of wanted) if (await applySeatTitle(id, title)) onChanged?.(id);
    for (const session of await indexedSessions())
      if (!wanted.has(session.id) && (session.titleSource === 'seat' || session.autoTitle?.source === 'seat') && await releaseSeatTitle(session.id)) onChanged?.(session.id);
  }).catch(error => logError(`seat titles: ${error instanceof Error ? error.message : 'failed'}`));
  running = run;
  return run;
}

export function startSeatTitleSync(onChanged: (sessionId: string) => void): () => void {
  const stop = onCompanySaved(() => { void syncSeatTitles(onChanged); });
  void syncSeatTitles(onChanged);
  return stop;
}
