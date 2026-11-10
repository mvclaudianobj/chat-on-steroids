/** Kept dependency-free so surfaces that must not load the control API can still raise and test it. */
export class RequestError extends Error {
  constructor(readonly status: number, readonly code: string, readonly detail?: string) {
    super(code);
  }
}
