import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/main/platform.js', () => ({ hostMarksCompatibility: () => ({
  'linux-screen-input': { status: 'unavailable' },
  'linux-screen-capture': { status: 'verified' }
}) }));
import { captureComposerScreen, composerCaptureSupport } from '../src/main/computer/composer-screenshot.js';

const png = () => {
  const bytes = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
  bytes.writeUInt32BE(320, 16); bytes.writeUInt32BE(200, 20);
  return bytes.toString('base64');
};

describe('composer screenshot', () => {
  it('follows X11-only capability on all platforms', () => {
    expect(composerCaptureSupport('win32', false, true)).toEqual({ enabled: false, reason: 'unsupported' });
    expect(composerCaptureSupport('darwin', false, true)).toEqual({ enabled: false, reason: 'unsupported' });
    expect(composerCaptureSupport('linux', true, true)).toEqual({ enabled: false, reason: 'wayland' });
    expect(composerCaptureSupport('linux', false, false)).toEqual({ enabled: false, reason: 'x11-unavailable' });
    expect(composerCaptureSupport('linux', false, true)).toEqual({ enabled: true, reason: null });
  });
  it('keeps composer screenshot capture available while physical Linux input is unavailable', () => {
    expect(composerCaptureSupport('linux', false)).toEqual({ enabled: true, reason: null });
  });
  it('hides before capture, restores in success and failure, with bounded PNG', async () => {
    const events: string[] = [];
    const window = { isDestroyed: () => false, isVisible: () => true,
      hide: () => events.push('hide'), show: () => events.push('show'), focus: () => events.push('focus') };
    const capture = vi.fn(async () => {
      events.push('capture');
      return { data: png(), width: 320, height: 200, nativeWidth: 320, nativeHeight: 200 };
    });
    const options = { support: { enabled: true, reason: null } as const, capture,
      settle: async () => { events.push('settle'); } };
    const result = await captureComposerScreen(window as never, options);
    expect(result).toMatchObject({ name: 'screen-capture.png', mime: 'image/png' });
    expect(events).toEqual(['hide', 'settle', 'capture', 'show', 'focus']);
    events.length = 0;
    await expect(captureComposerScreen(window as never, {
      ...options, capture: async () => { throw new Error('xwd failed'); }
    })).rejects.toThrow('xwd failed');
    expect(events).toEqual(['hide', 'settle', 'show', 'focus']);
    await expect(captureComposerScreen(window as never, {
      ...options, capture: async () => ({ data: Buffer.alloc(5_000_001).toString('base64'), width: 1, height: 1, nativeWidth: 1, nativeHeight: 1 })
    })).rejects.toThrow('Invalid or oversized');
  });
});
