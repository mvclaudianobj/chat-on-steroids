import { BrowserWindow } from 'electron';

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * A native, modal Electron window. Its request details are scrollable, unlike
 * a possibly clipped OS message box. All external content is escaped.
 * The sandboxed page cannot call IPC; it can only navigate to one of two
 * private consent destinations after a genuine isTrusted button click.
 */
export async function confirmSuspiciousNativeRequest(parent: BrowserWindow, detail: {
  risk: string; identity: string; completeText: string; title: string;
  allowLabel: string; denyLabel: string;
}): Promise<'allow' | 'deny' | 'expired'> {
  const win = new BrowserWindow({
    parent, modal: true, show: false, width: 780, height: 600,
    minWidth: 560, minHeight: 420,
    autoHideMenuBar: true, minimizable: false, maximizable: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
  });
  win.setMenu(null);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-ceo-consent'; base-uri 'none'; form-action 'none';">
    <title>${escapeHtml(detail.title)}</title>
    <style>
    body{font:14px system-ui,sans-serif;margin:0;padding:22px;color:#eee;background:#17191d;display:flex;flex-direction:column;height:calc(100vh - 44px)}
    h1{font-size:19px;margin:0 0 12px}p{margin:6px 0 12px}
    .risk{color:#ffbe80;font-weight:600}.identity{font:12px monospace;word-break:break-all}
    pre{flex:1;min-height:0;padding:14px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;background:#0d0e11;border:1px solid #555;border-radius:6px;user-select:text}
    .actions{display:flex;justify-content:flex-end;gap:12px;margin-top:12px}
    button{font:inherit;border-radius:6px;padding:10px 18px;cursor:pointer}
    #allow{background:#f2ac73;border:1px solid #fac8a4;color:#17191d;font-weight:700}
    #deny{background:#242830;border:1px solid #888;color:#eee}
    </style></head><body>
    <h1>${escapeHtml(detail.title)}</h1>
    <p class="risk">${escapeHtml(detail.risk)}</p>
    <p class="identity">Exact request / browser card: ${escapeHtml(detail.identity)}</p>
    <pre aria-label="Full native approval request" tabindex="0">${escapeHtml(detail.completeText)}</pre>
    <div class="actions"><button id="deny" type="button">${escapeHtml(detail.denyLabel)}</button>
    <button id="allow" type="button">${escapeHtml(detail.allowLabel)}</button></div>
    <script nonce="ceo-consent">
      for(const [id,choice] of [['deny','deny'],['allow','allow']]) {
        document.getElementById(id).addEventListener('click',event=>{
          if(!event.isTrusted) return;
          location.href='chatmarks-native-ceo://'+choice;
        });
      }
    </script></body></html>`;
  return new Promise<'allow' | 'deny' | 'expired'>(resolve => {
    let settled = false;
    // The CEO may need to read a long request (including shared-data fields).
    // This bounds the native challenge without making ordinary reading time a
    // failed consent. Main revalidates the exact card again after this returns.
    const timeout = setTimeout(() => finish('expired'), 180_000);
    timeout.unref?.();
    const finish = (result: 'allow' | 'deny' | 'expired'): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(result);
      if (!win.isDestroyed()) win.close();
    };
    win.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      // Chromium may normalize a custom-scheme navigation with a trailing slash.
      const target = /^chatmarks-native-ceo:\/\/(allow|deny)\/?$/.exec(url);
      if (target?.[1] === 'allow') finish('allow');
      else if (target?.[1] === 'deny') finish('deny');
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.once('closed', () => finish('deny'));
    void win.loadURL('data:text/html;charset=UTF-8,' + encodeURIComponent(html))
      .then(() => { if (!win.isDestroyed()) win.show(); })
      .catch(() => finish('deny'));
  });
}
