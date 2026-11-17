import { expect, it, vi, beforeEach } from 'vitest';

const dialogHarness = vi.hoisted(() => ({ windows: [] as any[] }));
vi.mock('electron', () => ({
  BrowserWindow: class {
    destroyed = false;
    navigations: Record<string, (...args: any[]) => void> = {};
    closeCallback: (() => void) | null = null;
    url = '';
    shown = false;
    webContents = {
      on: (name: string, fn: (...args: any[]) => void) => { this.navigations[name] = fn; },
      setWindowOpenHandler: vi.fn()
    };
    constructor(readonly options: Record<string, unknown>) { dialogHarness.windows.push(this); }
    setMenu(): void {}
    once(name: string, fn: () => void): void {
      if (name === 'closed') this.closeCallback = fn;
    }
    loadURL(url: string): Promise<void> { this.url = url; return Promise.resolve(); }
    show(): void { this.shown = true; }
    isDestroyed(): boolean { return this.destroyed; }
    close(): void { this.destroyed = true; this.closeCallback?.(); }
  }
}));
import { confirmSuspiciousNativeRequest } from '../src/main/approval-suspicious-dialog.js';

beforeEach(() => { dialogHarness.windows.length = 0; });

it('displays full escaped content in a scrollable sandboxed native modal and accepts only its private Allow navigation', async () => {
  const parent = {} as never;
  const pending = confirmSuspiciousNativeRequest(parent, {
    title: 'Suspicious CEO review',risk:'secrets',identity:'provider-call-1234',
    completeText:'tool: exec_command\nargs: <script>never run</script>\n' + 'line of context\n'.repeat(30),
    allowLabel:'Allow once',denyLabel:'Deny'
  });
  await vi.waitFor(() => expect(dialogHarness.windows).toHaveLength(1));
  const win = dialogHarness.windows[0]!;
  expect(win.options).toMatchObject({parent,modal:true,webPreferences:{
    nodeIntegration:false,contextIsolation:true,sandbox:true
  }});
  await vi.waitFor(() => expect(win.shown).toBe(true));
  const html = decodeURIComponent(win.url.slice(win.url.indexOf(',') + 1));
  expect(html).toContain('overflow:auto');
  expect(html).toContain('!event.isTrusted');
  expect(html).toContain('provider-call-1234');
  expect(html).toContain('&lt;script&gt;never run&lt;/script&gt;');
  expect(html).not.toContain('args: <script>never run</script>');
  const stop = vi.fn();
  win.navigations['will-navigate']({preventDefault:stop},'https://other.invalid/');
  expect(stop).toHaveBeenCalledTimes(1);
  expect(win.destroyed).toBe(false);
  win.navigations['will-navigate']({preventDefault:stop},'chatmarks-native-ceo://allow/');
  await expect(pending).resolves.toBe('allow');
  expect(win.destroyed).toBe(true);
});

it('treats closing without a native decision as Deny', async () => {
  const pending=confirmSuspiciousNativeRequest({} as never,{
    title:'Review',risk:'risk',identity:'provider-call-2',completeText:'full request',allowLabel:'Allow',denyLabel:'Deny'
  });
  await vi.waitFor(() => expect(dialogHarness.windows).toHaveLength(1));
  dialogHarness.windows[0]!.close();
  await expect(pending).resolves.toBe('deny');
});

it('keeps the full native reading dialog open for 180 seconds before expiring', async () => {
  vi.useFakeTimers();
  try {
    const pending = confirmSuspiciousNativeRequest({} as never, {
      title: 'Review', risk: 'risk', identity: 'provider-call-expired',
      completeText: 'full request', allowLabel: 'Allow', denyLabel: 'Deny'
    });
    expect(dialogHarness.windows).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(179_999);
    expect(dialogHarness.windows[0]!.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe('expired');
    expect(dialogHarness.windows[0]!.destroyed).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
