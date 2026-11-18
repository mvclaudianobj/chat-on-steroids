/** Validated XRandR monitor geometry shared by the main process and tests. */
export interface LinuxMonitorInfo {
  /** XRandR output name; stable only for the current connected topology. */
  id: string;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  primary: boolean;
}

export interface LinuxMonitorState {
  session: 'x11' | 'wayland' | 'unavailable';
  captureAvailable: boolean;
  gnomePortalCompatible: boolean;
  monitors: LinuxMonitorInfo[];
  allowedMonitorIds: string[];
}

export function parseXrandrMonitors(output: string): LinuxMonitorInfo[] {
  if (typeof output !== 'string' || output.length > 128 * 1024) throw new Error('XRANDR_OUTPUT_INVALID');
  const monitors: LinuxMonitorInfo[] = [];
  const names = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+)\s+connected(?:\s+(primary))?(?:\s+(\d{1,5})x(\d{1,5})([+-]\d{1,6})([+-]\d{1,6}))?(?:\s|$)/.exec(line);
    if (!match || !match[3]) continue;
    const [, name, primary, rawWidth, rawHeight, rawX, rawY] = match;
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(name!) || names.has(name!)) throw new Error('XRANDR_OUTPUT_INVALID');
    const width = Number(rawWidth), height = Number(rawHeight), x = Number(rawX), y = Number(rawY);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
        width > 16384 || height > 16384 || !Number.isInteger(x) || !Number.isInteger(y) ||
        x < -32768 || y < -32768 || x + width > 32768 || y + height > 32768) {
      throw new Error('XRANDR_GEOMETRY_INVALID');
    }
    names.add(name!);
    monitors.push({ id: name!, name: name!, width, height, x, y, primary: primary === 'primary' });
  }
  if (monitors.filter(monitor => monitor.primary).length > 1) throw new Error('XRANDR_PRIMARY_AMBIGUOUS');
  return monitors.sort((a, b) => a.x - b.x || a.y - b.y || a.name.localeCompare(b.name));
}

/**
 * XRandR output coordinates may be negative when an output is left/above the
 * virtual desktop origin. XTest and x11grab address the virtual root, whose
 * origin is (0,0); translate the entire layout by its minimum x/y while
 * preserving relative positions and gaps. Reject layouts that do not fit the
 * actual X11 root dimensions rather than clipping or guessing.
 */
export function normalizeLinuxMonitorsToVirtualRoot(
  monitors: readonly LinuxMonitorInfo[], virtualWidth: number, virtualHeight: number
): LinuxMonitorInfo[] {
  if (!Number.isInteger(virtualWidth) || !Number.isInteger(virtualHeight) ||
      virtualWidth < 1 || virtualHeight < 1 || virtualWidth > 16384 || virtualHeight > 16384 ||
      !monitors.length) throw new Error('XRANDR_VIRTUAL_ROOT_INVALID');
  // Do not shift a layout whose outputs are already at positive virtual-root
  // coordinates. Only compensate a genuinely negative XRandR origin.
  const originX = Math.min(0, ...monitors.map(monitor => monitor.x));
  const originY = Math.min(0, ...monitors.map(monitor => monitor.y));
  const boundingRight = Math.max(...monitors.map(monitor => monitor.x + monitor.width));
  const boundingBottom = Math.max(...monitors.map(monitor => monitor.y + monitor.height));
  // A negative RandR origin can be translated only when the X11 root is exactly
  // the resulting bounding box. If the root has extra margins, its origin is
  // ambiguous from dimensions alone; refusing is safer than aiming at a shifted
  // monitor or exposing the wrong pixels.
  if ((originX < 0 || originY < 0) &&
      (boundingRight - originX !== virtualWidth || boundingBottom - originY !== virtualHeight)) {
    throw new Error('XRANDR_NEGATIVE_ORIGIN_UNVERIFIED');
  }
  const normalized = monitors.map(monitor => ({ ...monitor, x: monitor.x - originX, y: monitor.y - originY }));
  if (normalized.some(monitor => !Number.isInteger(monitor.x) || !Number.isInteger(monitor.y) ||
      monitor.x < 0 || monitor.y < 0 || monitor.width < 1 || monitor.height < 1 ||
      monitor.x + monitor.width > virtualWidth || monitor.y + monitor.height > virtualHeight)) {
    throw new Error('XRANDR_MONITOR_OUTSIDE_VIRTUAL_ROOT');
  }
  return normalized.sort((a, b) => a.x - b.x || a.y - b.y || a.name.localeCompare(b.name));
}

/** The absent preference means the primary output only; an explicit [] means none. */
export function resolveLinuxMonitorIds(monitors: readonly LinuxMonitorInfo[], configured?: readonly string[]): string[] {
  if (configured === undefined) {
    const primary = monitors.filter(monitor => monitor.primary);
    return primary.length === 1 ? [primary[0]!.id] : [];
  }
  const available = new Set(monitors.map(monitor => monitor.id));
  return [...new Set(configured.filter(id => available.has(id)))];
}

/** Stable across enumeration order; changes on output add/remove, geometry or primary changes. */
export function linuxMonitorTopologyFingerprint(monitors: readonly LinuxMonitorInfo[]): string {
  return JSON.stringify([...monitors]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, x, y, width, height, primary }) => [name, x, y, width, height, primary]));
}

export function pointWithinLinuxMonitors(point: { x: number; y: number }, monitors: readonly LinuxMonitorInfo[]): boolean {
  return Number.isInteger(point.x) && Number.isInteger(point.y) && monitors.some(monitor =>
    point.x >= monitor.x && point.y >= monitor.y &&
    point.x < monitor.x + monitor.width && point.y < monitor.y + monitor.height);
}

function segmentInterval(a: { x: number; y: number }, b: { x: number; y: number }, monitor: LinuxMonitorInfo): [number, number] | null {
  let low = 0, high = 1;
  const axes: Array<[number, number, number, number]> = [
    [a.x, b.x - a.x, monitor.x, monitor.x + monitor.width],
    [a.y, b.y - a.y, monitor.y, monitor.y + monitor.height]
  ];
  for (const [start, delta, min, max] of axes) {
    if (delta === 0) {
      if (start < min || start >= max) return null;
      continue;
    }
    let first = (min - start) / delta;
    let last = (max - start) / delta;
    if (first > last) [first, last] = [last, first];
    low = Math.max(low, first);
    high = Math.min(high, last);
    if (low > high) return null;
  }
  return [Math.max(0, low), Math.min(1, high)];
}

/** Proves the whole straight segment is covered by the union, not merely its endpoints. */
export function segmentWithinLinuxMonitors(a: { x: number; y: number }, b: { x: number; y: number }, monitors: readonly LinuxMonitorInfo[]): boolean {
  if (!pointWithinLinuxMonitors(a, monitors) || !pointWithinLinuxMonitors(b, monitors)) return false;
  const intervals = monitors.map(monitor => segmentInterval(a, b, monitor)).filter((value): value is [number, number] => value !== null)
    .sort((left, right) => left[0] - right[0] || right[1] - left[1]);
  let covered = 0;
  for (const [start, end] of intervals) {
    if (start > covered + 1e-9) return false;
    covered = Math.max(covered, end);
    if (covered >= 1 - 1e-9) return true;
  }
  return false;
}

export function pathWithinLinuxMonitors(points: readonly { x: number; y: number }[], monitors: readonly LinuxMonitorInfo[]): boolean {
  if (points.length < 2 || !points.every(point => pointWithinLinuxMonitors(point, monitors))) return false;
  for (let index = 1; index < points.length; index += 1) {
    if (!segmentWithinLinuxMonitors(points[index - 1]!, points[index]!, monitors)) return false;
  }
  return true;
}

/** A window may span adjacent selected monitors, but no pixel may cross an unselected gap. */
export function rectWithinLinuxMonitors(rect: { x: number; y: number; width: number; height: number }, monitors: readonly LinuxMonitorInfo[]): boolean {
  const { x, y, width, height } = rect;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return false;
  const right = x + width, bottom = y + height;
  const relevant = monitors.filter(monitor => monitor.x < right && monitor.x + monitor.width > x &&
    monitor.y < bottom && monitor.y + monitor.height > y);
  if (!relevant.length) return false;
  const xs = [...new Set([x, right, ...relevant.flatMap(monitor => [Math.max(x, monitor.x), Math.min(right, monitor.x + monitor.width)])])]
    .sort((a, b) => a - b);
  for (let index = 1; index < xs.length; index += 1) {
    const left = xs[index - 1]!, edge = xs[index]!;
    if (edge <= left) continue;
    const mid = left + (edge - left) / 2;
    const intervals = relevant.filter(monitor => mid >= monitor.x && mid < monitor.x + monitor.width)
      .map(monitor => [Math.max(y, monitor.y), Math.min(bottom, monitor.y + monitor.height)] as [number, number])
      .sort((a, b) => a[0] - b[0]);
    let covered = y;
    for (const [start, end] of intervals) {
      if (start > covered + 1e-9) break;
      covered = Math.max(covered, end);
      if (covered >= bottom - 1e-9) break;
    }
    if (covered < bottom - 1e-9) return false;
  }
  return true;
}
