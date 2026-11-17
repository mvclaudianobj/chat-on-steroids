/** Explicit composer screenshot action: X11 only, no clipboard or arbitrary paths. */
import type { BrowserWindow } from 'electron';
import { linuxCapture } from './linux-native.js';
import { hostMarksCompatibility } from '../platform.js';

export type ComposerCaptureReason = 'unsupported' | 'wayland' | 'x11-unavailable' | null;
export type ComposerCaptureSupport = { enabled: boolean; reason: ComposerCaptureReason };
type CaptureWindow = Pick<BrowserWindow, 'isDestroyed' | 'isVisible' | 'hide' | 'show' | 'focus'>;
type CaptureResult = { name: string; mime: 'image/png'; bytes: Uint8Array };

export function composerCaptureSupport(
  platform: NodeJS.Platform = process.platform,
  wayland = process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY,
  supported = hostMarksCompatibility()['linux-screen-capture'].status !== 'unavailable'
): ComposerCaptureSupport {
  if (platform !== 'linux') return { enabled: false, reason: 'unsupported' };
  if (wayland) return { enabled: false, reason: 'wayland' };
  if (!supported) return { enabled: false, reason: 'x11-unavailable' };
  return { enabled: true, reason: null };
}

/** Hide our window before xwd captures the root screen, and always restore it. */
export async function captureComposerScreen(
  window: CaptureWindow | null,
  options: {
    support?: ComposerCaptureSupport;
    capture?: typeof linuxCapture;
    settle?: () => Promise<void>;
  } = {}
): Promise<CaptureResult> {
  const support = options.support ?? composerCaptureSupport();
  if (!support.enabled) throw new Error('unsupported_platform: ' + support.reason);
  if (!window || window.isDestroyed()) throw new Error('No application window is available for capture');
  const visible = window.isVisible();
  try {
    if (visible) {
      window.hide();
      await (options.settle ?? (() => new Promise<void>(resolve => setTimeout(resolve, 280))))();
    }
    // linuxCapture already bounds its xwd input, PNG output (5 MB), geometry
    // and timeout. Return only bytes, never a screenshot file or host path.
    const screenshot = await (options.capture ?? linuxCapture)(1920);
    const bytes = Buffer.from(screenshot.data, 'base64');
    if (bytes.byteLength < 24 || bytes.byteLength > 5_000_000 ||
        bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
      throw new Error('Invalid or oversized X11 screenshot');
    return { name: 'screen-capture.png', mime: 'image/png', bytes: new Uint8Array(bytes) };
  } finally {
    if (visible && !window.isDestroyed()) { window.show(); window.focus(); }
  }
}
