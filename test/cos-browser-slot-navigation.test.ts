import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const browser = vi.hoisted(() => ({
  config: { ui: { chatBrowser: 'cos' } },
  allows: vi.fn<(contents: unknown, url: string, redirect: boolean) => boolean>()
}));

vi.mock('../src/main/config.js', () => ({ getConfig: () => browser.config }));
vi.mock('../src/main/logger.js', () => ({ logWarn: vi.fn() }));
vi.mock('../src/main/cos-browser/index.js', () => ({
  cosBrowser: { browses: vi.fn(() => false) },
  syncCosBrowser: vi.fn(),
  allowsAdditionalSlotNavigation: browser.allows
}));

describe('additional CoS browser navigation guard', () => {
  beforeEach(() => {
    vi.resetModules();
    browser.config.ui.chatBrowser = 'cos';
    browser.allows.mockReset();
  });

  it('does not prevent will-navigate to the Slot 2 ChatGPT login URL', async () => {
    browser.allows.mockReturnValue(true);
    const selection = await import('../src/main/cos-browser/selection.js');
    await selection.syncCosBrowser();
    const event = { preventDefault: vi.fn() } as any;

    selection.guardAdditionalSlotNavigation(event, {} as any, 'https://chatgpt.com/auth/login', false);

    expect(browser.allows).toHaveBeenCalledWith({}, 'https://chatgpt.com/auth/login', false);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('does not prevent the OpenAI provider callback back to ChatGPT', async () => {
    browser.allows.mockReturnValue(true);
    const selection = await import('../src/main/cos-browser/selection.js');
    await selection.syncCosBrowser();
    const event = { preventDefault: vi.fn() } as any;
    const callback = 'https://chatgpt.com/api/auth/callback/openai?code=synthetic';

    selection.guardAdditionalSlotNavigation(event, {} as any, callback, false);

    expect(browser.allows).toHaveBeenCalledWith({}, callback, false);
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('still prevents a navigation outside the additional slot login allowlist', async () => {
    browser.allows.mockReturnValue(false);
    const selection = await import('../src/main/cos-browser/selection.js');
    await selection.syncCosBrowser();
    const event = { preventDefault: vi.fn() } as any;

    selection.guardAdditionalSlotNavigation(event, {} as any, 'https://example.test/', false);

    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it('prevents subframe navigation even when the destination would otherwise be allowed', async () => {
    browser.allows.mockReturnValue(true);
    const selection = await import('../src/main/cos-browser/selection.js');
    await selection.syncCosBrowser();
    const event = { isMainFrame: false, preventDefault: vi.fn() } as any;

    selection.guardAdditionalSlotNavigation(event, {} as any, 'https://chatgpt.com/anything', true);

    expect(browser.allows).not.toHaveBeenCalled();
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it('registers will-frame-navigate and blocks subframes while allowing a main-frame auth-family URL', async () => {
    browser.allows.mockReturnValue(true);
    const selection = await import('../src/main/cos-browser/selection.js');
    await selection.syncCosBrowser();
    const contents = new EventEmitter() as any;
    selection.guardAdditionalSlotNavigations(contents);

    const subframe = { url: 'https://chatgpt.com/embed', isMainFrame: false, preventDefault: vi.fn() };
    contents.emit('will-frame-navigate', subframe);
    expect(subframe.preventDefault).toHaveBeenCalledOnce();

    const mainFrame = { url: 'https://chatgpt.com/anything', isMainFrame: true, preventDefault: vi.fn() };
    contents.emit('will-frame-navigate', mainFrame);
    expect(browser.allows).toHaveBeenCalledWith(contents, 'https://chatgpt.com/anything', false);
    expect(mainFrame.preventDefault).not.toHaveBeenCalled();
  });
});
