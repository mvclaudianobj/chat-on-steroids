# Rede/VNC backend contract (Jarvis)

The renderer must consume the shared types in `src/shared/network-vnc.ts` and the
preload API methods below. The settings model is matrix-based, not one selected
endpoint. Defaults are `wg0` ports 5904-5906 at scale 1 and `tailscale0` ports
5907-5909 at scale 0.75; monitor order is DP-1-0, eDP-1, HDMI-1-0. ZeroTier
interfaces (`zt*`) use base port 5910 and scale 1. Every row uses three adjacent
ports, one per currently detected monitor.

- `networkVncStatus()` -> `NetworkVncStatus`: `vpnInterfaces`, `monitors`,
  `rows`, `cells` (also exposed as `ports` for compatibility),
  `legacyListeners`, settings, and per-cell `port`, `scale`, `clip`, `address`,
  `state`, `reason`, `pid`, `logPath`, `owned`.
- `networkVncSettings({enabled?, startWithApp?, basePorts?, scales?})` persists
  matrix settings. `enabled=false` stops only Chat Marks-owned processes.
- `networkVncStart({interfaceName,address,monitorId,port,provider?})` starts one cell.
- `networkVncStartBulk({scope:'all'|'network',provider?})` starts all eligible
  cells or one provider row; skipped/error cells are returned independently.
- `networkVncStop(port?)` stops one owned cell or all owned cells.
- `networkVncTakeover({port,pid,confirm:true})` is the only route that can stop
  an external legacy listener. It re-reads ss listener and ps commandline and
  requires exact PID/port plus explicit confirmation before SIGTERM.
- `networkVncLog(port)` returns a bounded tail of that port's local log.

Legacy VNC without `-rfbauth` is reported as
`active-outside-chatmarks-no-password`; it is never killed by refresh, bulk
start, stop-all or app shutdown. Takeover is an explicit destructive action.

Before binding, the backend re-discovers VPN IPv4 and monitor topology and
rechecks port availability. A mismatch aborts without starting x11vnc. The VNC
password is read only from Cofre K and stored by `x11vnc -storepasswd` under a
private temporary HOME; the resulting rfbauth file is mode 0600. No real VPN,
listener, x11vnc or user HOME was used by tests.
