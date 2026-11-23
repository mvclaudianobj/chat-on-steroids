import { describe, expect, it } from 'vitest';
import { availableControlApiInterfaces, isControlApiOverlayName, resolveControlApiBind } from '../src/main/control-api-binding.js';

const iface = (address: string, internal = false) => ({ address, netmask: '255.255.255.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal, cidr: `${address}/24` });

describe('Local Control API interface binding', () => {
  it('recognizes only the named WireGuard and Tailscale adapter families', () => {
    expect(isControlApiOverlayName('wg_zt')).toBe(true);
    expect(isControlApiOverlayName('wg_zt2')).toBe(true);
    expect(isControlApiOverlayName('tailscale0')).toBe(true);
    for (const name of ['wg0', 'eth0', 'wlan0', 'lo', 'tailscale-public']) expect(isControlApiOverlayName(name)).toBe(name === 'tailscale-public');
  });

  it('offers current private IPv4 addresses only on approved adapters', () => {
    const available = availableControlApiInterfaces({
      wg_zt: [iface('10.4.0.2')], tailscale0: [iface('100.100.0.4')],
      eth0: [iface('192.168.1.8')], tailscale1: [iface('203.0.113.8')],
      wg_zt3: [iface('10.4.0.3')]
    });
    expect(available).toEqual([
      { interfaceName: 'tailscale0', address: '100.100.0.4' },
      { interfaceName: 'wg_zt', address: '10.4.0.2' },
      { interfaceName: 'wg_zt3', address: '10.4.0.3' }
    ]);
  });

  it('excludes an overlay address also assigned to another adapter', () => {
    expect(availableControlApiInterfaces({
      tailscale0: [iface('100.100.0.4')], eth0: [iface('100.100.0.4')]
    })).toEqual([]);
  });

  it('resolves only the exact current interface and address, with loopback as the default', () => {
    const available = [{ interfaceName: 'tailscale0', address: '100.100.0.4' }];
    expect(resolveControlApiBind({ kind: 'loopback' }, available)).toEqual({ address: '127.0.0.1', interfaceName: null });
    expect(resolveControlApiBind({ kind: 'overlay', interfaceName: 'tailscale0', address: '100.100.0.4' }, available)).toEqual({ address: '100.100.0.4', interfaceName: 'tailscale0' });
    for (const bind of [
      { kind: 'overlay' as const, interfaceName: 'eth0', address: '192.168.1.8' },
      { kind: 'overlay' as const, interfaceName: 'tailscale0', address: '203.0.113.8' },
      { kind: 'overlay' as const, interfaceName: 'tailscale0', address: '0.0.0.0' },
      { kind: 'overlay' as const, interfaceName: 'tailscale0', address: '2001:db8::1' }
    ]) expect(resolveControlApiBind(bind, available)).toBeNull();
  });
});
