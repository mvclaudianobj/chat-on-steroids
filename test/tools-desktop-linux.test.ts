import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomFillSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import sharp from 'sharp';
import { MAX_VIEW_IMAGE_BYTES } from '../src/main/codex/view-image.js';
import { MAX_LINUX_DESKTOP_REF_LENGTH } from '../src/main/computer/linux-desktop-ref.js';
import { logInfo } from '../src/main/logger.js';

const testState = vi.hoisted(() => ({
  enabled: true, screen: true, control: true, clipboardWrite: true, readOnly: false, allowedUnknown: false,
  caller: { sessionId: 'session-a' as string | null, conversationId: 'chat-a' as string | null,
    requestId: null as string | null, setupProfileId: null as string | null },
  correlation: null as { requestId: string; sessionId: string; conversationId: string } | null,
  backend: vi.fn(), version: vi.fn(), ask: vi.fn(), ended: vi.fn()
  ,controlMode: 'safe' as 'safe' | 'complete' | null, spawn: vi.fn(),
  capture: null as { width: number; height: number; nativeWidth: number; nativeHeight: number; data: string } | null,
  physicalAct: vi.fn(), actionController: null as AbortController | null, session: 'wayland' as 'x11' | 'wayland', generation: 5,
monitors: [
    { id: 'DP-1', name: 'DP-1', width: 200, height: 100, x: 0, y: 0, primary: true },
    { id: 'HDMI-1', name: 'HDMI-1', width: 200, height: 100, x: 200, y: 0, primary: false }
  ], monitorCaptureIds: [] as string[], topologyFingerprint: '[ ["DP-1",0,0,200,100,true],["HDMI-1",200,0,200,100,false] ]'.replaceAll(' ', ''),
  chatMonitorIds: ['DP-1'] as string[], globalMonitorIds: undefined as string[] | undefined,
  opened: vi.fn(), captureCallback: vi.fn(), placement: vi.fn()
}));
vi.mock('../src/main/config.js', () => ({
  getConfig: () => ({ ui: { linuxDesktopEnabled: testState.enabled, desktopUnattributed: testState.allowedUnknown, linuxAllowedMonitors: testState.globalMonitorIds },
    readOnly: testState.readOnly, capabilities: { screen: testState.screen, control: testState.control, clipboardWrite: testState.clipboardWrite } }),
  effectiveCapabilities: () => ({ screen: testState.screen, control: testState.control && !testState.readOnly, clipboardWrite: testState.clipboardWrite })
}));
vi.mock('../src/main/mcp/call-context.js', () => ({ currentCaller: () => testState.caller }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn() }));
vi.mock('../src/main/session/correlation.js', () => ({
  requestCorrelation: (requestId: string) => testState.correlation?.requestId === requestId ? testState.correlation : null
}));
vi.mock('../src/main/desktop-ask-window.js', () => ({ askBeforeDesktopStep: (...args: unknown[]) => testState.ask(...args), desktopStepEnded: () => testState.ended() }));
vi.mock('../src/main/computer/linux-agent-desktop.js', () => ({
  runLinuxDesktop: (...args: unknown[]) => testState.backend(...args),
  checkLinuxDesktopVersion: (...args: unknown[]) => testState.version(...args)
}));
vi.mock('../src/main/computer/control-session.js', () => ({
  currentComputerControl: async () => testState.controlMode ? { mode: testState.controlMode, generation: testState.generation, monitorIds: testState.chatMonitorIds } : null,
  computerWindowAllowed: () => true,
  recordComputerWindowOpened: (...args: unknown[]) => { testState.opened(...args); return true; },
  beginComputerAction: () => { const controller = new AbortController(); testState.actionController = controller;
    return { state: { mode: testState.controlMode ?? 'safe', generation: testState.generation }, signal: controller.signal, finish: vi.fn() }; },
  isComputerActionCurrent: () => true
}));
vi.mock('../src/main/computer/linux-native.js', () => ({
  linuxAct: (...args: unknown[]) => testState.physicalAct(...args),
  linuxCapture: async () => { testState.captureCallback(); return testState.capture; },
  linuxDimensions: async () => ({ width: 400, height: 100 }),
  linuxPlaceAndMaximizeWindow: (...args: unknown[]) => testState.placement(...args),
  linuxMonitors: async () => testState.monitors,
  linuxCaptureMonitor: async (id: string) => {
    testState.captureCallback();
    testState.monitorCaptureIds.push(id);
    const monitor = testState.monitors.find(item => item.id === id)!;
    return { monitor, topologyFingerprint: testState.topologyFingerprint, data: testState.capture?.data ?? '' };
  },
  linuxSession: () => testState.session
}));
vi.mock('../src/main/computer/linux-availability.js', () => ({ linuxSession: () => testState.session }));
vi.mock('node:child_process', () => ({ spawn: (...args: unknown[]) => testState.spawn(...args) }));
vi.mock('../src/main/mcp/kernel.js', () => ({
  fail: (text: string) => ({ isError: true, content: [{ type: 'text', text }] })
}));
import { registerLinuxDesktopTools } from '../src/main/mcp/tools-desktop-linux-readonly.js';

const window = { id: 'w-1.42-org-a11y-atspi-accessible-1', app_name: 'test-gtk', pid: 304, process_instance: 'boot:4', title: 'Test', x: 10, y: 20, width: 50, height: 40 };
const browser = { ...window, id: 'w-browser', app_name: 'chrome' };
function handlers() {
  const entries = new Map<string, (args: any) => Promise<any>>();
  const declarations = new Map<string, any>();
  registerLinuxDesktopTools({
    ctx: { exposedLinuxDesktop: true }, exposedCaps: { screen: true, control: true },
    register: (name: string, config: unknown, handler: (args: any) => Promise<any>) => {
      entries.set(name, handler);
      declarations.set(name, config);
    },
    guarded: async (_cap: string, _name: string, fn: () => Promise<any>) => fn()
  } as never);
  return { observe: entries.get('linux_observe')!, act: entries.get('linux_act')!, open: entries.get('linux_open')!, declarations };
}
const good = (command: string, data: unknown) => ({ ok: true, command, data });
function mockSnapshot() {
  testState.backend.mockImplementation(async ({kind}: {kind:string}) => kind === 'windows'
    ? good('list-windows', [window]) : kind === 'snapshot'
      ? good('snapshot', { snapshot_id: 's123', complete: true, window: { id: window.id }, tree: {children: [{ref_id:'@s123:e1'}]} })
      : good(kind, { disposition: { delivery: 'delivered_unverified', retry: 'unsafe' } }));
}
beforeEach(() => {
  testState.enabled = true; testState.screen = true; testState.control = true; testState.clipboardWrite = true; testState.readOnly = false;
  testState.controlMode = 'safe';
  testState.allowedUnknown = false;
  testState.caller = {sessionId: 'session-a', conversationId: 'chat-a', requestId: null, setupProfileId: null};
  testState.correlation = null;
  testState.backend.mockReset(); testState.version.mockReset(); testState.ask.mockReset(); testState.ended.mockReset();
  testState.spawn.mockReset();
  testState.ask.mockResolvedValue(null); testState.version.mockResolvedValue(undefined);
  testState.capture = null; testState.physicalAct.mockReset(); testState.actionController = null;
  testState.captureCallback.mockReset();
  testState.session = 'wayland';
  testState.monitors = [
    { id: 'DP-1', name: 'DP-1', width: 200, height: 100, x: 0, y: 0, primary: true },
    { id: 'HDMI-1', name: 'HDMI-1', width: 200, height: 100, x: 200, y: 0, primary: false }
  ];
  testState.topologyFingerprint = '[["DP-1",0,0,200,100,true],["HDMI-1",200,0,200,100,false]]';
  testState.chatMonitorIds = ['DP-1']; testState.monitorCaptureIds = [];
  testState.globalMonitorIds = undefined;
  testState.generation = 5; testState.opened.mockReset();
  testState.placement.mockReset(); testState.placement.mockResolvedValue({ ok: true, reason: 'PLACED_AND_MAXIMIZED',
    bounds: { pid: window.pid, x: 0, y: 0, width: 200, height: 100 }, outerBounds: { x: 0, y: 0, width: 200, height: 100 } });
  testState.physicalAct.mockResolvedValue({ receipts: [{ index: 0, type: 'click', outcome: 'delivered' }] });
});

it('audits refused Linux input with bounded metadata and no user payload', async () => {
  const { act } = handlers();
  const result = await act({ action: 'click', ref: '@stale:private-ref' });
  expect(result.structuredContent?.value).toMatchObject({ outcome: 'refused', reason: 'STALE_OR_FOREIGN_REF' });
  expect(logInfo).toHaveBeenCalledWith(expect.stringContaining('linux desktop action: tool=linux_act type=click window=unknown result=refused reason=STALE_OR_FOREIGN_REF'));
  expect(vi.mocked(logInfo).mock.calls.flat().join(' ')).not.toContain('private-ref');
});

// The production registrar deliberately does not expose Linux tools on
// Windows/macOS. Exercise the Linux authorization logic only where registered.
describe.runIf(process.platform === 'linux')('native Linux connector authorization', () => {
  it('keeps the screenshot schema restricted to display 0 after adding semantic control', () => {
    const { declarations } = handlers();
    const schema = declarations.get('linux_observe').inputSchema;
    expect(schema.safeParse({ what: 'screenshot', display: 0 }).success).toBe(true);
    expect(schema.safeParse({ what: 'screenshot', display: 1 }).success).toBe(false);
    expect(schema.safeParse({ what: 'screenshot', display: 32 }).success).toBe(false);
    expect(schema.safeParse({ what: 'windows' }).success).toBe(true);
  });
  it('captures an owned X11 window as a fresh physical frame and dispatches XTest coordinates in screen space', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const observed = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    expect(observed.isError).not.toBe(true);
    const frame = JSON.parse(observed.content[0].text);
    expect(frame).toMatchObject({ scope: 'window', window_id: window.id, screenOrigin: { x: 10, y: 20 } });
    const result = await act({ action: 'physical', frame_id: frame.frame_id, window_id: window.id,
      input: { type: 'click', x: 2, y: 3 } });
    expect(result.isError).not.toBe(true);
    expect(testState.physicalAct).toHaveBeenCalledTimes(1);
    expect(testState.physicalAct.mock.calls[0]![0]).toEqual([{ type: 'click', x: 12, y: 23 }]);
    expect(testState.physicalAct.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
    expect(testState.physicalAct.mock.calls[0]![1].authorize).toBeTypeOf('function');
    expect(testState.physicalAct.mock.calls[0]![1]).toMatchObject({ allowedMonitorIds: ['DP-1'],
      expectedTopologyFingerprint: testState.topologyFingerprint, expectedWindow: { id: window.id, pid: window.pid,
        x: window.x, y: window.y, width: window.width, height: window.height } });
    expect(testState.monitorCaptureIds).toEqual(['DP-1', 'DP-1']);
  });
  it('binds physical keyboard input to the exact observed X11 window id', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const observed = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    const frame = JSON.parse(observed.content[0].text);
    const result = await act({ action: 'physical', frame_id: frame.frame_id, window_id: window.id,
      input: { type: 'keypress', keys: ['ctrl', 's'] } });
    expect(result.structuredContent?.value).toMatchObject({ receipts: [{ outcome: 'delivered', type: 'keypress' }] });
    expect(testState.physicalAct).toHaveBeenCalledWith([{ type: 'keypress', keys: ['ctrl', 's'] }],
      expect.objectContaining({ expectedWindow: { id: window.id, pid: window.pid, x: window.x, y: window.y,
        width: window.width, height: window.height } }));
  });
  it('executes a bounded physical sequence with a new frame and screenshot after each action', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    const initialFrame = JSON.parse(seen.content[0].text).frame_id;
    const result = await act({ action: 'physical', frame_id: initialFrame, window_id: window.id, input: { type: 'sequence', steps: [
      { action: { type: 'brush_stroke', path: [{ x: 5, y: 5 }, { x: 20, y: 12 }, { x: 35, y: 5 }], duration_ms: 400, sample_interval_ms: 16 } },
      { wait_ms: 10, action: { type: 'click', x: 40, y: 30 } }
    ] } });
    const receipts = result.structuredContent.value.receipts;
    expect(receipts).toHaveLength(2);
    expect(receipts.map((row: any) => row.outcome)).toEqual(['delivered', 'delivered']);
    expect(receipts[0].frame_id).toBeGreaterThan(initialFrame);
    expect(receipts[1].frame_id).toBeGreaterThan(receipts[0].frame_id);
    expect(result.content.filter((part: any) => part.type === 'image')).toHaveLength(2);
    expect(testState.physicalAct).toHaveBeenCalledTimes(2);
    expect(testState.physicalAct.mock.calls[0]![0][0]).toMatchObject({ type: 'brush_stroke', path: [{ x: 15, y: 25 }, { x: 30, y: 32 }, { x: 45, y: 25 }] });
    expect(testState.physicalAct.mock.calls[1]![0][0]).toMatchObject({ type: 'click', x: 50, y: 50 });
    for (const [, options] of testState.physicalAct.mock.calls) {
      expect(options).toMatchObject({ allowedMonitorIds: ['DP-1'], expectedTopologyFingerprint: testState.topologyFingerprint });
    }
    expect(testState.monitorCaptureIds).toEqual(['DP-1', 'DP-1', 'DP-1']);
    const frameMetadata = result.content.filter((part: any) => part.type === 'text').slice(1)
      .map((part: any) => JSON.parse(part.text));
    expect(frameMetadata).toEqual(expect.arrayContaining([
      expect.objectContaining({ monitor_ids: ['DP-1'], topology_fingerprint: testState.topologyFingerprint }),
      expect.objectContaining({ monitor_ids: ['DP-1'], topology_fingerprint: testState.topologyFingerprint })
    ]));
    expect(result.structuredContent.value.instruction).toContain('Compare each image');
  });
  it('refuses XTest dispatch when the observed window moves or resizes before input', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    let activeWindow = { ...window };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [activeWindow]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    const frameId = JSON.parse(seen.content[0].text).frame_id;
    activeWindow = { ...window, x: window.x + 30, width: window.width + 10 };
    const result = await act({ action: 'physical', frame_id: frameId, window_id: window.id,
      input: { type: 'click', x: 12, y: 14 } });
    expect(result.structuredContent.value.receipts).toMatchObject([
      { index: 0, outcome: 'refused', reason: 'COMPUTER_CONTROL_REVOKED' }
    ]);
    expect(testState.physicalAct).not.toHaveBeenCalled();
  });
  it('revalidates window geometry again at the native dispatch authorization boundary', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    let activeWindow = { ...window };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [activeWindow]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    const frameId = JSON.parse(seen.content[0].text).frame_id;
    let nativeDispatchAllowed = false;
    testState.physicalAct.mockImplementationOnce(async (_actions: unknown, options: { authorize: () => Promise<boolean> }) => {
      // Simulate a move after the MCP preflight but before linux-native's final
      // authorization immediately ahead of its XTest subprocess.
      activeWindow = { ...window, x: window.x + 45 };
      nativeDispatchAllowed = await options.authorize();
      return { receipts: [{ index: 0, type: 'click', outcome: nativeDispatchAllowed ? 'delivered' : 'refused',
        reason: nativeDispatchAllowed ? undefined : 'COMPUTER_CONTROL_REVOKED' }] };
    });
    const result = await act({ action: 'physical', frame_id: frameId, window_id: window.id,
      input: { type: 'click', x: 12, y: 14 } });
    expect(nativeDispatchAllowed).toBe(false);
    expect(result.structuredContent.value.receipts).toMatchObject([
      { index: 0, outcome: 'refused', reason: 'COMPUTER_CONTROL_REVOKED' }
    ]);
  });
  it('returns a refused receipt when Stop aborts the pre-dispatch window revalidation', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    let inventoryStarted!: () => void;
    const started = new Promise<void>(resolve => { inventoryStarted = resolve; });
    testState.backend.mockImplementation(async ({ kind }: { kind: string }, _binary?: unknown, signal?: AbortSignal) => {
      if (kind !== 'windows') return good(kind, {});
      inventoryStarted();
      return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
    });
    const pending = act({ action: 'physical', frame_id: JSON.parse(seen.content[0].text).frame_id,
      window_id: window.id, input: { type: 'click', x: 12, y: 14 } });
    await started;
    testState.actionController!.abort();
    const result = await pending;
    expect(result.structuredContent.value.receipts).toMatchObject([
      { index: 0, outcome: 'refused', reason: 'COMPUTER_CONTROL_REVOKED' }
    ]);
    expect(testState.physicalAct).not.toHaveBeenCalled();
  });
  it('does not publish the final frame when window geometry changes during post-action capture', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    let activeWindow = { ...window };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [activeWindow]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    const frameId = JSON.parse(seen.content[0].text).frame_id;
    testState.captureCallback.mockImplementationOnce(() => {
      activeWindow = { ...window, y: window.y + 25, height: window.height + 5 };
    });
    const result = await act({ action: 'physical', frame_id: frameId, window_id: window.id,
      input: { type: 'click', x: 12, y: 14 } });
    expect(result.structuredContent.value.receipts).toMatchObject([
      { index: 0, outcome: 'unknown', reason: 'WINDOW_GEOMETRY_CHANGED_AFTER_CAPTURE' }
    ]);
    expect(result.content.filter((part: any) => part.type === 'image')).toHaveLength(0);
    expect((await act({ action: 'physical', frame_id: frameId, window_id: window.id,
      input: { type: 'click', x: 12, y: 14 } })).content[0].text).toContain('STALE_OR_MISSING_PHYSICAL_FRAME');
    expect(testState.physicalAct).toHaveBeenCalledTimes(1);
  });
  it('rejects a physical sequence longer than the six-action visual verification batch', () => {
    const { declarations } = handlers();
    const schema = declarations.get('linux_act').inputSchema;
    const steps = Array.from({ length: 7 }, () => ({ action: { type: 'click', x: 1, y: 1 } }));
    expect(schema.safeParse({ action: 'physical', frame_id: 1, input: { type: 'sequence', steps } }).success).toBe(false);
  });
  it('requires clipboard permission for physical text input after the sequence refactor', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    testState.clipboardWrite = false;
    const result = await act({ action: 'physical', frame_id: JSON.parse(seen.content[0].text).frame_id,
      window_id: window.id, input: { type: 'type', text: 'not pasted without permission' } });
    expect(result.structuredContent.value).toMatchObject({ outcome: 'refused', reason: 'CLIPBOARD_WRITE_PERMISSION_REQUIRED' });
    expect(testState.physicalAct).not.toHaveBeenCalled();
  });
  it('refuses physical input when Screen permission is revoked after frame observation', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    testState.screen = false;
    const result = await act({ action: 'physical', frame_id: JSON.parse(seen.content[0].text).frame_id,
      window_id: window.id, input: { type: 'click', x: 12, y: 14 } });
    expect(result.structuredContent.value).toMatchObject({ outcome: 'refused', reason: 'DESKTOP_SCREEN_PERMISSION_REQUIRED' });
    expect(testState.physicalAct).not.toHaveBeenCalled();
  });
  it('returns unknown without publishing an image when Screen permission is revoked during capture', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    testState.captureCallback.mockImplementationOnce(() => { testState.screen = false; });
    const result = await act({ action: 'physical', frame_id: JSON.parse(seen.content[0].text).frame_id,
      window_id: window.id, input: { type: 'click', x: 12, y: 14 } });
    expect(result.structuredContent.value.receipts).toMatchObject([
      { index: 0, outcome: 'unknown', reason: 'POST_ACTION_CAPTURE_FAILED' }
    ]);
    expect(result.content.filter((part: any) => part.type === 'image')).toHaveLength(0);
    expect(testState.physicalAct).toHaveBeenCalledTimes(1);
  });
  it('stops before the next sequence action when Screen permission is revoked between steps', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    testState.physicalAct.mockImplementationOnce(async () => {
      setTimeout(() => { testState.screen = false; }, 100);
      return { receipts: [{ index: 0, type: 'click', outcome: 'delivered' }] };
    });
    const result = await act({ action: 'physical', frame_id: JSON.parse(seen.content[0].text).frame_id,
      window_id: window.id, input: { type: 'sequence', steps: [
        { action: { type: 'click', x: 12, y: 14 } },
        { wait_ms: 150, action: { type: 'click', x: 18, y: 20 } }
      ] } });
    expect(result.structuredContent.value.receipts).toMatchObject([
      { index: 0, outcome: 'delivered' },
      { index: 1, outcome: 'refused', reason: 'COMPUTER_CONTROL_REVOKED' }
    ]);
    expect(testState.physicalAct).toHaveBeenCalledTimes(1);
  });
  it('stops a physical sequence after an unknown action and never dispatches later steps', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    testState.physicalAct.mockResolvedValueOnce({ receipts: [{ index: 0, type: 'brush_stroke', outcome: 'unknown', reason: 'TEST_UNKNOWN' }] });
    const result = await act({ action: 'physical', frame_id: JSON.parse(seen.content[0].text).frame_id, window_id: window.id,
      input: { type: 'sequence', steps: [
        { action: { type: 'brush_stroke', path: [{ x: 1, y: 1 }, { x: 20, y: 20 }] } },
        { action: { type: 'click', x: 30, y: 30 } }
      ] } });
    expect(result.structuredContent.value.receipts).toMatchObject([
      { index: 0, outcome: 'unknown', reason: 'TEST_UNKNOWN' },
      { index: 1, outcome: 'refused', reason: 'PREVIOUS_ACTION_UNKNOWN' }
    ]);
    expect(testState.physicalAct).toHaveBeenCalledTimes(1);
  });
  it('invalidates an intermediate frame when a later sequence action has unknown delivery', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    const initialFrame = JSON.parse(seen.content[0].text).frame_id;
    testState.physicalAct.mockResolvedValueOnce({ receipts: [{ index: 0, type: 'click', outcome: 'delivered' }] })
      .mockResolvedValueOnce({ receipts: [{ index: 0, type: 'brush_stroke', outcome: 'unknown', reason: 'TEST_UNKNOWN' }] });
    const result = await act({ action: 'physical', frame_id: initialFrame, window_id: window.id,
      input: { type: 'sequence', steps: [
        { action: { type: 'click', x: 12, y: 14 } },
        { action: { type: 'brush_stroke', path: [{ x: 20, y: 20 }, { x: 30, y: 30 }] } }
      ] } });
    const intermediateFrame = result.structuredContent.value.receipts[0].frame_id;
    expect(result.structuredContent.value.receipts).toMatchObject([
      { index: 0, outcome: 'delivered' },
      { index: 1, outcome: 'unknown', reason: 'TEST_UNKNOWN' }
    ]);
    const replay = await act({ action: 'physical', frame_id: intermediateFrame, window_id: window.id,
      input: { type: 'click', x: 12, y: 14 } });
    expect(replay.content[0].text).toContain('STALE_OR_MISSING_PHYSICAL_FRAME');
    expect(testState.physicalAct).toHaveBeenCalledTimes(2);
  });
  it('refuses a partially off-screen window instead of silently cropping a misleading coordinate frame', async () => {
    const { observe } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [{ ...window, x: 180, y: 20, width: 50, height: 40 }]) : good(kind, {}));
    const result = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('WINDOW_OUTSIDE_AUTHORIZED_MONITORS');
    expect(result.content.every((part: { type: string }) => part.type !== 'image')).toBe(true);
  });
  it('smoke: permission off refuses, then /controlar-maquina enables observe and physical act for its GIMP window', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [{ ...window, app_name: 'gimp' }]) : good(kind, {}));
    testState.enabled = false;
    expect((await observe({ what: 'screenshot', display: 0, window_id: window.id })).content[0].text)
      .toContain('LINUX_DESKTOP_DISABLED');
    expect(testState.physicalAct).not.toHaveBeenCalled();
    testState.enabled = true;
    testState.controlMode = 'safe'; // The explicit /controlar-maquina action has armed this chat.
    const seen = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    expect(seen.isError).not.toBe(true);
    const frame = JSON.parse(seen.content[0].text);
    const acted = await act({ action: 'physical', frame_id: frame.frame_id, window_id: window.id,
      input: { type: 'brush_stroke', path: [{ x: 5, y: 5 }, { x: 30, y: 30 }], duration_ms: 1200 } });
    expect(acted.isError).not.toBe(true);
    expect(testState.physicalAct.mock.calls[0]![0][0]).toMatchObject({ type: 'brush_stroke', path: [{ x: 15, y: 25 }, { x: 40, y: 50 }] });
  });
  it('requires an owned window frame in Safe mode and consumes a physical frame after one action', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    expect((await observe({ what: 'screenshot', display: 0 })).content[0].text).toContain('SAFE_MODE_WINDOW_CAPTURE_REQUIRED');
    const observed = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    const frame = JSON.parse(observed.content[0].text);
    const args = { action: 'physical', frame_id: frame.frame_id, window_id: window.id, input: { type: 'move', x: 4, y: 5 } };
    expect((await act(args)).isError).not.toBe(true);
    expect((await act(args)).content[0].text).toContain('STALE_OR_MISSING_PHYSICAL_FRAME');
    expect(testState.physicalAct).toHaveBeenCalledTimes(1);
  });
  it('passes an AbortSignal through physical input so Stop can cancel the dispatch', async () => {
    const { observe, act } = handlers();
    testState.session = 'x11';
    const png = await sharp({ create: { width: 200, height: 100, channels: 4, background: '#ffffff' } }).png().toBuffer();
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100, data: png.toString('base64') };
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : good(kind, {}));
    const observed = await observe({ what: 'screenshot', display: 0, window_id: window.id });
    const frame = JSON.parse(observed.content[0].text);
    testState.physicalAct.mockImplementation(async (_actions: unknown, options: { signal: AbortSignal }) => {
      testState.actionController!.abort();
      expect(options.signal.aborted).toBe(true);
      return { receipts: [{ index: 0, type: 'move', outcome: 'unknown', reason: 'LINUX_INPUT_ABORTED' }] };
    });
    await act({ action: 'physical', frame_id: frame.frame_id, window_id: window.id, input: { type: 'move', x: 4, y: 5 } });
    expect(testState.actionController?.signal.aborted).toBe(true);
  });
  it('does not store or act on overlong backend accessibility refs', async () => {
    const { observe, act, declarations } = handlers();
    const maxRef = `@s${'a'.repeat(MAX_LINUX_DESKTOP_REF_LENGTH - 5)}:e1`;
    const tooLongRef = `${maxRef}0`;
    const actSchema = declarations.get('linux_act').inputSchema;
    expect(actSchema.safeParse({ action: 'click', ref: maxRef }).success).toBe(true);
    expect(actSchema.safeParse({ action: 'click', ref: tooLongRef }).success).toBe(false);
    expect(actSchema.safeParse({ action: 'set_value', ref: tooLongRef, value: 'x' }).success).toBe(false);
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : kind === 'snapshot'
        ? good('snapshot', { snapshot_id: 's123', complete: true, window: { id: window.id },
          tree: { children: [{ ref_id: tooLongRef }] } }) : good(kind, {}));
    const observation = await observe({ what: 'snapshot', window_id: window.id });
    expect(observation.isError).toBe(true);
    expect(observation.content[0].text).toContain('DESKTOP_SNAPSHOT_UNPROVEN');
    expect(JSON.stringify(observation)).not.toContain(tooLongRef);
    const result = await act({ action: 'click', ref: tooLongRef });
    expect(result.content[0].text).toContain('STALE_OR_FOREIGN_REF');
    expect(testState.ask).not.toHaveBeenCalled();
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(0);
  });
  it('fails closed rather than advertising refs when the accessibility tree is truncated', async () => {
    const { observe, act } = handlers();
    // Backend is marked complete, but each case would leave valid-looking refs
    // in the published tree that cannot be used via linux_act.
    let deep: any = { ref_id: '@s123:e25' };
    for (let n = 0; n < 25; n++) deep = { children: [deep] };
    const oversizedChildren = { children: Array.from({ length: 201 }, (_, i) => ({ ref_id: `@s123:e${i + 1}` })) };
    const excessiveRefs = { children: Array.from({ length: 3 }, (_, page) => ({
      children: Array.from({ length: 180 }, (_, i) => ({ ref_id: `@s123:e${page * 180 + i + 1}` }))
    })) };
    const cases = [deep, oversizedChildren, excessiveRefs, { children: [{ ref_id: '@s999:e1' }] }];
    for (const tree of cases) {
      testState.backend.mockReset();
      testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
        ? good('list-windows', [window]) : kind === 'snapshot'
          ? good('snapshot', { snapshot_id: 's123', complete: true, window: { id: window.id }, tree }) : good(kind, {}));
      const result = await observe({ what: 'snapshot', window_id: window.id });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('DESKTOP_SNAPSHOT_UNPROVEN');
      expect(JSON.stringify(result)).not.toContain('ref_id');
      expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(0);
    }
    expect((await act({ action: 'click', ref: '@s123:e1' })).content[0].text).toContain('STALE_OR_FOREIGN_REF');
    expect(testState.ask).not.toHaveBeenCalled();
  });
  it('rejects an unvalidated screenshot display without calling the desktop backend', async () => {
    const { observe } = handlers();
    const result = await observe({ what: 'screenshot', display: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('DISPLAY_UNSUPPORTED');
    expect(testState.version).not.toHaveBeenCalled();
    expect(testState.backend).not.toHaveBeenCalled();
  });
  it('requires separate opt-in even when browser screen/control are enabled', async () => {
    const {observe,act} = handlers(); testState.enabled = false;
    expect((await observe({what:'windows'})).content[0].text).toContain('LINUX_DESKTOP_DISABLED');
    expect((await act({action:'click',ref:'@s123:e1'})).content[0].text).toContain('LINUX_DESKTOP_DISABLED');
    expect((await act({action:'physical',frame_id:1,input:{type:'click',x:1,y:1}})).content[0].text).toContain('LINUX_DESKTOP_DISABLED');
    expect(testState.backend).not.toHaveBeenCalled();
    expect(testState.physicalAct).not.toHaveBeenCalled();
  });
  it('lists actual running applications using the backend apps envelope', async () => {
    const {observe} = handlers();
    testState.backend.mockResolvedValue(good('list-apps', {apps: [{name:'test-gtk'}]}));
    const result = await observe({what:'apps'});
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.value).toMatchObject({items:[{name:'test-gtk'}], total:1});
    expect(testState.backend).toHaveBeenCalledWith({kind:'apps'});
  });
  it('never acts on browser windows even when the window ID is exact', async () => {
    const {observe} = handlers(); testState.backend.mockResolvedValue(good('list-windows',[browser]));
    expect((await observe({what:'snapshot', window_id:browser.id})).content[0].text).toContain('DESKTOP_TARGET_UNPROVEN');
    expect(testState.backend).toHaveBeenCalledTimes(1);
  });
  it('rejects Linux desktop IDs that identify a browser even with dotted application names', async () => {
    const { observe } = handlers();
    for (const app_name of ['org.mozilla.firefox', 'org.gnome.Epiphany']) {
      testState.backend.mockResolvedValue(good('list-windows', [{ ...window, app_name }]));
      const result = await observe({ what: 'snapshot', window_id: window.id });
      expect(result.content[0].text).toContain('DESKTOP_TARGET_UNPROVEN');
    }
    expect(testState.backend).toHaveBeenCalledTimes(2);
  });
  it('refuses an exact window owned by the running CoS process before taking an accessibility snapshot', async () => {
    const { observe, act } = handlers();
    testState.backend.mockResolvedValue(good('list-windows', [{ ...window, pid: process.pid }]));
    const denied = await observe({ what: 'snapshot', window_id: window.id });
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('DESKTOP_TARGET_UNPROVEN');
    expect(testState.backend.mock.calls.filter(([cmd]) => cmd.kind === 'snapshot')).toHaveLength(0);
    expect((await act({ action: 'click', ref: '@s123:e1' })).content[0].text).toContain('STALE_OR_FOREIGN_REF');
    expect(testState.backend.mock.calls.filter(([cmd]) => cmd.kind === 'click')).toHaveLength(0);
  });
  it('refuses other CoS instances by executable, display name or packaged Linux desktop ID', async () => {
    const { observe } = handlers();
    for (const app_name of ['chat-on-steroids', 'Chat On Steroids', 'com.chatonsteroids.app', 'com.chatonsteroids.app.desktop']) {
      testState.backend.mockReset();
      testState.backend.mockResolvedValue(good('list-windows', [{ ...window, app_name }]));
      const denied = await observe({ what: 'snapshot', window_id: window.id });
      expect(denied.isError, app_name).toBe(true);
      expect(denied.content[0].text, app_name).toContain('DESKTOP_TARGET_UNPROVEN');
      expect(testState.backend.mock.calls.filter(([cmd]) => cmd.kind === 'snapshot')).toHaveLength(0);
    }
  });
  it('never acts without proven identity, even when unattributed observation is enabled', async () => {
    const {observe,act} = handlers(); testState.allowedUnknown = true;
    mockSnapshot(); testState.caller = {sessionId: null,conversationId: null,requestId:'uncorrelated',setupProfileId:null};
    expect((await observe({what:'snapshot',window_id:window.id})).isError).toBeUndefined();
    expect((await act({action:'click',ref:'@s123:e1'})).content[0].text).toContain('DESKTOP_IDENTITY_REQUIRED');
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(0);
  });
  it('tells an attributed chat to activate /controlar-maquina before linux_act', async () => {
    const { act } = handlers();
    testState.controlMode = null;
    const result = await act({ action: 'click', ref: '@s123:e1' });
    expect(result.structuredContent?.value).toMatchObject({ outcome: 'refused' });
    expect(result.content[0].text).toContain('Ative /controlar-maquina neste chat.');
    expect(testState.ask).not.toHaveBeenCalled();
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(0);
  });
  it('isolates snapshots of parallel chats and consumes refs after one action', async () => {
    const {observe,act} = handlers(); mockSnapshot();
    expect((await observe({what:'snapshot',window_id:window.id})).isError).toBeUndefined();
    testState.caller = {sessionId:'session-b',conversationId:'chat-b',requestId:null,setupProfileId:null};
    expect((await act({action:'click',ref:'@s123:e1'})).content[0].text).toContain('STALE_OR_FOREIGN_REF');
    testState.caller = {sessionId:'session-a',conversationId:'chat-a',requestId:null,setupProfileId:null};
    expect((await act({action:'click',ref:'@s123:e1'})).isError).toBeUndefined();
    expect((await act({action:'click',ref:'@s123:e1'})).content[0].text).toContain('STALE_OR_FOREIGN_REF');
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(1);
  });
  it('does not let a new conversation reuse refs from a rebound local session', async () => {
    const { observe, act } = handlers(); mockSnapshot();
    await observe({ what: 'snapshot', window_id: window.id });
    // The durable CoS session id may remain the same across Compact & Resume.
    testState.caller = { sessionId: 'session-a', conversationId: 'chat-b', requestId: null, setupProfileId: null };
    const result = await act({ action: 'click', ref: '@s123:e1' });
    expect(result.content[0].text).toContain('STALE_OR_FOREIGN_REF');
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(0);
  });
  it('does not let a different Setup profile reuse an identical chat/session snapshot', async () => {
    const { observe, act } = handlers(); mockSnapshot();
    testState.caller.setupProfileId = 'profile-1';
    await observe({ what: 'snapshot', window_id: window.id });
    testState.caller.setupProfileId = 'profile-2';
    const result = await act({ action: 'click', ref: '@s123:e1' });
    expect(result.content[0].text).toContain('STALE_OR_FOREIGN_REF');
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(0);
  });
  it('passes late request-id attribution into the ask gate, scoped to the proven chat and profile', async () => {
    const { observe, act } = handlers(); mockSnapshot();
    // The incoming connector did not supply a chat. The page proved its exact
    // request id after the call arrived, before the backend snapshot was issued.
    testState.caller = { sessionId: null, conversationId: null, requestId: 'request-a', setupProfileId: 'profile-a' };
    testState.correlation = { requestId: 'request-a', sessionId: 'session-a', conversationId: 'chat-a' };
    expect((await observe({ what: 'snapshot', window_id: window.id })).isError).toBeUndefined();
    expect((await act({ action: 'click', ref: '@s123:e1' })).isError).toBeUndefined();
    expect(testState.ask).toHaveBeenCalledWith('click', window.app_name, {
      sessionId: 'session-a', conversationId: 'chat-a',
      scopedPrincipal: JSON.stringify(['profile-a', 'session-a', 'chat-a'])
    });
    // The same transport cannot borrow a previous chat's references or grant.
    testState.caller.requestId = 'request-b';
    testState.correlation = { requestId: 'request-b', sessionId: 'session-a', conversationId: 'chat-b' };
    expect((await act({ action: 'click', ref: '@s123:e1' })).content[0].text).toContain('STALE_OR_FOREIGN_REF');
    expect((await observe({ what: 'snapshot', window_id: window.id })).isError).toBeUndefined();
    expect((await act({ action: 'click', ref: '@s123:e1' })).isError).toBeUndefined();
    expect(testState.ask).toHaveBeenLastCalledWith('click', window.app_name, {
      sessionId: 'session-a', conversationId: 'chat-b',
      scopedPrincipal: JSON.stringify(['profile-a', 'session-a', 'chat-b'])
    });
    expect(testState.ask).toHaveBeenCalledTimes(2);
  });
  it('refuses to issue reusable refs if the chat changes while the snapshot is being collected', async () => {
    const { observe, act } = handlers();
    let finishSnapshot!: (result: unknown) => void;
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : kind === 'snapshot'
        ? new Promise(resolve => { finishSnapshot = resolve; }) : good(kind, {}));
    const pending = observe({ what: 'snapshot', window_id: window.id });
    await vi.waitFor(() => expect(testState.backend.mock.calls.some(([input]) => input.kind === 'snapshot')).toBe(true), { timeout: 10_000 });
    testState.caller.conversationId = 'chat-b';
    finishSnapshot(good('snapshot', { snapshot_id: 's123', complete: true,
      window: { id: window.id }, tree: { children: [{ ref_id: '@s123:e1' }] } }));
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('DESKTOP_IDENTITY_CHANGED');
    expect((await act({ action: 'click', ref: '@s123:e1' })).content[0].text).toContain('STALE_OR_FOREIGN_REF');
    expect(testState.backend.mock.calls.filter(([input]) => input.kind === 'click')).toHaveLength(0);
  });
  it('refuses the old ref if its GTK window becomes owned by CoS while Desktop Ask waits', async () => {
    const { observe, act } = handlers();
    let ownerChanged = false;
    let answer!: (response: string | null) => void;
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [{ ...window, pid: ownerChanged ? process.pid : window.pid }])
      : kind === 'snapshot'
        ? good('snapshot', { snapshot_id: 's123', complete: true, window: { id: window.id },
            tree: { children: [{ ref_id: '@s123:e1' }] } })
        : good(kind, {}));
    testState.ask.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    expect((await observe({ what: 'snapshot', window_id: window.id })).isError).not.toBe(true);
    const pending = act({ action: 'click', ref: '@s123:e1' });
    await vi.waitFor(() => expect(testState.ask).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    ownerChanged = true;
    answer(null); // Approval is not authority to act on CoS's own window.
    const denied = await pending;
    expect(denied.structuredContent?.value).toMatchObject({ outcome: 'refused', reason: 'DESKTOP_TARGET_UNPROVEN' });
    expect(testState.backend.mock.calls.filter(([cmd]) => cmd.kind === 'click')).toHaveLength(0);
  });
  it('does not read a private accessibility tree if Screen access is revoked while inventory waits', async () => {
    const { observe } = handlers();
    let releaseInventory!: (result: unknown) => void;
    testState.backend.mockImplementation(({ kind }: { kind: string }) => kind === 'windows'
      ? new Promise(resolve => { releaseInventory = resolve; })
      : good(kind, { snapshot_id: 's123', complete: true, tree: { ref_id: '@s123:e1' } }));
    const pending = observe({ what: 'snapshot', window_id: window.id });
    await vi.waitFor(() => expect(testState.backend.mock.calls.some(([command]) => command.kind === 'windows')).toBe(true), { timeout: 10_000 });
    testState.screen = false;
    releaseInventory(good('list-windows', [window]));
    const denied = await pending;
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('TOOL_DISABLED');
    expect(testState.backend).toHaveBeenCalledTimes(1);
    expect(testState.backend.mock.calls.filter(([input]) => input.kind === 'snapshot')).toHaveLength(0);
    expect(JSON.stringify(denied)).not.toContain('@s123:e1');
    expect(logInfo).toHaveBeenCalledWith('linux desktop snapshot: refused because Screen permission changed during window inventory');
  });
  it('expires refs that were not acted on within two minutes', async () => {
    const { observe, act } = handlers(); mockSnapshot();
    await observe({ what: 'snapshot', window_id: window.id });
    const realNow = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow + 121_000);
    try {
      const result = await act({ action: 'click', ref: '@s123:e1' });
      expect(result.structuredContent?.value).toMatchObject({ outcome: 'refused', reason: 'OBSERVATION_EXPIRED' });
      expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(0);
    } finally { clock.mockRestore(); }
  });
  it('never publishes a portal image after screen access is revoked during the capture', async () => {
    const { observe } = handlers();
    testState.controlMode = 'complete';
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    let complete!: (value: unknown) => void;
    testState.backend.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const pending = observe({ what: 'screenshot', display: 0 });
    await vi.waitFor(() => expect(testState.backend).toHaveBeenCalledWith({ kind: 'screenshot', display: 0 }), { timeout: 10_000 });
    testState.screen = false;
    complete(good('screenshot', { data: png, format: 'png', width: 1, height: 1, scale_factor: 1 }));
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('TOOL_DISABLED');
    expect(result.content.every((part: { type: string }) => part.type !== 'image')).toBe(true);
    expect(JSON.stringify(result)).not.toContain(png);
    expect(testState.backend).toHaveBeenCalledTimes(1);
  });
  it('rechecks control permission after the confirmation wait and performs zero input on revoke', async () => {
    const {observe,act} = handlers(); mockSnapshot();
    await observe({what:'snapshot',window_id:window.id});
    let approve!: (decision: null) => void;
    testState.ask.mockImplementationOnce(() => new Promise(resolve => { approve = resolve; }));
    const pending = act({action:'set_value',ref:'@s123:e1',value:'hello'});
    await vi.waitFor(() => expect(testState.ask).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    testState.control = false;
    approve(null);
    expect((await pending).structuredContent?.value).toMatchObject({ outcome: 'refused', reason: 'DESKTOP_PERMISSION_REVOKED' });
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'setValue')).toHaveLength(0);
    expect(testState.ended).not.toHaveBeenCalled();
  });
  it('returns an actual MCP image block with explicit display scope, never a window image', async () => {
    const {observe} = handlers();
    testState.controlMode = 'complete';
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    testState.backend.mockResolvedValue(good('screenshot', {data: png, format: 'png', width: 1, height: 1, scale_factor: 1}));
    const result = await observe({what:'screenshot',display:0});
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.value).toMatchObject({scope:'display',display:0,mimeType:'image/png',width:1,height:1,sourceWidth:1,sourceHeight:1,resized:false});
    expect(result.content[1]).toEqual({type:'image',mimeType:'image/png',data:png});
  });
  it('rejects the incorrect old base64/image fields without leaking or claiming a screenshot', async () => {
    const {observe} = handlers();
    testState.controlMode = 'complete';
    testState.backend.mockResolvedValue(good('screenshot', {base64:'iVBORw0KGgo=',image:'private pixels'}));
    const result = await observe({what:'screenshot',display:0});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('INVALID_SHAPE');
    expect(result.content.every((part: {type:string}) => part.type !== 'image')).toBe(true);
    expect(JSON.stringify(result)).not.toContain('private pixels');
    expect(testState.backend).toHaveBeenCalledTimes(1);
  });
  it('fits a large but valid screenshot into the bounded MCP image payload without a second portal request', async () => {
    const { observe } = handlers();
    testState.controlMode = 'complete';
    const width = 3000, height = 1200;
    const raw = Buffer.alloc(width * height * 3);
    randomFillSync(raw.subarray(0, 7 * 1024 * 1024));
    const sourcePng = await sharp(raw, { raw: { width, height, channels: 3 } })
      .png({ compressionLevel: 9 }).toBuffer();
    expect(sourcePng.length).toBeGreaterThan(MAX_VIEW_IMAGE_BYTES);
    expect(sourcePng.length).toBeLessThan(8 * 1024 * 1024);
    testState.backend.mockResolvedValue(good('screenshot', {
      data: sourcePng.toString('base64'), format: 'png', width, height, scale_factor: 1
    }));
    const result = await observe({ what: 'screenshot', display: 0 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.value).toMatchObject({ scope: 'display', display: 0,
      sourceWidth: width, sourceHeight: height, resized: true });
    const part = result.content[1] as { data: string; mimeType: string };
    expect(part.mimeType).toBe('image/png');
    const decoded = Buffer.from(part.data, 'base64');
    expect(decoded.length).toBeLessThanOrEqual(MAX_VIEW_IMAGE_BYTES);
    const metadata = await sharp(decoded).metadata();
    expect(metadata.width).toBeLessThan(width);
    expect(metadata.height).toBeLessThan(height);
    expect(testState.backend.mock.calls.filter(([command]) => command.kind === 'screenshot')).toHaveLength(1);
  });
  it('preserves portal denial without retry or fake image content', async () => {
    const {observe} = handlers();
    testState.controlMode = 'complete';
    testState.backend.mockResolvedValue({ok:false, command:'screenshot',error:{code:'PERM_DENIED',disposition:{delivery:'not_delivered',retry:'safe'}}});
    const result = await observe({what:'screenshot',display:0});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('PERM_DENIED');
    expect(result.content.every((part: {type:string}) => part.type !== 'image')).toBe(true);
    expect(testState.backend).toHaveBeenCalledTimes(1);
  });
  it('never exposes an arbitrary backend error message containing application content', async () => {
    const { observe } = handlers();
    testState.backend.mockResolvedValue({
      ok: false, command: 'windows', error: { code: 'DENIED', message: 'PRIVATE_WINDOW_TITLE: internal payroll' }
    });
    const result = await observe({ what: 'windows' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('DENIED');
    expect(JSON.stringify(result)).not.toContain('PRIVATE_WINDOW_TITLE');
    expect(testState.backend).toHaveBeenCalledTimes(1);
  });
  it('never exposes private application text hidden inside a backend error code', async () => {
    const { observe } = handlers();
    testState.backend.mockResolvedValue({
      ok: false, command: 'list-windows', error: { code: 'PRIVATE_WINDOW_TITLE: internal payroll' }
    });
    const result = await observe({ what: 'windows' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('LINUX_DESKTOP_BACKEND: UNKNOWN');
    expect(JSON.stringify(result)).not.toContain('PRIVATE_WINDOW_TITLE');
    expect(JSON.stringify(result)).not.toContain('internal payroll');
    expect(testState.backend).toHaveBeenCalledTimes(1);
  });
  it('fails closed on read-only even with native opt-in and control permission selected', async () => {
    const {act} = handlers(); testState.readOnly = true;
    expect((await act({action:'click',ref:'@s123:e1'})).content[0].text).toContain('Read-only');
    expect(testState.backend).not.toHaveBeenCalled();
  });
  it('rechecks window process incarnation after confirmation before input', async () => {
    const {observe,act} = handlers(); mockSnapshot();
    await observe({what:'snapshot',window_id:window.id});
    testState.backend.mockImplementation(async ({kind}: {kind:string}) => kind === 'windows'
      ? good('list-windows',[{...window,process_instance:'new-process'}]) : good(kind,{}));
    expect((await act({action:'click',ref:'@s123:e1'})).content[0].text).toContain('DESKTOP_TARGET_UNPROVEN');
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(0);
  });
  it('requires the per-chat control mode and returns a refused receipt without dispatching input', async () => {
    const { observe, act } = handlers(); mockSnapshot();
    await observe({ what: 'snapshot', window_id: window.id });
    testState.controlMode = null;
    const result = await act({ action: 'click', ref: '@s123:e1' });
    expect(result.structuredContent?.value).toMatchObject({ outcome: 'refused' });
    expect(result.content[0].text).toContain('Ative /controlar-maquina neste chat.');
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(0);
  });
  it('returns a delivered receipt only when the native backend accepts the action', async () => {
    const { observe, act } = handlers(); mockSnapshot();
    await observe({ what: 'snapshot', window_id: window.id });
    const result = await act({ action: 'click', ref: '@s123:e1' });
    expect(result.structuredContent?.value).toMatchObject({ outcome: 'delivered', reason: 'BACKEND_ACCEPTED' });
    expect(logInfo).toHaveBeenCalledWith(expect.stringMatching(/linux desktop action: tool=linux_act type=click window=[a-f0-9]{12} result=delivered reason=BACKEND_ACCEPTED/));
  });
  it('marks ambiguous backend completion unknown and never retries the consumed ref', async () => {
    const { observe, act } = handlers(); mockSnapshot();
    await observe({ what: 'snapshot', window_id: window.id });
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [window]) : { ok: false, command: kind, error: { code: 'TIMEOUT' } });
    const result = await act({ action: 'click', ref: '@s123:e1' });
    expect(result.structuredContent?.value).toMatchObject({ outcome: 'unknown', reason: 'BACKEND_DELIVERY_UNKNOWN' });
    const before = testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click').length;
    expect((await act({ action: 'click', ref: '@s123:e1' })).structuredContent?.value)
      .toMatchObject({ outcome: 'refused', reason: 'STALE_OR_FOREIGN_REF' });
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'click')).toHaveLength(before);
  });
  it.each(['safe', 'complete'] as const)('%s mode places and maximizes a delayed application window on the authorized monitor, then returns its fresh frame', async mode => {
    const { open } = handlers();
    testState.session = 'x11';
    testState.controlMode = mode;
    testState.capture = { width: 200, height: 100, nativeWidth: 200, nativeHeight: 100,
      data: (await sharp({ create: { width: 200, height: 100, channels: 4, background: '#123456' } }).png().toBuffer()).toString('base64') };
    const child = new EventEmitter() as EventEmitter & { unref: () => void; pid: number };
    child.unref = vi.fn();
    child.pid = 4242;
    testState.spawn.mockImplementation(() => { queueMicrotask(() => child.emit('spawn')); return child; });
    let inventories = 0;
    let geometryPlaced = false;
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => {
      if (kind !== 'windows') return good(kind, {});
      inventories++;
      if (inventories < 5) return good('list-windows', []);
      const candidate = { ...window, pid: child.pid, app_name: 'gimp',
        ...(geometryPlaced ? { x: 0, y: 0, width: 200, height: 100 } : {}) };
      return good('list-windows', [candidate]);
    });
    testState.placement.mockImplementation(async (target: { pid: number; x: number }) => {
      expect(target).toMatchObject({ pid: child.pid, x: 10 });
      geometryPlaced = true;
      return { ok: true, reason: 'PLACED_AND_MAXIMIZED', bounds: { pid: child.pid, x: 0, y: 0, width: 200, height: 100 },
        outerBounds: { x: 0, y: 0, width: 200, height: 100 } };
    });
    const result = await open({ appId: 'org.gimp.GIMP' });
    expect(testState.spawn).toHaveBeenCalledWith(mode === 'safe' ? 'gimp' : 'gtk-launch',
      mode === 'safe' ? ['--new-instance'] : ['org.gimp.GIMP'],
      { shell: false, detached: true, stdio: 'ignore' });
    expect(result.structuredContent?.value).toMatchObject({ outcome: 'delivered', reason: 'APP_WINDOW_OPENED' });
    expect(result.structuredContent?.value).toMatchObject({ data: { frame_id: expect.any(Number), screenOrigin: { x: 0, y: 0 } } });
    expect(result.content.some((item: { type?: string }) => item.type === 'image')).toBe(true);
    expect(testState.placement).toHaveBeenCalledWith(expect.objectContaining({ pid: child.pid, x: 10 }),
      expect.objectContaining({ id: 'DP-1', x: 0, y: 0, width: 200, height: 100 }), expect.any(AbortSignal));
    expect(inventories).toBe(8);
    if (mode === 'safe') expect(testState.opened).toHaveBeenCalledTimes(1);
    else expect(testState.opened).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(expect.stringMatching(/linux desktop action: tool=linux_open type=open window=[a-f0-9]{12} result=delivered reason=APP_WINDOW_OPENED/));
  });
  it('refuses to launch an app when the current session cannot place a window on an authorized X11 monitor', async () => {
    const { open } = handlers();
    testState.session = 'wayland';
    const result = await open({ appId: 'org.gimp.GIMP' });
    expect(result.structuredContent?.value).toMatchObject({ outcome: 'refused', reason: 'APP_WINDOW_PLACEMENT_REQUIRES_X11' });
    expect(testState.spawn).not.toHaveBeenCalled();
  });
  it('requires live Screen permission before linux_open can capture and return the post-maximize frame', async () => {
    const { open } = handlers();
    testState.session = 'x11'; testState.screen = false;
    const result = await open({ appId: 'org.gimp.GIMP' });
    expect(result.structuredContent?.value).toMatchObject({ outcome: 'refused', reason: 'DESKTOP_SCREEN_PERMISSION_REQUIRED' });
    expect(testState.spawn).not.toHaveBeenCalled();
  });
  it('never reports delivered or records Safe ownership when placement cannot be proven', async () => {
    const { open } = handlers();
    testState.session = 'x11';
    const child = new EventEmitter() as EventEmitter & { unref: () => void; pid: number };
    child.unref = vi.fn(); child.pid = 4242;
    testState.spawn.mockImplementation(() => { queueMicrotask(() => child.emit('spawn')); return child; });
    let inventories = 0;
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => {
      if (kind !== 'windows') return good(kind, {});
      inventories++;
      return good('list-windows', inventories === 1 ? [] : [{ ...window, pid: child.pid, app_name: 'gimp' }]);
    });
    testState.placement.mockResolvedValue({ ok: true, reason: 'PLACED_AND_MAXIMIZED',
      bounds: { pid: child.pid, x: 0, y: 0, width: 200, height: 100 },
      outerBounds: { x: 200, y: 0, width: 200, height: 100 } });
    const result = await open({ appId: 'org.gimp.GIMP' });
    expect(result.structuredContent?.value).toMatchObject({ outcome: 'unknown', reason: 'APP_WINDOW_PLACEMENT_UNCONFIRMED' });
    expect(testState.opened).not.toHaveBeenCalled();
    expect(result.content.some((item: { type?: string }) => item.type === 'image')).toBe(false);
  });
  it('does not register a window as Safe-owned when the mode generation changes during app launch', async () => {
    const { open } = handlers();
    testState.session = 'x11';
    const child = new EventEmitter() as EventEmitter & { unref: () => void; pid: number };
    child.unref = vi.fn(); child.pid = 4242;
    testState.spawn.mockImplementation(() => child);
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => kind === 'windows'
      ? good('list-windows', [{ ...window, pid: child.pid, app_name: 'gimp' }]) : good(kind, {}));
    const pending = open({ appId: 'org.gimp.GIMP' });
    await vi.waitFor(() => expect(testState.spawn).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    child.emit('spawn');
    testState.generation = 6; // The user switched Safe/Complete while GIMP was opening.
    const result = await pending;
    expect(result.structuredContent?.value).toMatchObject({ outcome: 'unknown', reason: 'CONTROL_REVOKED_DURING_LAUNCH' });
    expect(testState.opened).not.toHaveBeenCalled();
    expect(testState.backend.mock.calls.filter(([arg]) => arg.kind === 'windows')).toHaveLength(1);
  });
  it('does not register a delayed window when control changes during window discovery', async () => {
    const { open } = handlers();
    testState.session = 'x11';
    const child = new EventEmitter() as EventEmitter & { unref: () => void; pid: number };
    child.unref = vi.fn(); child.pid = 4242;
    testState.spawn.mockImplementation(() => { queueMicrotask(() => child.emit('spawn')); return child; });
    let inventories = 0;
    testState.backend.mockImplementation(async ({ kind }: { kind: string }) => {
      if (kind !== 'windows') return good(kind, {});
      inventories++;
      if (inventories === 2) testState.generation = 6; // Revoked while awaiting discovery.
      return good('list-windows', inventories < 3 ? [] : [{ ...window, pid: child.pid, app_name: 'gimp' }]);
    });
    const result = await open({ appId: 'org.gimp.GIMP' });
    expect(result.structuredContent?.value).toMatchObject({ outcome: 'unknown', reason: 'CONTROL_REVOKED_DURING_WINDOW_DISCOVERY' });
    expect(testState.opened).not.toHaveBeenCalled();
    expect(inventories).toBe(2);
  });
});

it.runIf(process.platform !== 'linux')('never registers Linux Desktop tools on non-Linux hosts', () => {
  const entries: string[] = [];
  registerLinuxDesktopTools({
    ctx: { exposedLinuxDesktop: true }, exposedCaps: { screen: true, control: true },
    register: (name: string) => { entries.push(name); },
    guarded: async (_cap: string, _name: string, fn: () => Promise<unknown>) => fn()
  } as never);
  expect(entries).toEqual([]);
});
