import { describe, expect, it } from 'vitest';
import { parseXrandrMonitors, resolveLinuxMonitorIds, linuxMonitorTopologyFingerprint,
  normalizeLinuxMonitorsToVirtualRoot, pointWithinLinuxMonitors, segmentWithinLinuxMonitors,
  pathWithinLinuxMonitors, rectWithinLinuxMonitors } from '../src/shared/linux-monitors.js';

const xrandr = `Screen 0: minimum 320 x 200, current 3840 x 1080, maximum 16384 x 16384
DP-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 600mm x 340mm
HDMI-1 connected 1920x1080+1920+0 (normal left inverted right x axis y axis) 520mm x 290mm
DP-2 disconnected (normal left inverted right x axis y axis)`;

describe('X11 monitor policy', () => {
  it('parses connected outputs, resolution, signed position and primary marker', () => {
    expect(parseXrandrMonitors(xrandr)).toEqual([
      { id: 'DP-1', name: 'DP-1', width: 1920, height: 1080, x: 0, y: 0, primary: true },
      { id: 'HDMI-1', name: 'HDMI-1', width: 1920, height: 1080, x: 1920, y: 0, primary: false }
    ]);
    expect(parseXrandrMonitors('DP-1 connected 1280x720-1280+0')).toMatchObject([{ x: -1280, y: 0 }]);
  });
  it('normalizes negative xrandr offsets into virtual-root coordinates without changing relative layout', () => {
    const raw = parseXrandrMonitors('HDMI-1 connected 100x100-100-50\nDP-1 connected primary 100x100+0-50\nDP-2 connected 100x100-100+50');
    const normalized = normalizeLinuxMonitorsToVirtualRoot(raw, 200, 200);
    expect(normalized).toEqual([
      { id: 'HDMI-1', name: 'HDMI-1', width: 100, height: 100, x: 0, y: 0, primary: false },
      { id: 'DP-2', name: 'DP-2', width: 100, height: 100, x: 0, y: 100, primary: false },
      { id: 'DP-1', name: 'DP-1', width: 100, height: 100, x: 100, y: 0, primary: true }
    ]);
    expect(pointWithinLinuxMonitors({ x: 10, y: 10 }, normalized)).toBe(true);
    expect(pointWithinLinuxMonitors({ x: 110, y: 10 }, normalized)).toBe(true);
    expect(() => normalizeLinuxMonitorsToVirtualRoot(raw, 300, 200)).toThrow('XRANDR_NEGATIVE_ORIGIN_UNVERIFIED');
  });
  it('preserves gaps after normalization and refuses layouts outside the virtual root', () => {
    const raw = parseXrandrMonitors('LEFT connected 100x100-200+0\nRIGHT connected 100x100+0+0');
    const normalized = normalizeLinuxMonitorsToVirtualRoot(raw, 300, 100);
    expect(normalized.map(monitor => monitor.x)).toEqual([0, 200]);
    expect(pointWithinLinuxMonitors({ x: 150, y: 50 }, normalized)).toBe(false);
    expect(() => normalizeLinuxMonitorsToVirtualRoot(raw, 250, 100)).toThrow('XRANDR_NEGATIVE_ORIGIN_UNVERIFIED');
    expect(() => normalizeLinuxMonitorsToVirtualRoot([], 300, 100)).toThrow('XRANDR_VIRTUAL_ROOT_INVALID');
  });
  it('does not shift an already nonnegative layout inside the virtual root', () => {
    const raw = parseXrandrMonitors('DP-1 connected primary 100x100+50+0');
    expect(normalizeLinuxMonitorsToVirtualRoot(raw, 200, 100)[0]).toMatchObject({ x: 50, y: 0 });
  });
  it('defaults only to primary and treats an explicit empty selection as deny-all', () => {
    const monitors = parseXrandrMonitors(xrandr);
    expect(resolveLinuxMonitorIds(monitors)).toEqual(['DP-1']);
    expect(resolveLinuxMonitorIds(monitors, ['HDMI-1'])).toEqual(['HDMI-1']);
    expect(resolveLinuxMonitorIds(monitors, [])).toEqual([]);
    expect(resolveLinuxMonitorIds(monitors, ['HDMI-1', 'missing', 'HDMI-1'])).toEqual(['HDMI-1']);
  });
  it('fails closed on malformed, duplicate or ambiguous monitor metadata', () => {
    expect(() => parseXrandrMonitors('DP-1 connected 99999x1080+0+0')).toThrow();
    expect(() => parseXrandrMonitors('DP-1 connected 1920x1080+0+0\nDP-1 connected 1920x1080+0+0')).toThrow();
    expect(() => parseXrandrMonitors('DP-1 connected primary 1920x1080+0+0\nHDMI-1 connected primary 1920x1080+0+0')).toThrow();
  });
  it('detects topology changes independent of enumeration order', () => {
    const monitors = parseXrandrMonitors(xrandr);
    expect(linuxMonitorTopologyFingerprint(monitors)).toBe(linuxMonitorTopologyFingerprint([...monitors].reverse()));
    expect(linuxMonitorTopologyFingerprint(monitors)).not.toBe(linuxMonitorTopologyFingerprint(monitors.map(m => ({ ...m, x: m.x + 1 }))));
  });
  it('rejects unauthorized coordinates, including negative monitors and empty gaps', () => {
    const monitors = parseXrandrMonitors('DP-1 connected primary 100x100+0+0\nHDMI-1 connected 100x100+200+0');
    expect(pointWithinLinuxMonitors({ x: 50, y: 50 }, [monitors[0]!])).toBe(true);
    expect(pointWithinLinuxMonitors({ x: 150, y: 50 }, [monitors[0]!])).toBe(false);
    expect(pointWithinLinuxMonitors({ x: -10, y: 50 }, [monitors[0]!])).toBe(false);
    expect(segmentWithinLinuxMonitors({ x: 90, y: 50 }, { x: 210, y: 50 }, monitors)).toBe(false);
  });
  it('allows continuous paths across adjacent permitted monitors but rejects paths through gaps', () => {
    const monitors = parseXrandrMonitors('DP-1 connected primary 100x100+0+0\nHDMI-1 connected 100x100+100+0');
    expect(pathWithinLinuxMonitors([{ x: 10, y: 50 }, { x: 190, y: 50 }], monitors)).toBe(true);
    expect(pathWithinLinuxMonitors([{ x: 10, y: 50 }, { x: 190, y: 50 }], [monitors[0]!])).toBe(false);
  });
  it('requires the whole window rectangle to be covered by selected monitors', () => {
    const monitors = parseXrandrMonitors('DP-1 connected primary 100x100+0+0\nHDMI-1 connected 100x100+100+0');
    expect(rectWithinLinuxMonitors({ x: 80, y: 10, width: 40, height: 80 }, monitors)).toBe(true);
    expect(rectWithinLinuxMonitors({ x: 80, y: 10, width: 40, height: 80 }, [monitors[0]!])).toBe(false);
  });
});
