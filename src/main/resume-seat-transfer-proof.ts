/**
 * Private main-only, one-use native CEO consent token.
 * No renderer/API/MCP/agent schema accepts this symbol.
 */
export const RESUME_SEAT_NATIVE_PROOF = Symbol('chatmarks.resume-seat.native-confirmation');
/** Only the main-window, trusted-click + native-CEO-consent handler holds it. */
export const STALE_RESCUE_NATIVE_PROOF = Symbol('chatmarks.stale-rescue.native-confirmation');
/** Only the CEO's trusted chat click plus native abandonment confirmation may release an answered rescue fence. */
export const ANSWERED_RESCUE_DISCARD_NATIVE_PROOF = Symbol('chatmarks.answered-rescue-discard.native-confirmation');
/** Also used by the exact Company A->B CAS during a CEO-confirmed family archive. */
export const MIGRATED_ARCHIVE_NATIVE_PROOF = Symbol('chatmarks.archive-migrated.native-confirmation');
