# Linux Desktop integration — portal capture, AT-SPI and X11/XTest control

This document preserves the staged history while describing the current capability split:
Wayland portal screenshots, semantic AT-SPI observation and physical X11/XTest input
under the per-chat control lease.

## Packaged backend and activation preflight

Linux AppImage and DEB builds stage the upstream `agent-desktop` 1.0.2 CLI plus its
`agent-desktop-linux-clipboard-owner` helper. `fetch-agent-desktop.mjs` selects the x86_64 or
aarch64 GNU/Linux release, verifies the published SHA-256 before extraction, and stages only
those two executables plus a version marker. The full Apache-2.0 license and per-architecture
hashes ship in `THIRD-PARTY-NOTICES.txt`. No system package is installed by the build.

At runtime the main process looks first in the packaged `resources/agent-desktop` directory,
then in the user's `~/.local/bin/agent-desktop`. `/controlar-maquina` verifies the executable's
OS and exact version before arming the chat's control lease. A missing or unsupported backend
leaves the lease off and shows a translated update/reinstall message before any desktop action.
The CLI and clipboard helper must remain side by side.

## Part 2 — read-only screenshot user flow

1. In Linux Settings, choose **Allow native Linux Desktop access**. The switch
   is off for new and upgraded installations. Enable **Screen** permission
   separately; ordinary browser permission is not equivalent.
2. With the CoS window focused, choose **Request screenshot permission**.
   GNOME Wayland may present a portal confirmation. The diagnostic returns
   only success/failure and PNG byte length; screen pixels are discarded.
3. The original part 2 exposed `linux_observe` with only
   `{what:'screenshot',display:0}`. The MCP screenshot tool admits only display 0;
   other display indexes are rejected even though the standalone backend can
   address them. Its answer uses MCP image content and
   explicit **display**, not window, metadata. Part 2 added no click, type,
   control or accessibility snapshot. The current tool also lists apps/windows/displays
   and obtains one-window AT-SPI snapshots. A Wayland portal screenshot does not create
   a physical-input frame.

## Part 2 — screenshot security and lifecycle

- Screenshot transport is pinned to the reviewed Linux `agent-desktop` 1.0.2
  contract. In part 2, its subprocess adapter had only version and screenshot
  commands; part 3 adds bounded inventory, snapshot and semantic actions.
  Neither stage uses shell execution or generic argument pass-through.
- The backend output, decoded pixels and MCP wire image are bounded and
  verified. Invalid or refused portal answers never expose private text or
  image bytes in logs or user-facing error messages.
- Live native opt-in and Screen permissions are checked before every portal
  request, after asynchronous waits and again before emitting pixels. Revocation
  invalidates the observation, not just future operations.
- IPC consent is sender-bound to the main window and requires focus. Concurrent
  requests are refused; a denial, timeout or failure is never automatically
  retried. The screenshot itself never reaches the renderer.
- Opt-in changes reset the model-facing Desktop schema cache. A previously
  registered tool cannot remain in discovery with stale permission.
- A command with no proven session/chat cannot read the screen unless the
  separate legacy `ui.desktopUnattributed` opt-in explicitly allows it.

## Validation and staged rollout

Part 2 unit tests exercise invalid envelopes, PNG dimensions, bounded output,
backend version, missing grant, late revocation, and the absence of native
action schemas at that stage. The renderer tests exercise saving, consent,
translations and discarding capture bytes. GNOME portal consent must be accepted by a person
for a true end-to-end screenshot; unit-test data does **not** prove a live grant.
Linux UI/packaging acceptance must run in an isolated app instance.

## Current semantic and physical control

The follow-on stage adds app/window/display inventory and accessibility
snapshots. Each snapshot belongs to a proven chat and Setup profile, has a
bounded lifetime and is restricted to an exact nonbrowser window/process.
`linux_act` may click or set a value through a fresh semantic ref under live Control
permission. On X11 only, it also accepts typed physical actions (move, click,
double-click, scroll, drag, brush stroke, keypress, type and sequence) tied to a
fresh, single-use screenshot frame. It revalidates owner, target and permission after
approval and immediately before input. Receipts are delivered/refused/unknown; unknown
is never automatically retried.

Unattributed observations, when separately opted into, have ephemeral
non-actionable refs. The GNOME Wayland portal here is screenshot-only; it does not grant
RemoteDesktop pointer/keyboard input. `linux-native.ts` refuses Wayland and never falls
back to XTest there. Physical Escape×3 is supported only when the X11 `xinput test-xi2`
listener starts; it counts three physical Escape presses within one second and ignores
synthetic XTEST events. Screenshot consent alone grants no native input.
