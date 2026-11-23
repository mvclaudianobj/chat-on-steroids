import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
import { isIPv4 } from 'node:net';
import type { ControlApiBind, ControlApiInterface } from '../shared/control-api.js';

type InterfaceMap = Record<string, NetworkInterfaceInfo[] | undefined>;

/** Only overlay adapters named by the product contract may widen the loopback listener. */
export function isControlApiOverlayName(name: string): boolean {
  return name === 'wg_zt' || /^wg_zt\d+$/.test(name) || name.startsWith('tailscale');
}

function privateOrOverlayIpv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number);
  if (a === undefined || b === undefined) return false;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Current private IPv4 choices. Public/arbitrary adapters never become UI choices. */
export function availableControlApiInterfaces(all: InterfaceMap = networkInterfaces()): ControlApiInterface[] {
  const owners = new Map<string, string[]>();
  for (const [name, addresses] of Object.entries(all)) {
    for (const info of addresses ?? []) {
      if (info.family === 'IPv4' && !info.internal && isIPv4(info.address)) {
        const names = owners.get(info.address) ?? [];
        names.push(name);
        owners.set(info.address, names);
      }
    }
  }

  const choices: ControlApiInterface[] = [];
  for (const [name, addresses] of Object.entries(all)) {
    if (!isControlApiOverlayName(name)) continue;
    for (const info of addresses ?? []) {
      if (info.family !== 'IPv4' || info.internal || !privateOrOverlayIpv4(info.address)) continue;
      // Binding an address shared with any other adapter could expose it on that adapter too.
      if ((owners.get(info.address)?.length ?? 0) !== 1) continue;
      choices.push({ interfaceName: name, address: info.address });
    }
  }
  return choices.sort((left, right) => left.interfaceName.localeCompare(right.interfaceName) || left.address.localeCompare(right.address));
}

export interface ResolvedControlApiBind {
  address: string;
  interfaceName: string | null;
}

export function resolveControlApiBind(bind: ControlApiBind, available = availableControlApiInterfaces()): ResolvedControlApiBind | null {
  if (bind.kind === 'loopback') return { address: '127.0.0.1', interfaceName: null };
  if (!isControlApiOverlayName(bind.interfaceName) || !privateOrOverlayIpv4(bind.address)) return null;
  return available.some(item => item.interfaceName === bind.interfaceName && item.address === bind.address)
    ? { address: bind.address, interfaceName: bind.interfaceName }
    : null;
}
