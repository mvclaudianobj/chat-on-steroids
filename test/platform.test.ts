import { describe, expect, it, vi } from 'vitest';
const availability = vi.hoisted(() => ({ available: false, input: false }));
vi.mock('../src/main/computer/linux-availability.js', () => ({
  linuxScreenCaptureAvailable: () => availability.available,
  linuxPhysicalInputAvailable: () => availability.input
}));
vi.mock('../src/main/linux-secret-service.js', () => ({ readUnlockedSafeStorageItems: vi.fn(async () => []) }));
vi.mock('../src/main/notification-whatsapp-web.js', () => ({
  sendWhatsAppWeb: vi.fn(async () => ({ ok: false })),
  getWhatsAppWebDeliveryStatus: vi.fn(() => null)
}));
import { defaultConfig, effectiveCapabilities, getConfig } from '../src/main/config.js';
import {
  capabilitiesForPlatform,
  desktopAutomationSupported,
  hostPlatformInfo,
  hostMarksCompatibility,
  macOSDesktopAutomationSupported
} from '../src/main/platform.js';
import { surfaceIsUseful, SURFACES } from '../src/main/mcp/surfaces.js';
import { desktopToolNames } from '../src/main/mcp/surfaces.js';
import { serverInstructions } from '../src/main/mcp/instructions.js';
import { unifiedExecEnvForPlatform } from '../src/main/codex/unified-exec-constants.js';
import { CAPABILITIES, DESKTOP_CAPABILITIES, capabilityTools, type Capabilities } from '../src/shared/types.js';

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
  it.each([
    { platform: 'win32', release: '10.0.19045', linuxDesktopEnabled: false, available: true },
    { platform: 'darwin', release: '21.4.0', linuxDesktopEnabled: false, available: true },
    { platform: 'linux', release: undefined, linuxDesktopEnabled: false, available: false },
    { platform: 'linux', release: undefined, linuxDesktopEnabled: true, available: true }
  ] as const)('advertises Screen-only Desktop without browser MCP on $platform (Linux opt-in: $linuxDesktopEnabled)', ({ platform, release, linuxDesktopEnabled, available }) => {
    const config = getConfig();
    const previousMcp = config.mcp;
    const previousLinuxDesktop = config.ui.linuxDesktopEnabled;
    try {
      config.mcp = { ...previousMcp, browserToolsEnabled: false };
      config.ui.linuxDesktopEnabled = linuxDesktopEnabled;
      const caps = { ...allCapabilities(), screen: true, control: false, clipboardRead: false, clipboardWrite: false };
      expect(surfaceIsUseful('desktop', caps, platform, release)).toBe(available);
    } finally {
      config.mcp = previousMcp;
      config.ui.linuxDesktopEnabled = previousLinuxDesktop;
    }
  });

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

  it('keeps Core and extension browser control usable while physical Linux input is disabled', () => {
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

  it('offers clipboard-only Linux Desktop with native opt-in off while keeping browser and physical tools gated', () => {
    const config = getConfig();
    const previousMcp = config.mcp;
    const previousLinuxDesktop = config.ui.linuxDesktopEnabled;
    try {
      config.mcp = { ...previousMcp, browserToolsEnabled: false };
      config.ui.linuxDesktopEnabled = false;
      const clipboardOnly = {
        ...allCapabilities(),
        screen: false,
        control: false,
        clipboardRead: true,
        clipboardWrite: false
      };
      const clipboardTools = desktopToolNames(clipboardOnly, 'linux');
      expect(clipboardTools).toContain('read_clipboard');
      expect(clipboardTools).not.toContain('browser_tabs');
      expect(clipboardTools).not.toContain('linux_observe');
      expect(clipboardTools).not.toContain('linux_act');
      expect(surfaceIsUseful('desktop', clipboardOnly, 'linux')).toBe(true);

      config.mcp = { ...previousMcp, browserToolsEnabled: true };
      const screenTools = desktopToolNames({ ...clipboardOnly, screen: true }, 'linux');
      expect(screenTools).toContain('browser_tabs');
      expect(screenTools).not.toContain('linux_observe');

      config.mcp = { ...previousMcp, browserToolsEnabled: false };
      config.ui.linuxDesktopEnabled = true;
      const nativeTools = desktopToolNames({ ...clipboardOnly, screen: true, control: true }, 'linux');
      expect(nativeTools).toContain('linux_observe');
      expect(nativeTools).toContain('linux_act');
      expect(nativeTools).not.toContain('browser_tabs');
    } finally {
      config.mcp = previousMcp;
      config.ui.linuxDesktopEnabled = previousLinuxDesktop;
    }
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

  it('keeps Linux AT-SPI tools and clipboard separate from screenshot and XTest availability', () => {
    const ui = getConfig().ui, prior = ui.linuxDesktopEnabled;
    const caps = allCapabilities();
    try {
      ui.linuxDesktopEnabled = true;
      availability.available = false;
      availability.input = false;
      expect(desktopAutomationSupported('linux')).toBe(false);
      expect(desktopToolNames(caps, 'linux')).toContain('linux_observe');
      expect(desktopToolNames(caps, 'linux')).toContain('linux_act');
      expect(desktopToolNames(caps, 'linux')).toContain('browser_tabs');
      expect(desktopToolNames(caps, 'linux')).toContain('read_clipboard');
      availability.available = true;
      availability.input = true;
      expect(hostPlatformInfo('linux').desktopAutomation).toBe(false);
      expect(desktopToolNames(caps, 'linux')).toContain('linux_observe');
      expect(desktopToolNames(caps, 'linux')).toContain('linux_act');
    } finally { availability.available = false; availability.input = false; ui.linuxDesktopEnabled = prior; }
  });

  it('publishes Linux physical control only when both Screen and Control are enabled', () => {
    const ui = getConfig().ui, prior = ui.linuxDesktopEnabled;
    try {
      ui.linuxDesktopEnabled = true;
      const caps = allCapabilities();
      expect(desktopToolNames({ ...caps, screen: false, control: true }, 'linux')).not.toContain('linux_act');
      expect(desktopToolNames({ ...caps, screen: false, control: true }, 'linux')).not.toContain('linux_open');
      expect(desktopToolNames({ ...caps, screen: true, control: false }, 'linux')).toContain('linux_observe');
      expect(desktopToolNames({ ...caps, screen: true, control: false }, 'linux')).not.toContain('linux_act');
      expect(desktopToolNames({ ...caps, screen: true, control: true }, 'linux')).toContain('linux_act');
    } finally { ui.linuxDesktopEnabled = prior; }
  });

  it('declares Linux Desktop tools in the static surface contract so registration emits no mismatch warning', () => {
    expect(SURFACES.desktop.tools).toContain('linux_observe');
    expect(SURFACES.desktop.tools).toContain('linux_act');
    expect(SURFACES.desktop.tools).toContain('linux_open');
    expect(SURFACES.desktop.description).toContain('Linux physical tools are conditionally exposed');
  });

  it('states conditional Linux desktop availability and documents platform support', () => {
    const instructions = serverInstructions(
      { roots: [], caps: allCapabilities(), readOnly: false, sessionTools: false, agentTools: false },
      'desktop',
      'linux'
    );
    expect(instructions).toContain('Linux desktop tools are conditionally exposed according to Linux Desktop opt-in and live Screen/Control permissions.');
    expect(instructions).toContain('Native Linux tools linux_observe and linux_act are available with the opt-in and permissions.');
    expect(instructions).toContain('The configured Linux X11 path can provide physical XTest mouse and keyboard input');
    expect(instructions).toContain('Read-only mode disables native actions.');
  });

  it('lists opted-in Linux observation, action and open tools by capability', () => {
    const ui = getConfig().ui, prior = ui.linuxDesktopEnabled;
    try {
      ui.linuxDesktopEnabled = true;
      expect(capabilityTools('screen', 'linux', false)).not.toContain('linux_observe');
      expect(capabilityTools('control', 'linux', false)).not.toContain('linux_act');
      expect(capabilityTools('screen', 'linux', true)).toContain('linux_observe');
      expect(capabilityTools('control', 'linux', true)).toContain('linux_act');
      expect(capabilityTools('control', 'linux', true)).toContain('linux_open');
      expect(desktopToolNames(allCapabilities(), 'linux')).toContain('linux_open');
      expect(capabilityTools('screen', 'linux', true)).not.toContain('observe');
      expect(capabilityTools('control', 'linux', true)).not.toContain('computer');
    } finally { ui.linuxDesktopEnabled = prior; }
  });

  it('reports Linux X11 capture availability separately from the general desktop product flag', () => {
    if (process.platform !== 'linux') return;
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('DISPLAY', ':77');
    availability.available = false;
    availability.input = false;
    try {
      const compatibility = hostMarksCompatibility();
      expect(compatibility['linux-screen-capture'].status).toBe('unavailable');
      expect(compatibility['linux-screen-input'].status).toBe('unavailable');
      availability.available = true;
      availability.input = true;
      expect(hostMarksCompatibility()['linux-screen-capture'].status).not.toBe('unavailable');
      expect(hostMarksCompatibility()['linux-screen-input'].status).not.toBe('unavailable');
      vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
      availability.available = false;
      availability.input = false;
      expect(hostMarksCompatibility()['linux-screen-capture'].reason).toMatch(/Wayland.*portal/i);
    } finally {
      availability.available = false;
      availability.input = false;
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
    expect(instructions).toContain('host’s normal POSIX shell');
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
    expect(instructions).toContain('PowerShell does not expand * or ? for native programs.');
    expect(instructions).toContain('Chat Marks Desktop');
  });

  it('uses a UTF-8 locale name native to each POSIX host', () => {
    const environment = (platform: NodeJS.Platform) => new Map(unifiedExecEnvForPlatform(platform));
    expect(environment('linux').get('LC_ALL')).toBe('C.UTF-8');
    expect(environment('darwin').get('LC_ALL')).toBe('en_US.UTF-8');
  });
});
