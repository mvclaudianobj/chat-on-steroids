// Isolated Electron layout check of the actual approval notice CSS; no ChatGPT session or IPC.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const output = path.join(root, '.tmp', 'approval-notice-badge');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const css = pathToFileURL(path.join(root, 'src/renderer/styles.css')).href;
  const fixture = path.join(output, 'fixture.html');
  fs.writeFileSync(fixture, `<!doctype html><html lang="en" data-theme="dark"><head>
    <meta charset="utf-8"><link rel="stylesheet" href="${css}">
    <style>html,body{margin:0;padding:0}body{width:100%}</style>
    </head><body><div class="notice approval-notice" id="approvalNotice" role="status">
    <i class="ico i-lock" aria-hidden="true"></i><span class="approval-notice-badge">1</span>
    <span class="approval-notice-text">A chat waits for your approval</span>
    <button type="button" class="btn btn-quiet">Open</button></div></body></html>`);

  const win = new BrowserWindow({ show: false, width: 540, height: 180,
    webPreferences: { sandbox: true, offscreen: true, backgroundThrottling: false } });
  try {
    await win.loadFile(fixture);
    const heights = {};
    for (const theme of ['light', 'dark']) {
      for (const count of ['1', '12', '99+']) {
        const state = await win.webContents.executeJavaScript(`(() => {
          const root = document.documentElement;
          root.dataset.theme = ${JSON.stringify(theme)};
          const badge = document.querySelector('.approval-notice-badge');
          const text = document.querySelector('.approval-notice-text');
          const button = document.querySelector('#approvalNotice .btn');
          const notice = document.getElementById('approvalNotice');
          badge.textContent = ${JSON.stringify(count)};
          text.textContent = ${JSON.stringify(count === '1' ? 'A chat waits for your approval' : `${count} approvals waiting`)};
          const b = badge.getBoundingClientRect(), t = text.getBoundingClientRect();
          const a = button.getBoundingClientRect(), n = notice.getBoundingClientRect();
          const cs = getComputedStyle(badge), ts = getComputedStyle(text);
          return { theme: root.dataset.theme, count: badge.textContent,
            badgeWidth: b.width, badgeHeight: b.height, noticeHeight: n.height,
            badgeFlex: [cs.flexGrow, cs.flexShrink], textGrow: ts.flexGrow, textMin: ts.minWidth,
            badgeFits: b.left >= n.left && b.right <= t.left - 7,
            textFits: t.width > 80 && t.right <= a.left - 7 && text.scrollWidth <= text.clientWidth + 1,
            buttonFits: a.right <= n.right + 1, noWrapBadge: cs.whiteSpace === 'nowrap',
            singleLineText: t.height < 24, background: getComputedStyle(notice).backgroundColor };
        })()`);
        assert.equal(state.theme, theme);
        assert.equal(state.count, count);
        assert.deepEqual(state.badgeFlex, ['0', '0'], `${theme}/${count}: badge must not grow`);
        assert.equal(state.textGrow, '1', `${theme}/${count}: message owns remaining width`);
        assert.equal(state.textMin, '0px', `${theme}/${count}: message may shrink`);
        assert.equal(state.noWrapBadge, true, `${theme}/${count}: no wrapped count`);
        assert.equal(state.badgeFits && state.textFits && state.buttonFits && state.singleLineText, true,
          `${theme}/${count}: notice content clipped: ${JSON.stringify(state)}`);
        assert(state.badgeWidth >= 12 && state.badgeWidth <= 38,
          `${theme}/${count}: badge too wide: ${state.badgeWidth}`);
        assert.equal(state.badgeHeight, 18, `${theme}/${count}: count must retain normal height`);
        heights[theme] ??= state.noticeHeight;
        assert.equal(state.noticeHeight, heights[theme], `${theme}/${count}: notice row grew`);
        await win.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        fs.writeFileSync(path.join(output, `${theme}-${count.replace('+', 'plus')}.png`),
          (await win.webContents.capturePage()).toPNG());
      }
    }
    console.log('PASS approval notice: counts 1/12/99+, light/dark, 6 layout and image captures; compact badge and unchanged row height');
  } finally {
    win.destroy();
  }
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
