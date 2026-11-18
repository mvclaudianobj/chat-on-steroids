# Slot browser login navigation guard

## Change

The app-wide navigation lockdown recognized only the primary built-in browser's session. A
ChatGPT login opened in an additional slot therefore reached `will-navigate` in the global guard
and was cancelled before it could redirect to OpenAI authentication.

Additional-slot main-frame navigation now passes only HTTPS destinations on the exact
`chatgpt.com`, `auth.openai.com`, and `auth0.openai.com` hosts, across any paths and in either
direction. Subframes remain blocked by the shell guard; registered auth popups continue to use the
host's own HTTPS allowlist, including its existing challenge-provider rules. Navigation and failed
load diagnostics include a bounded path only; query strings and fragments remain excluded.

## Validation

- CTO review of `288d05d04` found that `will-navigate` does not cover all subframe navigation attempts. The shell now also installs the guard on Electron's `will-frame-navigate` event; the regression test emits the registered event for a subframe and for an allowed main-frame destination.
- `npm test -- --run --maxWorkers=1 test/cos-browser-slots-host.test.ts test/cos-browser-slot-navigation.test.ts` — 23 tests passed.
- `npm run typecheck` — passed.
- `npm run verify:privacy` — passed (5,573 commits, 66 tags checked).
- `git diff --check` — passed.

The focused navigation tests exercise arbitrary-path HTTPS redirects across the three hosts,
non-family/HTTP negatives, subframe rejection, and path-only logs with sensitive query values
omitted. Runtime behavior in an installed Electron build was not tested in this worktree.
