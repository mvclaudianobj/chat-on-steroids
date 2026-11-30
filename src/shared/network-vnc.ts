import type { LinuxMonitorInfo } from './linux-monitors.js';

export type NetworkVpnProvider = 'wireguard' | 'zerotier' | 'tailscale';
export type NetworkVpnInterface = { provider: NetworkVpnProvider; interfaceName: string; ipv4: string; state: 'connected'; networkId?: string; label?: string };
export type NetworkVncCellState = 'stopped' | 'starting' | 'running' | 'stopping' | 'skipped' | 'failed' | 'legacy';
export interface NetworkVncCell {
  id: string; provider: NetworkVpnProvider; interfaceName: string; monitorId: string; port: number;
  scale: number; clip: string; address: string | null; state: NetworkVncCellState; reason: string | null;
  pid: number | null; logPath: string; owned: boolean; legacyListener: NetworkVncLegacyListener | null;
}
export interface NetworkVncLegacyListener {
  port: number; pid: number; command: string; address: string; interfaceName: string;
  state: 'active-outside-chatmarks-no-password'; takeoverAllowed: boolean;
}
export interface NetworkVncRow { provider: NetworkVpnProvider; interfaceName: string; address: string | null; scale: number; basePort: number; clipByMonitor: Record<string, string> }
export interface NetworkVncSettings { enabled: boolean; startWithApp: boolean; basePorts: Record<NetworkVpnProvider, number>; scales: Record<NetworkVpnProvider, number> }
export interface NetworkVncStatus {
  platformSupported: boolean; x11Available: boolean; settings: NetworkVncSettings;
  vpnInterfaces: NetworkVpnInterface[]; monitors: LinuxMonitorInfo[]; rows: NetworkVncRow[];
  cells: NetworkVncCell[]; ports: NetworkVncCell[]; legacyListeners: NetworkVncLegacyListener[];
  requiredVaultEntries: { wireguardConfigPrefix: 'network/wireguard/'; vncPasswordName: 'network/vnc/password' };
}
export type NetworkVncSettingsPatch = Partial<Omit<NetworkVncSettings, 'basePorts' | 'scales'>> & { basePorts?: Partial<Record<NetworkVpnProvider, number>>; scales?: Partial<Record<NetworkVpnProvider, number>> };
export type NetworkVncConnectRequest = { provider: 'wireguard'; interfaceName: string } | { provider: 'zerotier'; networkId: string } | { provider: 'tailscale' };
export type NetworkVncDisconnectRequest = NetworkVncConnectRequest;
export interface NetworkVncStartRequest { interfaceName: string; address: string; monitorId: string; port: number; provider?: NetworkVpnProvider }
export interface NetworkVncBulkStartRequest { scope: 'all' | 'network'; provider?: NetworkVpnProvider }
export interface NetworkVncTakeoverRequest { port: number; pid: number; confirm: true }

export const NETWORK_VNC_DEFAULTS = Object.freeze({
  monitors: ['DP-1-0', 'eDP-1', 'HDMI-1-0'] as const,
  networks: {
    wireguard: { interfaceName: 'wg0', basePort: 5904, scale: 1 },
    tailscale: { interfaceName: 'tailscale0', basePort: 5907, scale: 0.75 },
    zerotier: { interfaceName: 'zt*', basePort: 5910, scale: 1 }
  }
});
export const NETWORK_VNC_VAULT = Object.freeze({ wireguardPrefix: 'network/wireguard/' as const, password: 'network/vnc/password' as const });
