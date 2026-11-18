# C3 synthetic node execution transport

**Status:** isolated test fixture only; no runtime cluster operation is implemented or enabled.
**Base:** `e881e4096f4b8ce95d818e30bf8ff084ca485298`.

The fixture in `test/helpers/cluster-synthetic-transport.ts` models a bounded `echo` request from an origin node to a selected node and returns a synthetic receipt/result. It exercises target selection, account and cluster fences, offline refusal, payload bounds, operation-id replay, and changed-payload/destination conflict. It opens no network or process, accepts no shell command, and creates no cryptographic or device-attestation proof. A synthetic receipt is not evidence that a real node executed work.

Validation on this branch:

- `npx vitest run test/cluster-synthetic-transport.test.ts --maxWorkers=1` — 5/5 passed.
- `npm run typecheck` — passed.
- `npm run verify:privacy` — passed (5,590 commits, 66 tags).

The real C3 broker still needs the durable reservation/journal, authenticated membership and epoch fencing, cancellation semantics, real transport, signed receipts, and reconciliation after lost acknowledgements described in `docs/design/cluster-mode.md`. This fixture is groundwork for deterministic tests only.
