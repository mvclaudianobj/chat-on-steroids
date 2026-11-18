import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import { parseXrandrMonitors } from '../../shared/linux-monitors.js';

export function linuxSession(env: NodeJS.ProcessEnv = process.env): 'x11' | 'wayland' | 'unavailable' {
  const type = env.XDG_SESSION_TYPE?.toLowerCase();
  if (type === 'wayland') return 'wayland';
  if (type === 'x11') return env.DISPLAY ? 'x11' : 'unavailable';
  return env.WAYLAND_DISPLAY ? 'wayland' : env.DISPLAY ? 'x11' : 'unavailable';
}

/** The GNOME portal consent diagnostic is meaningful only in a GNOME Wayland session. */
export function linuxGnomePortalCompatible(env: NodeJS.ProcessEnv = process.env): boolean {
  if (linuxSession(env) !== 'wayland') return false;
  const desktops = [env.XDG_CURRENT_DESKTOP, env.XDG_SESSION_DESKTOP, env.DESKTOP_SESSION]
    .filter((value): value is string => typeof value === 'string')
    .join(':').toLowerCase().split(/[:;,\s]+/).filter(Boolean);
  return desktops.some(value => value === 'gnome' || value.startsWith('gnome-') || value === 'ubuntu:gnome');
}

const XTEST_PROBE = `import ctypes,sys
try:
 x=ctypes.CDLL('libX11.so.6'); t=ctypes.CDLL('libXtst.so.6')
 x.XOpenDisplay.argtypes=[ctypes.c_char_p]; x.XOpenDisplay.restype=ctypes.c_void_p
 x.XCloseDisplay.argtypes=[ctypes.c_void_p]
 t.XTestQueryExtension.argtypes=[ctypes.c_void_p]+[ctypes.c_void_p]*4; t.XTestQueryExtension.restype=ctypes.c_int
 d=x.XOpenDisplay(None)
 if not d: sys.exit(1)
 a=ctypes.c_int(); b=ctypes.c_int(); c=ctypes.c_int(); e=ctypes.c_int()
 ok=t.XTestQueryExtension(d,ctypes.byref(a),ctypes.byref(b),ctypes.byref(c),ctypes.byref(e))
 x.XCloseDisplay(d)
 sys.exit(0 if ok else 1)
except Exception: sys.exit(1)`;

function executable(name: string, path: string): boolean {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    try { accessSync(join(dir, name), constants.X_OK); return true; } catch { /* continue */ }
  }
  return false;
}

export function probeLinuxScreenCapture(env: NodeJS.ProcessEnv = process.env): boolean {
  if (linuxSession(env) !== 'x11') return false;
  if (!['xrandr', 'ffmpeg'].every(binary => executable(binary, env.PATH ?? ''))) return false;
  try {
    const inventory = // --current reads the server's cached layout; --query re-probes every output and stalls
    // the whole X display (mouse included) for a moment on multi-monitor desks.
    spawnSync('xrandr', ['--current'], { env, shell: false, timeout: 1800, encoding: 'utf8', maxBuffer: 128 * 1024 });
    if (inventory.status !== 0 || inventory.error || !parseXrandrMonitors(inventory.stdout ?? '').length) return false;
    const display = env.DISPLAY;
    if (!display || !/^[A-Za-z0-9:._-]{1,128}$/.test(display)) return false;
    // Exercise the same per-region X11 grab path used by linux_observe, not just XOpenDisplay.
    const capture = spawnSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'x11grab',
      '-framerate', '1', '-video_size', '1x1', '-i', `${display}+0,0`, '-frames:v', '1', '-f', 'null', '-'],
    { env, shell: false, timeout: 2500, stdio: 'ignore' });
    return capture.status === 0 && !capture.error;
  } catch { return false; }
}

/** These probes run synchronously on the main process; keep them rare so the UI never stalls. */
const PROBE_CACHE_MS = 10 * 60_000;
/** A failed probe is retried sooner, so a capability that appears later is not hidden for long. */
const PROBE_RETRY_MS = 60_000;
let cached: { key: string; at: number; value: boolean } | undefined;
export function linuxScreenCaptureAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (linuxSession(env) !== 'x11') return false;
  const key = [env.DISPLAY, env.XDG_SESSION_TYPE, env.WAYLAND_DISPLAY, env.XAUTHORITY, env.PATH].join('\0');
  if (cached?.key === key && Date.now() - cached.at < (cached.value ? PROBE_CACHE_MS : PROBE_RETRY_MS)) return cached.value;
  const value = probeLinuxScreenCapture(env);
  cached = { key, at: Date.now(), value };
  return value;
}

export function probeLinuxPhysicalInput(env: NodeJS.ProcessEnv = process.env): boolean {
  if (linuxSession(env) !== 'x11' || !['python3', 'xinput'].every(binary => executable(binary, env.PATH ?? ''))) return false;
  try {
    const result = spawnSync('python3', ['-c', XTEST_PROBE], { env, shell: false, timeout: 1800, stdio: 'ignore' });
    return result.status === 0 && !result.error;
  } catch { return false; }
}

let inputCached: { key: string; at: number; value: boolean } | undefined;
export function linuxPhysicalInputAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (linuxSession(env) !== 'x11') return false;
  const key = [env.DISPLAY, env.XDG_SESSION_TYPE, env.WAYLAND_DISPLAY, env.XAUTHORITY, env.PATH].join('\0');
  if (inputCached?.key === key && Date.now() - inputCached.at < (inputCached.value ? PROBE_CACHE_MS : PROBE_RETRY_MS)) return inputCached.value;
  const value = probeLinuxPhysicalInput(env);
  inputCached = { key, at: Date.now(), value };
  return value;
}
