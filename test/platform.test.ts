import { describe, expect, it, vi } from 'vitest';
const availability = vi.hoisted(() => ({ available: false }));
vi.mock('../src/main/computer/linux-availability.js', () => ({ linuxNativeAvailable: () => availability.available }));
import { defaultConfig, effectiveCapabilities, getConfig } from '../src/main/config.js';
import {
  capabilitiesForPlatform,
  desktopAutomationSupported,
  hostPlatformInfo,
  hostMarksCompatibility,
  macOSDesktopAutomationSupported
} from '../src/main/platform.js';
import { surfaceIsUseful } from '../src/main/mcp/surfaces.js';
import { desktopToolNames } from '../src/main/mcp/surfaces.js';
import { serverInstructions } from '../src/main/mcp/instructions.js';
import { unifiedExecEnvForPlatform } from '../src/main/codex/unified-exec-constants.js';
import { CAPABILITIES, DESKTOP_CAPABILITIES, type Capabilities } from '../src/shared/types.js';

const allCapabilities = (): Capabilities => ({
  browse: true,
  search: true,
  read: true,
  metadata: true,
  create: true,
  edit: true,
  move: true,
  deleteFile: true,
  command: true,
  screen: true,
  control: true,
  clipboardRead: true,
  clipboardWrite: true
});

describe('cross-platform product surface', () => {
  it('starts macOS with Core on and Desktop off, and keeps a Desktop the user switched on', () => {
    const config = defaultConfig('darwin', '21.4.0');
    for (const capability of DESKTOP_CAPABILITIES) expect(config.capabilities[capability], capability).toBe(false);
    for (const capability of CAPABILITIES) {
      if (!DESKTOP_CAPABILITIES.includes(capability)) expect(config.capabilities[capability], capability).toBe(true);
    }
    expect(surfaceIsUseful('core', config.capabilities, 'darwin')).toBe(true);
    expect(surfaceIsUseful('desktop', config.capabilities, 'darwin', '21.4.0')).toBe(false);
    // The off default is a stored choice, not a platform mask: switching the group on works.
    const switchedOn = { ...config, capabilities: allCapabilities() };
    expect(effectiveCapabilities(switchedOn, 'darwin', '21.4.0')).toEqual(allCapabilities());
    expect(surfaceIsUseful('desktop', switchedOn.capabilities, 'darwin', '21.4.0')).toBe(true);
  });

  it('keeps Core and extension browser control usable alongside native Linux desktop input', () => {
    const config = defaultConfig('linux');
    expect(config.capabilities).toMatchObject({
      browse: true,
      search: true,
      read: true,
      metadata: true,
      create: true,
      edit: true,
      move: true,
      deleteFile: true,
      command: true,
      screen: true,
      control: true,
      clipboardRead: true,
      clipboardWrite: true
    });
    expect(surfaceIsUseful('core', config.capabilities, 'linux')).toBe(true);
    expect(surfaceIsUseful('desktop', allCapabilities(), 'linux')).toBe(true);
  });

  it('keeps Linux clipboard grants and browser capabilities alongside native desktop tools', () => {
    const stored = allCapabilities();
    const config = { ...defaultConfig('linux'), capabilities: stored };
    const live = effectiveCapabilities(config, 'linux');

    expect(live.screen).toBe(true);
    expect(live.control).toBe(true);
    expect(live.clipboardRead).toBe(true);
    expect(live.clipboardWrite).toBe(true);
    expect(live.command).toBe(true);
    expect(config.capabilities).toBe(stored);
    expect(config.capabilities.screen).toBe(true);
    expect(desktopToolNames(live, 'linux')).toContain('read_clipboard');
    expect(desktopToolNames(live, 'linux')).toContain('write_clipboard');
    expect(desktopToolNames(live, 'linux')).not.toContain('computer');
    expect(desktopToolNames(live, 'linux')).not.toContain('observe');
    expect(surfaceIsUseful('desktop', { ...live, screen: false, control: false }, 'linux')).toBe(true);
  });

  it('reports the host family and Desktop support explicitly', () => {
    expect(hostPlatformInfo('win32')).toEqual({ family: 'windows', name: 'Windows', desktopAutomation: true });
    expect(hostPlatformInfo('darwin', '21.4.0')).toEqual({
      family: 'macos',
      name: 'macOS',
      desktopAutomation: true
    });
    expect(hostPlatformInfo('linux')).toEqual({ family: 'linux', name: 'Linux', desktopAutomation: false });
    expect(desktopAutomationSupported('freebsd')).toBe(false);
    expect(capabilitiesForPlatform(allCapabilities(), 'win32')).toEqual(allCapabilities());
  });

  it('projects native Linux tools only when X11 backend is reachable, preserving browser and clipboard', () => {
    const ui = getConfig().ui, prior = ui.linuxDesktopEnabled;
    const caps = allCapabilities();
    try {
      ui.linuxDesktopEnabled = false;
      availability.available = false;
      expect(desktopAutomationSupported('linux')).toBe(false);
      expect(desktopToolNames(caps, 'linux')).not.toContain('linux_observe');
      expect(desktopToolNames(caps, 'linux')).not.toContain('linux_act');
      expect(desktopToolNames(caps, 'linux')).toContain('browser_tabs');
      expect(desktopToolNames(caps, 'linux')).toContain('read_clipboard');
      availability.available = true;
      expect(hostPlatformInfo('linux').desktopAutomation).toBe(true);
      expect(desktopToolNames(caps, 'linux')).not.toContain('linux_observe');
      ui.linuxDesktopEnabled = true;
      expect(desktopToolNames(caps, 'linux')).toContain('linux_observe');
      expect(desktopToolNames(caps, 'linux')).toContain('linux_act');
    } finally { availability.available = false; ui.linuxDesktopEnabled = prior; }
  });

  it('reports X11 unavailable in Settings when the actual XTest backend is absent', () => {
    if (process.platform !== 'linux') return;
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('DISPLAY', ':77');
    availability.available = false;
    try {
      const missing = hostMarksCompatibility()['linux-screen-input'];
      expect(missing.status).toBe('unavailable');
      expect(missing.reason).toMatch(/XTest.*python3.*xwd.*ffmpeg/);
      availability.available = true;
      expect(hostMarksCompatibility()['linux-screen-input'].status).not.toBe('unavailable');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      availability.available = false;
      expect(hostMarksCompatibility()['linux-screen-input'].reason).toMatch(/Wayland.*portal/);
    } finally {
      availability.available = false;
      vi.unstubAllEnvs();
    }
  });

  it('keeps the macOS 12.3 native-helper floor separate from the Core app floor', () => {
    expect(macOSDesktopAutomationSupported('21.3.0')).toBe(false);
    expect(macOSDesktopAutomationSupported('21.4.0')).toBe(true);
    expect(macOSDesktopAutomationSupported('22.0.0')).toBe(true);
    expect(desktopAutomationSupported('darwin', '21.3.0')).toBe(false);
    expect(hostPlatformInfo('darwin', '21.3.0').desktopAutomation).toBe(false);
    expect(defaultConfig('darwin', '21.3.0').capabilities.screen).toBe(false);
  });

  it.each(['darwin', 'linux'] as const)('teaches POSIX shell semantics instead of Windows guidance on %s', (platform) => {
    const instructions = serverInstructions(
      {
        roots: [],
        caps: allCapabilities(),
        readOnly: false,
        sessionTools: false,
        agentTools: false
      },
      'core',
      platform
    );

    expect(instructions).toContain(platform === 'darwin' ? 'Host: macOS.' : 'Host: Linux.');
    expect(instructions).toContain('normal POSIX shell');
    expect(instructions).not.toMatch(/PowerShell|Get-ChildItem|Windows desktop|Native Windows paths/);
    expect(instructions).toContain('Chat Marks Desktop');
  });

  it('retains the Windows-specific shell guidance on Windows', () => {
    const instructions = serverInstructions(
      { roots: [], caps: allCapabilities(), readOnly: false, sessionTools: false, agentTools: false },
      'core',
      'win32'
    );
    expect(instructions).toContain('Host: Windows.');
    expect(instructions).toContain('PowerShell does not expand');
    expect(instructions).toContain('Chat Marks Desktop');
  });

  it('uses a UTF-8 locale name native to each POSIX host', () => {
    const environment = (platform: NodeJS.Platform) => new Map(unifiedExecEnvForPlatform(platform));
    expect(environment('linux').get('LC_ALL')).toBe('C.UTF-8');
    expect(environment('darwin').get('LC_ALL')).toBe('en_US.UTF-8');
  });
});
