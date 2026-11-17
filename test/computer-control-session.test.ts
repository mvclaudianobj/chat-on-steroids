import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({
  config: { readOnly: false, capabilities: { screen: true, control: true }, ui: { linuxDesktopEnabled: true } },
  sessions: new Map<string, { endedAt: number | null; conversationId: string | null }>(),
  events: [] as Array<{ kind: string; call: { tool: string; attributionMethod: string; conversationId: string | null } }>,
  escapeStop: null as (() => void) | null,
  stopListener: vi.fn(),
  startListener: async (_callback: () => void) => true as boolean | Promise<boolean>
}));
vi.mock('../src/main/config.js', () => ({
  getConfig: () => fixtures.config,
  effectiveCapabilities: (config: typeof fixtures.config) => config.capabilities
}));
vi.mock('../src/main/session/store.js', () => ({
  getSession: async (id: string) => fixtures.sessions.get(id) ?? null,
  readRecentEvents: async () => fixtures.events
}));
vi.mock('../src/main/computer/linux-native.js', () => ({
  resumeLinuxInput: vi.fn(), stopLinuxInput: vi.fn(), stopLinuxEscapeListener: fixtures.stopListener,
  startLinuxEscapeListener: async (callback: () => void) => { fixtures.escapeStop = callback; return fixtures.startListener(callback); }
}));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn() }));

import { logInfo } from '../src/main/logger.js';
import { enableComputerControl, computerControlState, computerWindowAllowed,
  currentComputerControl, recordComputerWindowOpened, stopComputerControl, emergencyStopComputerControl,
  resetComputerControlForTests, beginComputerAction } from '../src/main/computer/control-session.js';
import { desktopConnectorUsedInChat } from '../src/main/computer/control-session.js';

describe('per-chat computer control session', () => {
  beforeEach(() => {
    fixtures.config = { readOnly: false, capabilities: { screen: true, control: true }, ui: { linuxDesktopEnabled: true } };
    fixtures.sessions.clear();
    fixtures.events = [];
    fixtures.sessions.set('session-a', { endedAt: null, conversationId: 'conversation-a' });
    fixtures.sessions.set('session-b', { endedAt: null, conversationId: 'conversation-b' });
    fixtures.escapeStop = null;
    fixtures.stopListener.mockClear();
    fixtures.startListener = async () => true;
    resetComputerControlForTests();
  });
  afterEach(() => resetComputerControlForTests());

  it('scopes control to the exact chat and requires the Linux Desktop and live screen/control permissions', async () => {
    const state = await enableComputerControl('session-a', 'conversation-a', 'safe');
    expect(computerControlState('session-a', 'conversation-a')).toMatchObject({ mode: 'safe', generation: state.generation });
    expect(computerControlState('session-b', 'conversation-b')).toBeNull();
    expect(computerControlState('session-a', 'different-conversation')).toBeNull();
    fixtures.config.capabilities.control = false;
    expect(computerControlState('session-a', 'conversation-a')).toBeNull();
  });

  it('detects Desktop connector use only from a recorded, exactly attributed call in the same chat', async () => {
    expect(await desktopConnectorUsedInChat('session-a', 'conversation-a')).toBe(false);
    fixtures.events = [
      { kind: 'tool_call', call: { tool: 'linux_act', attributionMethod: 'unattributed', conversationId: 'conversation-a' } },
      { kind: 'tool_call', call: { tool: 'linux_observe', attributionMethod: 'request_id', conversationId: 'conversation-b' } },
      { kind: 'tool_call', call: { tool: 'linux_observe', attributionMethod: 'request_id', conversationId: 'conversation-a' } }
    ];
    expect(await desktopConnectorUsedInChat('session-a', 'conversation-a')).toBe(true);
    expect(await desktopConnectorUsedInChat('session-b', 'conversation-b')).toBe(true);
    expect(await desktopConnectorUsedInChat('session-a', 'rebound-conversation')).toBe(false);
  });

  it('audits successful activation and chat-scoped deactivation without identifiers', async () => {
    await enableComputerControl('session-a', 'conversation-a', 'safe');
    expect(logInfo).toHaveBeenCalledWith('computer control activated: mode=safe');
    stopComputerControl('session-a');
    expect(logInfo).toHaveBeenCalledWith('computer control deactivated: reason=chat_stop');
    expect(vi.mocked(logInfo).mock.calls.flat().join(' ')).not.toContain('conversation-a');
  });

  it('Safe mode admits only a window registered as opened by the same chat; Complete mode admits other windows', async () => {
    await enableComputerControl('session-a', 'conversation-a', 'safe');
    expect(computerWindowAllowed('session-a', 'conversation-a', 'gimp\0pid-1\0instance-1')).toBe(false);
    expect(recordComputerWindowOpened('session-a', 'conversation-a', 'gimp\0pid-1\0instance-1')).toBe(true);
    expect(computerWindowAllowed('session-a', 'conversation-a', 'gimp\0pid-1\0instance-1')).toBe(true);
    expect(computerWindowAllowed('session-b', 'conversation-b', 'gimp\0pid-1\0instance-1')).toBe(false);
    await enableComputerControl('session-a', 'conversation-a', 'complete');
    expect(computerWindowAllowed('session-a', 'conversation-a', 'terminal\0pid-2\0instance-2')).toBe(true);
  });

  it('refuses a stale or ended chat and stop revokes its window ownership', async () => {
    await enableComputerControl('session-a', 'conversation-a', 'safe');
    recordComputerWindowOpened('session-a', 'conversation-a', 'gimp\0pid-1\0instance-1');
    fixtures.sessions.set('session-a', { endedAt: 123, conversationId: 'conversation-a' });
    await expect(enableComputerControl('session-a', 'conversation-a', 'safe')).rejects.toThrow('no longer active');
    expect(stopComputerControl('session-a')).toBe(true);
    expect(computerControlState('session-a', 'conversation-a')).toBeNull();
  });

  it('keeps the emergency stop latched until a fresh explicit enable command', async () => {
    await enableComputerControl('session-a', 'conversation-a', 'complete');
    emergencyStopComputerControl();
    expect(computerControlState('session-a', 'conversation-a')).toBeNull();
    await enableComputerControl('session-a', 'conversation-a', 'safe');
    expect(computerControlState('session-a', 'conversation-a')?.mode).toBe('safe');
  });

  it('invalidates control when the owning conversation ends or is rebound', async () => {
    await enableComputerControl('session-a', 'conversation-a', 'complete');
    fixtures.sessions.set('session-a', { endedAt: 123, conversationId: 'conversation-a' });
    expect(await currentComputerControl('session-a', 'conversation-a')).toBeNull();
    fixtures.sessions.set('session-a', { endedAt: null, conversationId: 'conversation-b' });
    expect(await currentComputerControl('session-a', 'conversation-a')).toBeNull();
  });

  it('aborts an in-flight action on Stop, mode-generation change and permission revocation', async () => {
    await enableComputerControl('session-a', 'conversation-a', 'safe');
    const first = beginComputerAction('session-a', 'conversation-a')!;
    await enableComputerControl('session-a', 'conversation-a', 'complete');
    expect(first.signal.aborted).toBe(true);
    const second = beginComputerAction('session-a', 'conversation-a')!;
    fixtures.config.capabilities.control = false;
    expect(computerControlState('session-a', 'conversation-a')).toBeNull();
    expect(second.signal.aborted).toBe(true);
  });

  it('binds the physical Escape triplet callback to the global emergency stop', async () => {
    await enableComputerControl('session-a', 'conversation-a', 'complete');
    const action = beginComputerAction('session-a', 'conversation-a')!;
    expect(fixtures.escapeStop).toBeTypeOf('function');
    fixtures.escapeStop!();
    expect(action.signal.aborted).toBe(true);
    expect(computerControlState('session-a', 'conversation-a')).toBeNull();
    expect(logInfo).toHaveBeenCalledWith('computer control deactivated: reason=emergency_escape');
  });

  it('Stop invalidates an activation while the physical emergency listener is still starting', async () => {
    let release!: (value: boolean) => void;
    fixtures.startListener = () => new Promise<boolean>(resolve => { release = resolve; });
    const enabling = enableComputerControl('session-a', 'conversation-a', 'safe');
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(stopComputerControl('session-a')).toBe(false);
    release(true);
    await expect(enabling).rejects.toThrow(/changed before control could start/i);
    expect(computerControlState('session-a', 'conversation-a')).toBeNull();
    expect(fixtures.stopListener).toHaveBeenCalled();
  });

  it('permission revocation during listener startup prevents activation', async () => {
    let release!: (value: boolean) => void;
    fixtures.startListener = () => new Promise<boolean>(resolve => { release = resolve; });
    const enabling = enableComputerControl('session-a', 'conversation-a', 'safe');
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    fixtures.config.capabilities.control = false;
    release(true);
    await expect(enabling).rejects.toThrow(/changed before control could start/i);
    expect(computerControlState('session-a', 'conversation-a')).toBeNull();
    expect(fixtures.stopListener).toHaveBeenCalled();
  });

  it('revokes an existing same-chat lease if re-arming cannot start the emergency listener', async () => {
    await enableComputerControl('session-a', 'conversation-a', 'safe');
    fixtures.startListener = async () => false;
    await expect(enableComputerControl('session-a', 'conversation-a', 'complete'))
      .rejects.toThrow(/emergency stop is unavailable/i);
    expect(computerControlState('session-a', 'conversation-a')).toBeNull();
    expect(fixtures.stopListener).toHaveBeenCalled();
  });
});
