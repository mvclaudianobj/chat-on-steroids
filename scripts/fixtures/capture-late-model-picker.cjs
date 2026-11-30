// Synthetic-only visual atlas for a cold new/temporary ChatGPT composer.
// Usage: electron scripts/fixtures/capture-late-model-picker.cjs /tmp/target-dir
// Never connects to chatgpt.com, uses profile data or opens a local server port.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const output = path.resolve(process.argv[2] || '/tmp/chatmarks-model-picker-atlas');
app.setPath('userData', path.join('/tmp', `chatmarks-late-model-picker-${process.pid}`));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
app.on('window-all-closed', () => undefined); // Keep the fixture process alive between both windows.
app.whenReady().then(async () => {
  fs.mkdirSync(output, { recursive: true });
  const captures = [];
  const win = new BrowserWindow({ show: false, width: 900, height: 720,
    webPreferences: { sandbox: true, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(root, 'test/fixtures/chatgpt-late-model-picker.html'));
    for (const kind of ['new', 'temporary']) {
      await win.webContents.executeJavaScript(`(() => {
        const host = document.querySelector('main');
        host.dataset.chatKind = ${JSON.stringify(kind)};
        host.dataset.pickerHydration = 'pending';
        host.querySelector('[data-testid="composer-intelligence-picker-content"]')?.remove();
        host.querySelector('.status').textContent = 'The editor is ready. The model picker mounts after a delayed page hydration.';
        host.querySelector('h1').textContent = ${JSON.stringify(kind === 'temporary' ? 'Temporary Chat' : 'New Chat')};
      })()`);
      win.showInactive();
      await sleep(100);
      let name = `${kind}-composer-picker-pending-900.png`;
      fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG()); captures.push(name);
      await win.webContents.executeJavaScript(`(() => {
        const host = document.querySelector('main');
        host.dataset.pickerHydration = 'ready';
        host.querySelector('.status').textContent = 'The model picker has mounted. The requested pair can now be checked.';
        const panel = document.createElement('div');
        panel.setAttribute('data-testid', 'composer-intelligence-picker-content');
        panel.setAttribute('role', 'menu');
        panel.textContent = 'Model: future-model   ·   Reasoning: ultra';
        host.querySelector('form').append(panel);
      })()`);
      await sleep(100);
      name = `${kind}-composer-picker-ready-900.png`;
      fs.writeFileSync(path.join(output, name), (await win.webContents.capturePage()).toPNG()); captures.push(name);
    }
  } finally { win.destroy(); }
  const html = `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Atlas do picker tardio</title><style>body{font:15px system-ui;margin:24px;background:#1c1e28;color:#f1f5f9}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(370px,1fr));gap:18px}figure{margin:0;background:#2a2d3b;padding:12px;border-radius:10px}img{width:100%;height:auto}figcaption{margin:8px 0}</style><h1>Chat novo / temporário — fixture do picker tardio</h1><main>${captures.map(file => `<figure><img src="${file}"><figcaption>${file}</figcaption></figure>`).join('')}</main></html>`;
  fs.writeFileSync(path.join(output, 'index.html'), html);
  console.log(`Atlas synthetic picker: ${captures.length} PNGs; ${output}/index.html`);
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
