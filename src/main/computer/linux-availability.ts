import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

export function linuxSession(env: NodeJS.ProcessEnv = process.env): 'x11' | 'wayland' | 'unavailable' {
  return env.XDG_SESSION_TYPE?.toLowerCase() === 'wayland' || !!env.WAYLAND_DISPLAY ? 'wayland' : env.DISPLAY ? 'x11' : 'unavailable';
}

const PROBE = `import ctypes,sys
try:
 x=ctypes.CDLL('libX11.so.6'); t=ctypes.CDLL('libXtst.so.6')
 x.XOpenDisplay.argtypes=[ctypes.c_char_p]; x.XOpenDisplay.restype=ctypes.c_void_p
 x.XCloseDisplay.argtypes=[ctypes.c_void_p]
 t.XTestQueryExtension.argtypes=[ctypes.c_void_p]*5; t.XTestQueryExtension.restype=ctypes.c_int
 d=x.XOpenDisplay(None)
 if not d: sys.exit(1)
 a=[ctypes.c_int() for _ in range(4)]
 ok=t.XTestQueryExtension(d,*(ctypes.byref(v) for v in a))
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

export function probeLinuxX11(env: NodeJS.ProcessEnv = process.env): boolean {
  if (linuxSession(env) !== 'x11') return false;
  if (!['python3', 'xwd', 'ffmpeg'].every(binary => executable(binary, env.PATH ?? ''))) return false;
  try {
    const result = spawnSync('python3', ['-c', PROBE], { env, shell: false, timeout: 1800, stdio: 'ignore' });
    return result.status === 0 && !result.error;
  } catch { return false; }
}

let cached: { key: string; at: number; value: boolean } | undefined;
export function linuxNativeAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (linuxSession(env) !== 'x11') return false;
  const key = [env.DISPLAY, env.XDG_SESSION_TYPE, env.WAYLAND_DISPLAY, env.XAUTHORITY, env.PATH].join('\0');
  if (cached?.key === key && Date.now() - cached.at < 5000) return cached.value;
  const value = probeLinuxX11(env);
  cached = { key, at: Date.now(), value };
  return value;
}
