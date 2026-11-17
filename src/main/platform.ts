import os from 'node:os';
import { readFileSync } from 'node:fs';
import { linuxScreenCaptureAvailable, linuxPhysicalInputAvailable } from './computer/linux-availability.js';
import { DESKTOP_CAPABILITIES, type Capabilities, type PlatformInfo } from '../shared/types.js';
import { parseOsRelease, resolveMarksCompatibility, type MarksCompatibility, type MarksFeature, type MarksHost } from '../shared/marks-platform-compat.js';

export function hostMarksEnvironment(
  platform: string = process.platform,
  osRelease?: string,
  session?: string,
  display: { wayland?: string; x11?: string } = {
    wayland: process.env.WAYLAND_DISPLAY,
    x11: process.env.DISPLAY
  }
): MarksHost {
  let release = osRelease;
  if (platform === 'linux' && release === undefined) {
    try { release = readFileSync('/etc/os-release', 'utf8'); }
    catch { release = ''; }
  }
  const distro = platform === 'linux' ? parseOsRelease(release ?? '') : { distroId: null, distroVersion: null };
  const rawSession = (session ?? process.env.XDG_SESSION_TYPE ?? '').toLowerCase();
  const graphicalSession = rawSession === 'x11' || rawSession === 'wayland' ? rawSession
    : display.wayland ? 'wayland'
    : display.x11 ? 'x11'
    : rawSession ? 'other' : null;
  return { os: platform, ...distro, session: graphicalSession };
}

export function hostMarksCompatibility(): MarksCompatibility {
  const host = hostMarksEnvironment();
  const compatibility = resolveMarksCompatibility(host);
  // Report the actual backend state, not merely the distribution/session name.
  // Wayland keeps its more specific portal explanation from the shared policy.
  if (host.os === 'linux' && host.session === 'x11' && !linuxScreenCaptureAvailable()) {
    compatibility['linux-screen-capture'] = {
      ...compatibility['linux-screen-capture'], status: 'unavailable',
      reason: 'Linux X11 screenshot capture is unavailable: an accessible X11 display, python3, xwd and ffmpeg are required.'
    };
  }
  if (host.os === 'linux' && host.session === 'x11' && !linuxPhysicalInputAvailable()) {
    compatibility['linux-screen-input'] = {
      ...compatibility['linux-screen-input'], status: 'unavailable',
      reason: 'Linux X11 physical input requires an accessible XTest extension, python3 and xinput for the physical Escape emergency-stop listener.'
    };
  }
  return compatibility;
}

/** Main-process guard. A stale renderer, imported setting or IPC caller cannot enable unsupported features. */
export function assertMarksFeature(feature: MarksFeature, compat: MarksCompatibility): void {
  const support = compat[feature];
  if (support.status === 'unavailable') throw new Error(`unsupported_platform: ${support.name}: ${support.reason}`);
}

export function requireMarksFeature(feature: MarksFeature): void {
  assertMarksFeature(feature, hostMarksCompatibility());
}

/** ScreenCaptureKit is present from macOS 12.3 (Darwin 21.4). */
export function macOSDesktopAutomationSupported(release: string): boolean {
  const [major = 0, minor = 0] = release.split('.').map((part) => Number.parseInt(part, 10) || 0);
  return major > 21 || (major === 21 && minor >= 4);
}

export function desktopAutomationSupported(
  platform: NodeJS.Platform = process.platform,
  release?: string
): boolean {
  if (platform === 'win32') return true;
  // Linux native app control is a separate, explicit opt-in surface. This broad
  // product flag remains false; hostMarksCompatibility probes XTest independently.
  if (platform === 'linux') return false;
  if (platform !== 'darwin') return false;
  // An explicit cross-platform projection models a supported Mac. The real host uses its actual
  // Darwin release so Core remains available on macOS 12.0-12.2 while Desktop stays hidden.
  return release !== undefined || process.platform === 'darwin'
    ? macOSDesktopAutomationSupported(release ?? os.release())
    : true;
}

export function hostPlatformInfo(
  platform: NodeJS.Platform = process.platform,
  release?: string
): PlatformInfo {
  if (platform === 'win32') return { family: 'windows', name: 'Windows', desktopAutomation: true };
  if (platform === 'darwin') {
    return { family: 'macos', name: 'macOS', desktopAutomation: desktopAutomationSupported(platform, release) };
  }
  if (platform === 'linux') return { family: 'linux', name: 'Linux', desktopAutomation: desktopAutomationSupported(platform, release) };
  return { family: 'other', name: platform, desktopAutomation: false };
}

/**
 * Keep browser screen/control portable; Electron supports text clipboard on Linux
 * while native X11/XTest input is separately probed and gated by the Linux opt-in.
 * Native registrars check backend availability separately; stored grants are never erased.
 */
export function capabilitiesForPlatform(
  capabilities: Capabilities,
  platform: NodeJS.Platform = process.platform,
  release?: string
): Capabilities {
  if (desktopAutomationSupported(platform, release) || platform === 'linux') return capabilities;
  const next = { ...capabilities };
  // Screen/control also govern the Chromium extension on every OS. Only native
  // clipboard capabilities disappear here; native tool registration checks its backend.
  for (const capability of DESKTOP_CAPABILITIES) if (capability !== 'screen' && capability !== 'control') next[capability] = false;
  return next;
}
