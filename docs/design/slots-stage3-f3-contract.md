# Secondary Setup wizard and F3 handoff

The Slot 2/3 wizard uses the existing Setup step markup. Its browser,
profile-name, tunnel and plugin-policy fields use the previously reviewed
trusted-click IPC (`slots:update`, `slots:setupProfileEdit`,
`slots:setupUpdate`). It does **not** invoke the active Slot 1 Setup's key,
connect, browser, plugin-install or diagnostic commands.

## F3 interface required from Edith

Main-only secret namespace: `slots/<slot>/profiles/<profileId>/setup/openai-api-key`.
The value and its storage ref must never appear in renderer state, logs or IPC
replies. The key's presence is `true`, `false`, or `null` for unavailable vault,
queried with an explicit `(slot, profileId)` binding. Key save and clear require
a trusted CEO gesture via isolated preload, native confirmation, owner-frame and
MarksPanel admission, and a final revocation/profile-binding fence immediately
before the durable write. Slot 1 never falls back to Slot 2/3's key; Slot 2/3
never inherits the global legacy key.

## Connection and verification

`slots:diagnostics` is a **read-only local readiness inspection**. It observes
only the specified slot's browser, bound profile/tunnel IDs and allowed plugin
IDs, returning booleans without IDs or secrets. It reports
`connectorVerified: false` and `accountVerified: false`; it is not a substitute
for the future slot-specific handshake. Until F3's vault and connector lifecycle
exist, the shared wizard shows an explicit pending step and cannot mark Slot 2/3
Ready based on Slot 1's global health or plugin status.

The follow-up integration must add a per-slot, verified install/handshake/test
surface before enabling the final Ready proof. Do not connect the legacy
`api.connect`, `api.runDiagnostics`, or `api.setApiKey` methods to secondary
wizard controls.
