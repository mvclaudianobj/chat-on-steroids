import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  accessory: true,
  sessionId: 'session-slot-two',
  execute: vi.fn(async (tool: string, args: Record<string, unknown>, _owner?: string, _conversation?: string,
    _allowed?: () => Promise<boolean>, _slot?: number, onRoute?: (transport: string) => void) => {
    onRoute?.('chrome-accessory');
    if (tool === 'browser_tabs' && args.action === 'new') return { value: { tabId: '00000000-0000-4000-8000-000000000001:7' } };
    if (tool === 'browser_tabs' && args.action === 'attach') return { value: { pageId: '00000000-0000-4000-8000-000000000002' } };
    if (tool === 'browser_tabs' && args.action === 'list') return { value: { tabs: [{ tabId: '00000000-0000-4000-8000-000000000001:7' }] } };
    if (tool === 'browser_navigate') return { value: { accepted: true } };
    if (tool === 'browser_snapshot') return { value: { pageId: '00000000-0000-4000-8000-000000000002', frameId: '00000000-0000-4000-8000-000000000005', refs: ['00000000-0000-4000-8000-000000000002:00000000-0000-4000-8000-000000000005:e1'], text: '[00000000-0000-4000-8000-000000000002:00000000-0000-4000-8000-000000000005:e1] button "Continue"\nBluePex' } };
    if (tool === 'browser_network') return { value: { entries: [{ requestId: 'request-1', method: 'GET', url: 'https://academy.example/course', status: 200, resourceType: 'document' }] } };
    if (tool === 'browser_screenshot') return { value: { pageId: '00000000-0000-4000-8000-000000000002', screenshotId: 'shot' }, image: { data: 'AA==', mimeType: 'image/jpeg' } };
    return { value: {} };
  }),
  routeLog: vi.fn()
}));

vi.mock('../src/main/browser-control.js', () => ({ browserControl: {
  browsers: () => state.accessory ? [{ id: '00000000-0000-4000-8000-000000000004', name: 'Chrome', enabled: true, slot: 2, transport: 'chrome-accessory' }] : [],
  execute: state.execute
} }));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({}), effectiveCapabilities: () => ({ screen: true, control: true }) }));
vi.mock('../src/main/session/blocked-chats.js', () => ({ isChatBlocked: () => false }));
vi.mock('../src/main/session/store.js', () => ({ conversationAttachment: async () => 'current' }));
vi.mock('../src/main/session/continuation.js', () => ({ compactingConversation: () => null }));
vi.mock('../src/main/agents.js', () => ({ dormantWorkerNotice: () => null, endedWorkerNotice: () => null, retiredWorkerForConversation: () => null }));
vi.mock('../src/main/mcp/call-context.js', () => ({ currentCall: () => ({ caller: {
  sessionId: state.sessionId, conversationId: `chat-${state.sessionId}`, requestId: 'request-slot-two'
} }) }));
vi.mock('../src/main/slot-routing.js', () => ({ owningSlot: async () => 2 }));
vi.mock('../src/main/logger.js', () => ({ logInfo: state.routeLog }));

import { callPlaywrightAccessory, PLAYWRIGHT_MCP_TOOLS_080 } from '../src/main/plugins/playwright-accessory.js';

describe('Playwright MCP routing through Chrome accessory', () => {
  beforeEach(() => {
    state.accessory = true;
    state.sessionId = `session-${Math.random()}`;
    state.execute.mockClear();
    state.routeLog.mockClear();
  });

  it('keeps one attached tab for this exact slot session and routes subsequent snapshots through it', async () => {
    await expect(callPlaywrightAccessory('browser_navigate', { url: 'https://academy.example/course' }))
      .resolves.toMatchObject({ isError: false });
    await expect(callPlaywrightAccessory('browser_snapshot', {})).resolves.toMatchObject({ isError: false });
    const tabs = state.execute.mock.calls.filter(([tool]) => tool === 'browser_tabs');
    expect(tabs.map(([, args]) => args.action)).toEqual(['new', 'attach']);
    const snapshot = state.execute.mock.calls.find(([tool]) => tool === 'browser_snapshot');
    expect(snapshot?.[1]).toMatchObject({ tabId: '00000000-0000-4000-8000-000000000001:7', mode: 'auto' });
    expect(state.execute.mock.calls.every(([, , owner, conversation, , slot]) =>
      owner === `session:${state.sessionId}` && conversation === `chat-${state.sessionId}` && slot === 2)).toBe(true);
    expect(state.routeLog).toHaveBeenCalledWith('tools: browser_navigate slot=2 via=chrome-accessory');
    expect(state.routeLog).toHaveBeenCalledWith('tools: browser_snapshot slot=2 via=chrome-accessory');
  });

  it('returns a clear error instead of opening an isolated browser when the accessory is offline', async () => {
    state.accessory = false;
    await expect(callPlaywrightAccessory('browser_snapshot', {})).resolves.toMatchObject({
      isError: true, content: [{ text: expect.stringContaining('Chrome acessório não conectado') }]
    });
    expect(state.execute).not.toHaveBeenCalled();
    expect(state.routeLog).toHaveBeenCalledWith('tools: browser_snapshot slot=2 via=chrome-accessory reason=not-connected');
  });

  it('covers every tool from the pinned Playwright tools/list without isolated fallback', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ['browser_close', {}], ['browser_resize', { width: 1280, height: 800 }],
      ['browser_console_messages', {}], ['browser_handle_dialog', { accept: true }],
      ['browser_evaluate', { function: '() => document.title' }],
      ['browser_file_upload', { paths: ['/tmp/private.txt'] }],
      ['browser_drop', { target: 'e1', data: { 'text/plain': 'hello' } }],
      ['browser_find', { text: 'BluePex' }],
      ['browser_fill_form', { fields: [{ type: 'textbox', target: 'e1', value: 'lesson' }] }],
      ['browser_press_key', { key: 'Enter' }], ['browser_type', { text: 'lesson', target: 'e1' }],
      ['browser_navigate', { url: 'https://academy.example/course' }], ['browser_navigate_back', {}],
      ['browser_network_requests', {}], ['browser_network_request', { index: 1, part: 'response-body' }],
      ['browser_run_code_unsafe', { code: 'await page.title()' }],
      ['browser_take_screenshot', {}], ['browser_snapshot', {}],
      ['browser_click', { target: 'e1' }], ['browser_drag', { startTarget: 'e1', endTarget: 'e1' }],
      ['browser_hover', { target: 'e1' }], ['browser_select_option', { target: 'e1', values: ['a'] }],
      ['browser_tabs', { action: 'list' }], ['browser_wait_for', { text: 'BluePex', time: 0.1 }]
    ];
    expect(calls.map(([name]) => name).sort()).toEqual([...PLAYWRIGHT_MCP_TOOLS_080].sort());
    for (const [name, args] of calls) {
      const result = await callPlaywrightAccessory(name, args, true);
      expect(result, name).not.toBeNull();
      expect(result?.isError === true, name).toBe(name === 'browser_file_upload' || name === 'browser_run_code_unsafe');
      expect(state.routeLog).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^tools: ${name} slot=2 via=chrome-accessory`)));
    }
    const snapshots = state.execute.mock.calls.filter(([tool]) => tool === 'browser_snapshot');
    expect(snapshots.every(([, args]) => args.mode === 'auto')).toBe(true);
    const click = state.execute.mock.calls.find(([tool, args]) => tool === 'browser_action' && args.action === 'click');
    expect(click?.[1]).toMatchObject({ ref: '00000000-0000-4000-8000-000000000002:00000000-0000-4000-8000-000000000005:e1' });
  });

  it('refuses future Playwright tools explicitly instead of falling through to isolated Chromium', async () => {
    await expect(callPlaywrightAccessory('browser_future', {}, true)).resolves.toMatchObject({
      isError: true, content: [{ text: expect.stringContaining('não suportado no Chrome acessório: browser_future') }]
    });
  });
});
