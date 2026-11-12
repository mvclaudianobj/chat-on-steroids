/** Linux's two default-browser authorities can disagree. Inspect both without
 * opening a URL, changing preferences or invoking a shell.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Check } from '../shared/types.js';

const runFile = promisify(execFile);
export type BrowserDefaults = { mimeHttps: string | null; settings: string | null };

function desktopId(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  // Never send arbitrary shell/command output into the diagnostic or report.
  return /^[A-Za-z0-9_.-]{1,100}\.desktop$/.test(trimmed) ? trimmed : null;
}

export function describeDefaultBrowser({ mimeHttps, settings }: BrowserDefaults): Check {
  const mime = desktopId(mimeHttps);
  const configured = desktopId(settings);
  const detail = `HTTPS association (xdg-mime): ${mime ?? 'unknown'}; desktop setting (xdg-settings): ${configured ?? 'unknown'}.`;
  if (!mime || !configured) return {
    name: 'Linux default browser', status: 'not-run', ok: null,
    detail: `${detail} Cannot confirm which browser the desktop opens; check the system defaults.`
  };
  if (mime !== configured) return {
    name: 'Linux default browser', status: 'fail', ok: false,
    detail: `${detail} They disagree: HTTPS links may open in the xdg-mime browser while desktop settings show another browser.`
  };
  return {
    name: 'Linux default browser', status: 'pass', ok: true,
    detail: `${detail} Both report the same browser for HTTPS links.`
  };
}

export async function inspectDefaultBrowser(
  invoke: (file: string, args: string[]) => Promise<string | null> = async (file, args) => {
    try {
      const result = await runFile(file, args, { timeout: 2000, maxBuffer: 4096, windowsHide: true });
      return result.stdout;
    } catch { return null; }
  }
): Promise<Check> {
  const [mimeHttps, settings] = await Promise.all([
    invoke('xdg-mime', ['query', 'default', 'x-scheme-handler/https']),
    invoke('xdg-settings', ['get', 'default-web-browser'])
  ]);
  return describeDefaultBrowser({ mimeHttps, settings });
}
