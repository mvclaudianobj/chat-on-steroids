# Slot API key retry after OS keyring recovery

Base: `17688b816` (Build54). Branch: `fix/marks-2153-slot-key-retry-codex`.

The secondary slot key is persisted in encrypted `secrets.bin`. Startup could try the
slot before Secret Service/Keychain finished restoring the existing vault. The slot
runtime then retired its listener after a null key read, while vault recovery only
refreshed renderer state.

The connection owner now remembers only a deferred slot start whose keyring read is
pending, then retries it from the existing `onStoredSecretsRestored` event. The retry
keeps its slot, profile signature and intent epoch; Disconnect, profile/config change
and shutdown invalidate it. A secrets revision check covers the race where recovery
finishes before the failed start has finished tearing down. No key value is logged and
no fallback to another slot is added.

Validation:

- `test/connection.test.ts`: 64/64 passed, including manual/auto reconnect and stale
  retry cancellation.
- `test/secrets.test.ts`: 40/40 passed.
- `npm run typecheck`: passed.
- `npm run verify:privacy`: passed (5,576 commits, 66 tags).
- `git diff --check`: passed.
- `test/slot-runtime.test.ts`: 8/15 passed; 7 fixture failures (`Primary Browser Bridge
  is unavailable`, missing `updateConfig` mock, and stale-listener expectation). They
  reproduce exactly on clean Build54.
- Full `npm run verify`: failed; 782 test files passed, 5 failed, 18 skipped (805 total);
  17,105 tests passed, 21 failed, 164 skipped, with 3 reported errors. A JSON rerun of
  the main Vitest suite isolated all 21 failing assertions across five files
  (`cos-browser-slots-host`, `ipc`, `modal-center-r6`, `slot-runtime`, and
  `third-party-notices`). Running those five files at clean Build54 produced the exact
  same 21 failing test names; none is new on this branch. The non-test gates (ripgrep
  staging, privacy, notices, typecheck and Electron import) passed. The broad suite is
  still red at this base, though the failure set is unchanged by this commit.

Not integrated or packaged. CTO review remains pending.
