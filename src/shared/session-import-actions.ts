/** Dependency-free (preload-safe) list of session import IPC actions: the sandboxed preload cannot load `zod`. */
/** Keep the preload allowlist tied to the same actions accepted by main. */
export const SESSION_IMPORT_ACTIONS = ['databases', 'targets', 'sessions', 'preview', 'send',
  'exportOpenCode', 'selectFolder', 'clearFolders', 'candidates', 'authorizeCandidate'] as const;
