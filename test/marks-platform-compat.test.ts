import { describe, expect, it } from 'vitest';
import { MARKS_FEATURES, parseOsRelease, resolveMarksCompatibility } from '../src/shared/marks-platform-compat.js';
import { assertMarksFeature, hostMarksEnvironment } from '../src/main/platform.js';
import { statSync } from 'node:fs';
import { expectPrivateMode } from './helpers.js';

describe('Marks platform compatibility', () => {
  it('parses real os-release fixtures without interpreting their contents', () => {
    expect(parseOsRelease('NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\n')).toEqual({ distroId: 'ubuntu', distroVersion: '24.04' });
    expect(parseOsRelease("ID='debian'\nVERSION_ID='12'")).toEqual({ distroId: 'debian', distroVersion: '12' });
    expect(parseOsRelease('ID=fedora\nVERSION_ID=41')).toEqual({ distroId: 'fedora', distroVersion: '41' });
    expect(parseOsRelease('ID=$(touch /tmp/foo)')).toEqual({ distroId: '$(touch /tmp/foo)', distroVersion: null });
    expect(hostMarksEnvironment('linux', 'ID=debian\nVERSION_ID="12"', 'wayland')).toEqual({
      os: 'linux', distroId: 'debian', distroVersion: '12', session: 'wayland'
    });
    expect(hostMarksEnvironment('linux', 'ID=ubuntu', '', { x11: ':0' }).session).toBe('x11');
    expect(hostMarksEnvironment('linux', 'ID=ubuntu', '', { wayland: 'wayland-0' }).session).toBe('wayland');
    expect(hostMarksEnvironment('linux', 'ID=ubuntu', 'tty', { x11: ':1' }).session).toBe('x11');
    expect(hostMarksEnvironment('linux', 'ID=ubuntu', 'tty', {}).session).toBe('other');
    expect(hostMarksEnvironment('linux', 'ID=ubuntu', '', {}).session).toBeNull();
  });

  it('detects the clipboard graphical provider when XDG_SESSION_TYPE is missing', () => {
    const previous = process.env.XDG_SESSION_TYPE;
    delete process.env.XDG_SESSION_TYPE;
    try {
      const host = hostMarksEnvironment('linux', 'ID=ubuntu\nVERSION_ID=24.04', undefined, { x11: ':77' });
      expect(host.session).toBe('x11');
      expect(resolveMarksCompatibility(host)['linux-clipboard'].status).toBe('verified');
      const wayland = hostMarksEnvironment('linux', 'ID=debian\nVERSION_ID=12', undefined, { wayland: 'wayland-0' });
      expect(wayland.session).toBe('wayland');
      expect(resolveMarksCompatibility(wayland)['linux-clipboard'].status).toBe('verified');
      expect(resolveMarksCompatibility(hostMarksEnvironment('linux', 'ID=ubuntu', undefined, {}))['linux-clipboard'].status).toBe('unavailable');
    } finally {
      if (previous === undefined) delete process.env.XDG_SESSION_TYPE;
      else process.env.XDG_SESSION_TYPE = previous;
    }
  });

  it('covers every declared Marks feature with a verified Linux status', () => {
    const compatibility = resolveMarksCompatibility({ os: 'linux', distroId: 'ubuntu', distroVersion: '24.04', session: 'x11' });
    expect(Object.keys(compatibility).sort()).toEqual(Object.keys(MARKS_FEATURES).sort());
    expect(compatibility.whatsapp.status).toBe('verified');
    expect(compatibility.brain.status).toBe('verified');
    expect(compatibility.cluster.status).toBe('unavailable');
  });

  it('classifies unknown distros as experimental and Linux-only features as unsupported elsewhere', () => {
    const fedora = resolveMarksCompatibility({ os: 'linux', distroId: 'fedora', distroVersion: '42', session: 'wayland' });
    expect(fedora.brain.status).toBe('experimental');
    expect(fedora.vms.status).toBe('experimental');
    const windows = resolveMarksCompatibility({ os: 'win32', distroId: null, distroVersion: null, session: null });
    expect(windows.brain.status).toBe('unavailable');
    expect(windows.ccr.status).toBe('unavailable');
    expect(windows.whatsapp.status).toBe('experimental');
    expect(() => assertMarksFeature('ccr', windows)).toThrow('unsupported_platform');
    expect(() => assertMarksFeature('whatsapp', windows)).not.toThrow();
    const headless = resolveMarksCompatibility({ os: 'linux', distroId: 'debian', distroVersion: '12', session: null });
    expect(headless['linux-clipboard'].status).toBe('unavailable');
  });

  it('reports X11 physical input and screenshot capture as separate Linux capabilities', () => {
    const linux = (distroId: string, session: 'x11' | 'wayland' | 'other' | null) =>
      resolveMarksCompatibility({ os: 'linux', distroId, distroVersion: '24.04', session });
    const input = linux('ubuntu', 'x11')['linux-screen-input'];
    expect(input.status).toBe('verified');
    expect(input.name).toContain('mouse and keyboard');
    expect(linux('fedora', 'x11')['linux-screen-input'].status).toBe('experimental');
    const capture = linux('ubuntu', 'x11')['linux-screen-capture'];
    expect(capture.status).toBe('verified');
    expect(capture.name).toContain('Linux X11');
    expect(linux('fedora', 'x11')['linux-screen-capture'].status).toBe('experimental');
    const wayland = linux('ubuntu', 'wayland')['linux-screen-capture'];
    expect(wayland.status).toBe('unavailable');
    expect(wayland.reason).toMatch(/composer screenshot.*X11.*Wayland/i);
    expect(linux('ubuntu', null)['linux-screen-input'].status).toBe('unavailable');
    expect(linux('ubuntu', null)['linux-screen-capture'].status).toBe('unavailable');
    expect(resolveMarksCompatibility({ os: 'win32', distroId: null, distroVersion: null, session: null })['linux-screen-input'].status).toBe('unavailable');
    expect(linux('ubuntu', 'wayland')['linux-clipboard'].status).toBe('verified');
  });

  it('uses POSIX modes on Linux but type checks for Windows DOS mode metadata', () => {
    const realFile = statSync(import.meta.filename);
    expectPrivateMode({ ...realFile, mode: 0o600, isFile: () => true } as typeof realFile, 0o600, 'linux');
    // A Windows file reports 0666 even if it has a private ACL; POSIX 0600
    // is meaningless there. Do not silently remove the Linux guarantee.
    expectPrivateMode({ ...realFile, mode: 0o666, isFile: () => true } as typeof realFile, 0o600, 'win32');
    expect(() => expectPrivateMode({ ...realFile, mode: 0o666, isFile: () => true } as typeof realFile, 0o600, 'linux')).toThrow();
    expect(() => expectPrivateMode({ ...realFile, mode: 0o666, isFile: () => false } as typeof realFile, 0o600, 'win32')).toThrow();
  });
});
