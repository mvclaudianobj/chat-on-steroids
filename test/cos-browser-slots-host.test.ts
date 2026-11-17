import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { cosPartitionForSlot, cosToolbarPartitionForSlot } from '../src/main/cos-browser/slot-partitions.js';
import { API_CHANNEL } from '../src/main/cos-browser/extension-worker.js';
import { logInfo, logWarn } from '../src/main/logger.js';

const electron = vi.hoisted(() => {
  const sessions = new Map<string, {
    partition: string;
    extensions: { loadExtension: ReturnType<typeof vi.fn>; removeExtension: ReturnType<typeof vi.fn> };
    cookies: { get: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
    webRequest: {
      onBeforeRequest: ReturnType<typeof vi.fn>; onBeforeRedirect: ReturnType<typeof vi.fn>;
      onHeadersReceived: ReturnType<typeof vi.fn>; onCompleted: ReturnType<typeof vi.fn>;
      onErrorOccurred: ReturnType<typeof vi.fn>
    };
    serviceWorkers: {
      on: ReturnType<typeof vi.fn>; getAllRunning: () => Record<number, unknown>;
      getWorkerFromVersionID: ReturnType<typeof vi.fn>; startWorkerForScope: ReturnType<typeof vi.fn>
    };
    setUserAgent: ReturnType<typeof vi.fn>; setPermissionRequestHandler: ReturnType<typeof vi.fn>;
    setPermissionCheckHandler: ReturnType<typeof vi.fn>; registerPreloadScript: ReturnType<typeof vi.fn>;
  }>();
  const fromPartition = vi.fn((partition: string) => {
    let ses = sessions.get(partition);
    if (!ses) {
      ses = {
        partition,
        extensions: {
          loadExtension: vi.fn(async () => ({ id: 'companion-extension', version: '1.0' })),
          removeExtension: vi.fn()
        },
        cookies: { get: vi.fn(async () => []), on: vi.fn() },
        webRequest: {
          onBeforeRequest: vi.fn(), onBeforeRedirect: vi.fn(), onHeadersReceived: vi.fn(),
          onCompleted: vi.fn(), onErrorOccurred: vi.fn()
        },
        serviceWorkers: {
          on: vi.fn(), getAllRunning: () => ({}), getWorkerFromVersionID: vi.fn(),
          startWorkerForScope: vi.fn(async () => ({}))
        },
        setUserAgent: vi.fn(), setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
        registerPreloadScript: vi.fn()
      };
      sessions.set(partition, ses);
    }
    return ses;
  });
  return { sessions, fromPartition, windowsCreated: 0 };
});
vi.mock('electron', () => ({
  session: { fromPartition: electron.fromPartition },
  app: { userAgentFallback: 'Mozilla/5.0 Chrome/130.0', once: vi.fn() },
  BaseWindow: class { constructor() { electron.windowsCreated++; } }, BrowserWindow: class {}, WebContentsView: class {},
  nativeImage: {}, shell: {}
}));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ ui: { chatBrowser: 'cos' } }) }));
vi.mock('../src/main/extension-path.js', () => ({ extensionDir: () => '/synthetic/companion' }));
vi.mock('../src/main/bridge-instance.js', () => ({ bridgeInstance: async () => '0123456789abcdef0123456789abcdef' }));
vi.mock('../src/main/logger.js', () => ({ logInfo: vi.fn(), logWarn: vi.fn() }));
vi.mock('../src/main/linux-secret-service.js', () => ({ readUnlockedSafeStorageItems: vi.fn(async () => []) }));
vi.mock('../src/main/cos-browser/chrome-api.js', () => ({
  callChromeApi: vi.fn(async (_control: unknown, name: string) => ({ ok: true, value: name }))
}));
vi.mock('../src/main/main-texts.js', () => ({ mainText: (value: string) => value }));
vi.mock('../src/main/browser.js', () => ({
  EXTERNAL_BROWSER_LABELS: {}, installedSignInBrowsers: () => [], openBrowserSignIn: vi.fn()
}));
vi.mock('../src/main/cos-browser/sign-in-transfer.js', () => ({
  cosSignInTransfer: { onChange: vi.fn(), cancel: vi.fn() },
  SignInTransferError: class extends Error {}
}));

const { CosBrowser } = await import('../src/main/cos-browser/host.js');
const { callChromeApi } = await import('../src/main/cos-browser/chrome-api.js');
const { resetEmbeddedSlotBindingsForTests, embeddedBrowserBindingMatches, nativeEmbeddedSlotBinding,
  nativeEmbeddedSlotClaimProof } =
  await import('../src/main/cos-browser/slot-connection.js');
const assets = (slot: 1 | 2 | 3) => ({
  slot, preloadDir: '/synthetic/preload', rendererDir: '/synthetic/renderer',
  rendererUrl: () => null
});
beforeEach(() => {
  electron.sessions.clear(); electron.fromPartition.mockClear(); electron.windowsCreated = 0; resetEmbeddedSlotBindingsForTests();
  vi.mocked(logInfo).mockClear(); vi.mocked(logWarn).mockClear();
});

/** Simulate the only real entry: IPC registered on a worker of this Electron partition. */
function workerFor(slot: 1 | 2 | 3, versionId: number) {
  const ses = electron.sessions.get(cosPartitionForSlot(slot))!;
  const listeners = new Map<string, (event: unknown, name: string, args: unknown[]) => Promise<unknown>>();
  const worker = {
    scope: 'chrome-extension://companion-extension/', isDestroyed: () => false,
    send: vi.fn(), startTask: () => ({ end: vi.fn() }),
    ipc: {
      handle: (channel: string, handler: (event: unknown, name: string, args: unknown[]) => Promise<unknown>) => listeners.set(channel, handler),
      removeHandler: (channel: string) => listeners.delete(channel)
    }
  };
  const previous = ses.serviceWorkers.getWorkerFromVersionID.getMockImplementation() as ((id: number) => unknown) | undefined;
  ses.serviceWorkers.getWorkerFromVersionID.mockImplementation((id: number) =>
    id === versionId ? worker : previous?.(id));
  const changed = ses.serviceWorkers.on.mock.calls.find(([name]) => name === 'running-status-changed')?.[1];
  expect(changed).toBeTypeOf('function');
  changed({ versionId, runningStatus: 'running' });
  const call = (name: string, args: unknown[]) => listeners.get(API_CHANNEL)!({
    type: 'service-worker', versionId, serviceWorker: worker, session: ses
  }, name, args);
  return { bind: (id: string) => call('app.slotBinding', [id]), call, sent: worker.send };
}

describe('per-slot embedded Chromium hosts', () => {
  it('keeps slot 1 exact legacy storage; slot 2/3 partition names never collide', () => {
    expect(cosPartitionForSlot(1)).toBe('persist:cos-browser');
    expect(cosPartitionForSlot(2)).toBe('persist:cos-browser-slot-2');
    expect(cosPartitionForSlot(3)).toBe('persist:cos-browser-slot-3');
    expect(new Set([1, 2, 3].map(slot => cosPartitionForSlot(slot as 1 | 2 | 3))).size).toBe(3);
    expect(new Set([1, 2, 3].map(slot => cosToolbarPartitionForSlot(slot as 1 | 2 | 3))).size).toBe(3);
  });
  it.each([2, 3] as const)('keeps OAuth popups as real child windows in Slot %s storage', slot => {
    const host = new CosBrowser(assets(slot)) as any;
    const ses = electron.fromPartition(cosPartitionForSlot(slot))!;
    host.ses = ses;
    const contents = new EventEmitter() as any;
    contents.id = 77;
    contents.debugger = new EventEmitter();
    contents.setWindowOpenHandler = vi.fn();
    host.wire(contents);
    const handler = contents.setWindowOpenHandler.mock.calls[0]![0] as (details: { url: string }) => unknown;
    const popup = handler({ url: 'https://accounts.google.com/o/oauth2/v2/auth' }) as any;
    expect(popup.action).toBe('allow');
    expect(popup.overrideBrowserWindowOptions.webPreferences.session).toBe(ses);
    expect(popup.overrideBrowserWindowOptions.webPreferences.sandbox).toBe(true);
    expect(handler({ url: 'https://evil.example.test/login' })).toEqual({ action: 'deny' });
    expect(electron.fromPartition).not.toHaveBeenCalledWith(cosPartitionForSlot(1));
  });
  it.each([2, 3] as const)('keeps an OAuth child popup in Slot %s and restricts its follow-up popups', slot => {
    const host = new CosBrowser(assets(slot)) as any;
    const ses = electron.fromPartition(cosPartitionForSlot(slot))!;
    host.ses = ses;
    const opener = new EventEmitter() as any;
    opener.id = 80;
    opener.debugger = new EventEmitter();
    opener.setWindowOpenHandler = vi.fn();
    host.wire(opener);
    const child = new EventEmitter() as any;
    child.webContents = new EventEmitter();
    child.webContents.setWindowOpenHandler = vi.fn();
    opener.emit('did-create-window', child);
    const handler = child.webContents.setWindowOpenHandler.mock.calls[0]![0] as (details: { url: string }) => any;
    const nested = handler({ url: 'https://auth.openai.com/u/signup/identifier' });
    expect(nested).toMatchObject({ action: 'allow', overrideBrowserWindowOptions: { webPreferences: { session: ses, sandbox: true } } });
    for (const url of [
      'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/',
      'https://arkoselabs.com/fc/gt2/public_key/',
      'https://client-api.arkoselabs.com/fc/gt2/public_key/'
    ]) expect(handler({ url })).toMatchObject({ action: 'allow', overrideBrowserWindowOptions: {
      webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true }
    } });
    expect(handler({ url: 'https://untrusted.example.test/' })).toEqual({ action: 'deny' });
    expect(handler({ url: 'http://challenges.cloudflare.com/challenge' })).toEqual({ action: 'deny' });
    expect(handler({ url: 'https://notarkoselabs.com/fc/gt2/' })).toEqual({ action: 'deny' });
    expect(handler({ url: 'https://challenge.cloudflare.com/turnstile/' })).toEqual({ action: 'deny' });
    const navigation = vi.fn();
    child.webContents.emit('will-navigate', { preventDefault: navigation }, 'https://untrusted.example.test/');
    expect(navigation).toHaveBeenCalledOnce();
    const redirect = vi.fn();
    child.webContents.emit('will-redirect', { preventDefault: redirect }, 'https://untrusted.example.test/');
    expect(redirect).toHaveBeenCalledOnce();
    for (const url of [
      'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/',
      'https://arkoselabs.com/fc/gt2/public_key/',
      'https://client-api.arkoselabs.com/fc/gt2/public_key/'
    ]) {
      const allowedRedirect = vi.fn();
      child.webContents.emit('will-redirect', { preventDefault: allowedRedirect }, url);
      expect(allowedRedirect).not.toHaveBeenCalled();
    }
    const grandchild = new EventEmitter() as any;
    grandchild.webContents = new EventEmitter();
    grandchild.webContents.setWindowOpenHandler = vi.fn();
    child.webContents.emit('did-create-window', grandchild);
    expect(grandchild.webContents.setWindowOpenHandler).toHaveBeenCalledOnce();
    const grandchildHandler = grandchild.webContents.setWindowOpenHandler.mock.calls[0]![0] as (details: { url: string }) => any;
    expect(grandchildHandler({ url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/' }))
      .toMatchObject({ action: 'allow', overrideBrowserWindowOptions: { webPreferences: { session: ses, sandbox: true } } });
    expect(grandchildHandler({ url: 'https://evil.example.test/' })).toEqual({ action: 'deny' });
  });
  it('never enables challenge popups in the legacy Slot 1 host', () => {
    const host = new CosBrowser(assets(1)) as any;
    const ses = electron.fromPartition(cosPartitionForSlot(1));
    host.ses = ses;
    host.configure(ses);
    expect(ses.webRequest.onBeforeRequest).not.toHaveBeenCalled();
    expect(ses.webRequest.onBeforeRedirect).not.toHaveBeenCalled();
    expect(ses.webRequest.onCompleted).not.toHaveBeenCalled();
    expect(ses.webRequest.onErrorOccurred).not.toHaveBeenCalled();
    expect(ses.setUserAgent).toHaveBeenCalledOnce();
    const requestPermission = ses.setPermissionRequestHandler.mock.calls[0]![0] as Function;
    const requestResult: boolean[] = [];
    requestPermission({ id: 78 }, 'storage-access', (allowed: boolean) => requestResult.push(allowed),
      { requestingUrl: 'https://auth.openai.com/u/signup', isMainFrame: false });
    expect(requestResult).toEqual([false]);
    expect(logInfo).not.toHaveBeenCalled();
    expect(logWarn).not.toHaveBeenCalled();
    const contents = new EventEmitter() as any;
    contents.id = 78;
    contents.debugger = new EventEmitter();
    contents.setWindowOpenHandler = vi.fn();
    host.wireAuthPopup(contents);
    const handler = contents.setWindowOpenHandler.mock.calls[0]![0] as (details: { url: string }) => unknown;
    expect(handler({ url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/' })).toEqual({ action: 'deny' });
    expect(handler({ url: 'https://client-api.arkoselabs.com/fc/gt2/' })).toEqual({ action: 'deny' });
  });
  it('does not launch extra hosts before owner consent, and loads one worker/extension per session', async () => {
    const two = new CosBrowser(assets(2));
    const three = new CosBrowser(assets(3));
    await expect(two.start()).rejects.toThrow(/confirmation/);
    await expect(three.start()).rejects.toThrow(/confirmation/);
    expect(electron.fromPartition).not.toHaveBeenCalled();
    two.activateByOwner();
    await two.start();
    expect(two.running()).toBe(true);
    expect(three.running()).toBe(false);
    three.activateByOwner();
    await three.start();
    const ses2 = electron.sessions.get(cosPartitionForSlot(2))!;
    const ses3 = electron.sessions.get(cosPartitionForSlot(3))!;
    expect(ses2).not.toBe(ses3);
    expect(ses2.extensions.loadExtension).toHaveBeenCalledOnce();
    expect(ses3.extensions.loadExtension).toHaveBeenCalledOnce();
    expect(ses2.registerPreloadScript).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      type: 'service-worker', filePath: expect.stringContaining('cos-browser-worker.js')
    }));
    for (const ses of [ses2, ses3]) {
      expect(ses.webRequest.onBeforeRequest).toHaveBeenCalledWith({ urls: ['<all_urls>'] }, expect.any(Function));
      expect(ses.webRequest.onBeforeRedirect).toHaveBeenCalledWith({ urls: ['<all_urls>'] }, expect.any(Function));
      expect(ses.webRequest.onCompleted).toHaveBeenCalledWith({ urls: ['<all_urls>'] }, expect.any(Function));
      expect(ses.webRequest.onErrorOccurred).toHaveBeenCalledWith({ urls: ['<all_urls>'] }, expect.any(Function));
      const requestPermission = ses.setPermissionRequestHandler.mock.calls[0]![0] as Function;
      const requestResult: boolean[] = [];
      requestPermission({ id: 44 }, 'storage-access', (allowed: boolean) => requestResult.push(allowed),
        { requestingUrl: 'https://auth.openai.com/u/signup', isMainFrame: false });
      expect(requestResult).toEqual([false]);
      const checkPermission = ses.setPermissionCheckHandler.mock.calls[0]![0] as Function;
      expect(checkPermission({ id: 44 }, 'top-level-storage-access', 'https://auth.openai.com',
        { requestingUrl: 'https://auth.openai.com/u/signup', isMainFrame: true })).toBe(false);
      expect(ses.setUserAgent).toHaveBeenCalledOnce();
    }
    expect(ses3.registerPreloadScript).toHaveBeenCalledOnce();
    // New native account verification may inspect cookie NAMES in each
    // explicitly activated Electron partition, never values or Slot 1 storage.
    expect(ses2.cookies.get).toHaveBeenCalledExactlyOnceWith({ url: 'https://chatgpt.com/' });
    expect(ses3.cookies.get).toHaveBeenCalledExactlyOnceWith({ url: 'https://chatgpt.com/' });
    expect(ses2.cookies.on).toHaveBeenCalledWith('changed', expect.any(Function));
    expect(ses3.cookies.on).toHaveBeenCalledWith('changed', expect.any(Function));
    expect(electron.fromPartition).not.toHaveBeenCalledWith(cosPartitionForSlot(1));
    two.stop();
    expect(two.running()).toBe(false);
    expect(three.running()).toBe(true);
    expect(ses2.extensions.removeExtension).toHaveBeenCalledOnce();
    expect(ses3.extensions.removeExtension).not.toHaveBeenCalled();
    await expect(two.start()).rejects.toThrow(/confirmation/);
    three.stop();
  });
  it('fences a Slot 2 boot stopped while the extension is still loading before any browser window can be created', async () => {
    let finishLoad!: (extension: { id: string; version: string }) => void;
    const loading = new Promise<{ id: string; version: string }>(resolve => { finishLoad = resolve; });
    const two = new CosBrowser(assets(2));
    const ses = electron.fromPartition(cosPartitionForSlot(2));
    ses.extensions.loadExtension.mockReturnValueOnce(loading);
    two.activateByOwner();
    const opening = two.show();
    await vi.waitFor(() => expect(ses.extensions.loadExtension).toHaveBeenCalledOnce());
    two.stop();
    finishLoad({ id: 'companion-extension', version: '1.0' });
    await expect(opening).rejects.toThrow(/cancelled during shutdown/i);
    expect(ses.extensions.removeExtension).toHaveBeenCalledExactlyOnceWith('companion-extension');
    expect(electron.windowsCreated).toBe(0);
    expect(two.running()).toBe(false);
  });
  it.each([2, 3] as const)('records redacted request, redirect, response and permission diagnostics in Slot %s', slot => {
    const host = new CosBrowser(assets(slot)) as any;
    const ses = electron.fromPartition(cosPartitionForSlot(slot));
    host.configure(ses);

    const requestUrl = 'https://user:password@auth.openai.com/private/path?code=secret-query#secret-fragment';
    const frameUrl = 'https://accounts.google.com/frame/private?token=frame-secret';
    const onBeforeRequest = ses.webRequest.onBeforeRequest.mock.calls[0]![1] as Function;
    const continueRequest = vi.fn();
    onBeforeRequest({
      id: 41, url: requestUrl, method: 'POST', resourceType: 'subFrame',
      frame: { url: frameUrl }, webContentsId: 88, uploadData: [{ bytes: Buffer.from('form-secret') }]
    }, continueRequest);
    expect(continueRequest).toHaveBeenCalledExactlyOnceWith({});

    const onBeforeRedirect = ses.webRequest.onBeforeRedirect.mock.calls[0]![1] as Function;
    onBeforeRedirect({
      id: 41, url: requestUrl, redirectURL: 'https://challenges.cloudflare.com/challenge?ticket=redirect-secret#fragment',
      method: 'GET', resourceType: 'subFrame', frame: { url: frameUrl }, webContentsId: 88, statusCode: 302
    });

    const onCompleted = ses.webRequest.onCompleted.mock.calls[0]![1] as Function;
    onCompleted({
      id: 41, url: requestUrl, method: 'GET', resourceType: 'subFrame', frame: { url: frameUrl },
      webContentsId: 88, statusCode: 200, fromCache: false
    });
    const onErrorOccurred = ses.webRequest.onErrorOccurred.mock.calls[0]![1] as Function;
    onErrorOccurred({
      id: 42, url: 'https://auth.openai.com/api/private?token=error-secret', method: 'POST',
      resourceType: 'xhr', frame: null, webContentsId: 88, error: 'net::ERR_BLOCKED_BY_CLIENT'
    });

    const requestPermission = ses.setPermissionRequestHandler.mock.calls[0]![0] as Function;
    const requestResult: boolean[] = [];
    requestPermission({ id: 88 }, 'storage-access', (allowed: boolean) => requestResult.push(allowed),
      { requestingUrl: requestUrl, isMainFrame: false });
    expect(requestResult).toEqual([false]);
    const checkPermission = ses.setPermissionCheckHandler.mock.calls[0]![0] as Function;
    expect(checkPermission({ id: 88 }, 'top-level-storage-access', 'https://user:password@auth.openai.com/path?secret=origin-secret',
      { requestingUrl: requestUrl, isMainFrame: true })).toBe(false);

    const info = vi.mocked(logInfo).mock.calls.map(([message]) => String(message)).join('\n');
    const warnings = vi.mocked(logWarn).mock.calls.map(([message]) => String(message)).join('\n');
    expect(info).toContain(`slot ${slot} request type=subFrame host=auth.openai.com`);
    expect(info).toContain(`slot ${slot} redirect type=subFrame status=302 from=auth.openai.com to=challenges.cloudflare.com`);
    expect(info).toContain(`slot ${slot} response type=subFrame status=200 host=auth.openai.com`);
    expect(warnings).toContain(`slot ${slot} request error type=xhr host=auth.openai.com reason=net::ERR_BLOCKED_BY_CLIENT`);
    expect(warnings).toContain(`slot ${slot} permission denied type=storage-access host=auth.openai.com reason=not-allowed`);
    expect(warnings).toContain(`slot ${slot} permission check denied type=top-level-storage-access host=auth.openai.com reason=not-allowed`);
    for (const secret of [
      'password', '/private/path', 'secret-query', 'secret-fragment', 'frame-secret', 'form-secret',
      'redirect-secret', 'error-secret', 'origin-secret'
    ]) {
      expect(info).not.toContain(secret);
      expect(warnings).not.toContain(secret);
    }

    const workerStatus = ses.serviceWorkers.on.mock.calls.find(([event]) => event === 'running-status-changed')?.[1] as Function;
    workerStatus({ versionId: 7, runningStatus: 'running' });
    expect(logInfo).toHaveBeenCalledWith(`cos browser: slot ${slot} request type=service-worker status=running`);
  });
  it('binds the first Slot 2 worker when its running event precedes creation of the native IPC link', async () => {
    const two = new CosBrowser(assets(2));
    two.activateByOwner();
    const ses = electron.fromPartition(cosPartitionForSlot(2))!;
    let native: ReturnType<typeof workerFor> | null = null;
    ses.extensions.loadExtension.mockImplementationOnce(async () => {
      // Electron may start the extension before loadExtension() resolves and
      // before the host can create ExtensionWorkerLink. The registry is still
      // empty here, so only the queued lifecycle event can attach the worker.
      native = workerFor(2, 77);
      return { id: 'companion-extension', version: '1.0' };
    });

    await two.start();
    const id = 'f'.repeat(32);
    expect(native).not.toBeNull();
    const bound = await native!.bind(id) as { ok: boolean; value: string | null };
    expect(bound.ok).toBe(true);
    expect(bound.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(nativeEmbeddedSlotBinding(2, id)).toMatchObject({ slot: 2, browserId: id, bindingEpoch: 1 });
    expect(nativeEmbeddedSlotClaimProof(2, id)).toBe(bound.value);

    const info = vi.mocked(logInfo).mock.calls.map(([message]) => String(message)).join('\n');
    const warnings = vi.mocked(logWarn).mock.calls.map(([message]) => String(message)).join('\n');
    expect(info).toContain('service-worker status queued until native IPC link is ready');
    expect(info).toContain('app.slotBinding accepted mode=bind worker-version=77 incarnation=1 proof=issued');
    expect(warnings).not.toContain('app.slotBinding');
    expect(info).not.toContain(id);
    expect(info).not.toContain(bound.value);
    expect(warnings).not.toContain(id);
    expect(warnings).not.toContain(bound.value);
    two.stop();
  });

  it('accepts browserId only from the owning worker; stopping one slot revokes only that identity', async () => {
    const two = new CosBrowser(assets(2));
    const three = new CosBrowser(assets(3));
    two.activateByOwner();
    three.activateByOwner();
    await two.start();
    await three.start();
    const id2 = 'a'.repeat(32), id3 = 'b'.repeat(32);
    const native2 = workerFor(2, 11), native3 = workerFor(3, 12);
    expect(await native2.bind(id2)).toEqual({ ok: true, value: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(embeddedBrowserBindingMatches(2, id2)).toBe(true);
    expect(embeddedBrowserBindingMatches(3, id2)).toBe(false);
    expect(await native3.bind(id2)).toEqual({ ok: true, value: null });
    const refusal = vi.mocked(logWarn).mock.calls.map(([message]) => String(message)).join('\n');
    expect(refusal).toContain('slot 3 app.slotBinding refused reason=browser-id-owned-by-another-slot mode=bind worker-version=12');
    expect(refusal).not.toContain(id2);
    expect(await native3.bind(id3)).toEqual({ ok: true, value: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(await native2.bind(id3)).toEqual({ ok: true, value: null });
    two.stop();
    expect(embeddedBrowserBindingMatches(2, id2)).toBe(false);
    expect(embeddedBrowserBindingMatches(3, id3)).toBe(true);
    three.stop();
  });
  it('rebinds Slot 1 after a new native worker generation and refuses the old worker and cross-slot takeover', async () => {
    const one = new CosBrowser(assets(1));
    const two = new CosBrowser(assets(2));
    two.activateByOwner();
    await one.start(); await two.start();
    const oldId = 'a'.repeat(32), newId = 'b'.repeat(32), foreign = 'c'.repeat(32);
    const oldWorker = workerFor(1, 41);
    expect(await oldWorker.bind(oldId)).toEqual({ ok: true, value: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    const before = nativeEmbeddedSlotBinding(1, oldId)!;
    expect(await (one as any).answer('app.slotBinding', [newId])).toEqual({ ok: true, value: false });
    // A different HTTP browserId or a second call from the old worker is not a rebind.
    expect(await oldWorker.bind(newId)).toEqual({ ok: true, value: null });
    const newWorker = workerFor(1, 42);
    expect(await newWorker.bind(newId)).toEqual({ ok: true, value: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(nativeEmbeddedSlotBinding(1, oldId)).toBeNull();
    expect(nativeEmbeddedSlotBinding(1, newId)).toMatchObject({ bindingEpoch: before.bindingEpoch + 1 });
    expect(nativeEmbeddedSlotBinding(1, newId)!.bindingId).not.toBe(before.bindingId);
    expect(await oldWorker.bind(oldId)).toEqual({ ok: true, value: false });
    expect(await newWorker.bind(oldId)).toEqual({ ok: true, value: null });
    const otherWorker = workerFor(2, 50);
    expect(await otherWorker.bind(newId)).toEqual({ ok: true, value: null });
    expect(await otherWorker.bind(foreign)).toEqual({ ok: true, value: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    one.stop(); two.stop();
  });
  it('rejects old tab mutations and events with two native generations sharing the same stored browserId', async () => {
    vi.mocked(callChromeApi).mockClear();
    const one = new CosBrowser(assets(1));
    await one.start();
    const id = 'd'.repeat(32);
    const old = workerFor(1, 70);
    const oldBinding = await old.bind(id) as { ok: boolean; value: string };
    expect(oldBinding.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await old.call('tabs.create', [{ url: 'https://chatgpt.com/' }])).toEqual({ ok: true, value: 'tabs.create' });
    const before = nativeEmbeddedSlotBinding(1, id)!;
    const initialEvents = old.sent.mock.calls.length;
    // Electron may replace the ServiceWorkerMain object without allocating a
    // distinct versionId. The worker incarnation must still rotate authority.
    const next = workerFor(1, 70);
    (one as any).link.send('tabs.onCreated', [{ id: 7 }]);
    expect(old.sent.mock.calls.length).toBe(initialEvents);
    expect(next.sent).not.toHaveBeenCalled();
    expect(await old.call('tabs.remove', [7])).toEqual({ ok: false, message: 'Stale embedded extension worker generation.' });
    expect(await old.call('tabs.create', [{ url: 'https://chatgpt.com/' }])).toEqual({ ok: false, message: 'Stale embedded extension worker generation.' });
    const callsBefore = vi.mocked(callChromeApi).mock.calls.length;
    expect(await next.call('tabs.create', [{ url: 'https://chatgpt.com/' }])).toEqual({ ok: false, message: 'Stale embedded extension worker generation.' });
    expect(old.sent.mock.calls.length).toBe(initialEvents);
    const newerBinding = await next.bind(id) as { ok: boolean; value: string };
    expect(newerBinding.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newerBinding.value).not.toBe(oldBinding.value);
    expect(nativeEmbeddedSlotBinding(1, id)!.bindingEpoch).toBe(before.bindingEpoch + 1);
    expect(next.sent).toHaveBeenCalledWith('cos-browser:event', 'tabs.onCreated', [{ id: 7 }]);
    expect(await old.call('tabs.remove', [7])).toEqual({ ok: false, message: 'Stale embedded extension worker generation.' });
    expect(await next.call('tabs.create', [{ url: 'https://chatgpt.com/' }])).toEqual({ ok: true, value: 'tabs.create' });
    expect(await next.call('tabs.remove', [7])).toEqual({ ok: true, value: 'tabs.remove' });
    expect(vi.mocked(callChromeApi).mock.calls.length).toBe(callsBefore + 2);
    one.stop();
  });
  it('revokes a stopping worker immediately and renews its proof after a same-version restart', async () => {
    const one = new CosBrowser(assets(1));
    await one.start();
    const id = 'e'.repeat(32);
    const native = workerFor(1, 90);
    const before = (await native.bind(id) as { value: string }).value;
    expect(before).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const firstEpoch = nativeEmbeddedSlotBinding(1, id)!.bindingEpoch;
    const ses = electron.sessions.get(cosPartitionForSlot(1))!;
    const changed = ses.serviceWorkers.on.mock.calls.find(([name]) => name === 'running-status-changed')?.[1];
    changed({ versionId: 90, runningStatus: 'stopping' });
    expect(await native.bind(id)).toEqual({ ok: true, value: false });
    expect(await native.call('tabs.remove', [1])).toEqual({ ok: false, message: 'Stale embedded extension worker generation.' });
    changed({ versionId: 90, runningStatus: 'running' });
    const after = (await native.bind(id) as { value: string }).value;
    expect(after).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(after).not.toBe(before);
    expect(nativeEmbeddedSlotBinding(1, id)!.bindingEpoch).toBe(firstEpoch + 1);
    one.stop();
  });
});
