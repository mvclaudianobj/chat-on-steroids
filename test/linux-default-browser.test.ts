import { describe, expect, it, vi } from 'vitest';
import { describeDefaultBrowser, inspectDefaultBrowser } from '../src/main/linux-default-browser.js';

describe('Linux default browser diagnostic', () => {
  it('shows which browser handles HTTPS when both authorities agree', () => {
    expect(describeDefaultBrowser({
      mimeHttps: 'firefox.desktop\n', settings: 'firefox.desktop\n'
    })).toEqual({
      name: 'Linux default browser', status: 'pass', ok: true,
      detail: expect.stringContaining('Both report the same browser')
    });
  });
  it('warns when xdg-mime routes HTTPS to Firefox but xdg-settings says Chrome', () => {
    const result = describeDefaultBrowser({
      mimeHttps: 'firefox.desktop', settings: 'google-chrome.desktop'
    });
    expect(result.status).toBe('fail');
    expect(result.detail).toContain('HTTPS association (xdg-mime): firefox.desktop');
    expect(result.detail).toContain('desktop setting (xdg-settings): google-chrome.desktop');
  });
  it('keeps missing and unsafe command output unknown, without exposing it', () => {
    const result = describeDefaultBrowser({
      mimeHttps: 'firefox.desktop; TOKEN=not-for-display', settings: null
    });
    expect(result.status).toBe('not-run');
    expect(result.detail).not.toContain('TOKEN=');
  });
  it('runs the two read-only XDG queries without changing settings', async () => {
    const invoke = vi.fn(async (file: string) => file === 'xdg-mime' ? 'firefox.desktop' : 'google-chrome.desktop');
    const result = await inspectDefaultBrowser(invoke);
    expect(result.status).toBe('fail');
    expect(invoke.mock.calls.map(([file]) => file)).toEqual(['xdg-mime', 'xdg-settings']);
    expect(invoke).toHaveBeenNthCalledWith(1, 'xdg-mime', ['query', 'default', 'x-scheme-handler/https']);
    expect(invoke).toHaveBeenNthCalledWith(2, 'xdg-settings', ['get', 'default-web-browser']);
  });
});
