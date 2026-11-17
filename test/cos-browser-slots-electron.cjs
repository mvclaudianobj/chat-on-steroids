/**
 * Standalone Electron runtime isolation probe.
 *
 * Creates NO browser windows, loads NO web page and never touches a real
 * ChatGPT session. userData is a fresh disposable directory. The only cookie
 * is a synthetic fixture on a made-up domain; assertions use counts only and
 * never log names or values.
 *
 * Run: electron --no-sandbox test/cos-browser-slots-electron.cjs
 */
const { app, session, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const http = require('node:http');

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'chatmarks-slot-isolation-'));
const fixtureDir = path.join(temporary, 'synthetic-extension');
fs.mkdirSync(fixtureDir);
fs.writeFileSync(path.join(fixtureDir, 'manifest.json'), JSON.stringify({
  manifest_version: 3, name: 'Synthetic Slot Isolation Probe', version: '1.0',
  background: { service_worker: 'worker.js' }
}));
fs.writeFileSync(path.join(fixtureDir, 'worker.js'), '// Empty synthetic service worker; no API, network or UI.');
app.setPath('userData', temporary);
app.on('will-quit', () => {
  // Clean only our own temporary profile, never the installed app's storage.
  try { fs.rmSync(temporary, { recursive: true, force: true }); } catch {}
});

app.whenReady().then(async () => {
  const legacy = session.fromPartition('persist:cos-browser');
  const slot2 = session.fromPartition('persist:cos-browser-slot-2');
  const slot3 = session.fromPartition('persist:cos-browser-slot-3');
  try {
    assert.notStrictEqual(legacy, slot2);
    assert.notStrictEqual(slot2, slot3);
    assert.notStrictEqual(legacy, slot3);
    const fixture = { url: 'https://slots-fixture.invalid/', name: 'synthetic_partition_probe',
      value: 'synthetic-only', path: '/', expirationDate: Math.floor(Date.now() / 1000) + 60 };
    // Synthetic test data only. The actual ChatGPT cookie store is never read.
    await slot2.cookies.set(fixture);
    const shape = { url: fixture.url, name: fixture.name };
    const seen2 = (await slot2.cookies.get(shape)).length;
    const seen3 = (await slot3.cookies.get(shape)).length;
    const seen1 = (await legacy.cookies.get(shape)).length;
    assert.equal(seen2, 1);
    assert.equal(seen3, 0);
    assert.equal(seen1, 0);
    // Exercise the actual Electron extension loader in each isolated
    // partition with a harmless fixture, NEVER the production companion.
    const ext2 = await slot2.extensions.loadExtension(fixtureDir);
    const ext3 = await slot3.extensions.loadExtension(fixtureDir);
    assert.ok(ext2.id && ext3.id);
    assert.ok(slot2.extensions.getExtension(ext2.id));
    assert.ok(slot3.extensions.getExtension(ext3.id));
    slot2.extensions.removeExtension(ext2.id);
    assert.ok(slot3.extensions.getExtension(ext3.id)); // No cross-session unload.
    slot3.extensions.removeExtension(ext3.id);
    // Exercise Chromium's real popup context, not a mocked handler: window.opener
    // must survive and postMessage must return to the exact opener in the same jar.
    const server = http.createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (request.url === '/popup') response.end('<script>window.opener.postMessage("slot-popup-nonce", location.origin);</script>');
      else response.end('<script>window.__popupResult=null;window.addEventListener("message",e=>{window.__popupResult={nonce:e.data,origin:e.origin,source:e.source===window.__popup}});window.__open=()=>{window.__popup=window.open("/popup","auth-child")};</script>');
    });
    await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const [slotNumber, slotSession] of [[2, slot2], [3, slot3]]) {
        let child = null;
        const parent = new BrowserWindow({ show: false, webPreferences: {
          session: slotSession, sandbox: true, contextIsolation: true, nodeIntegration: false
        } });
        parent.webContents.setWindowOpenHandler(({ url }) => url.startsWith(origin + '/')
          ? { action: 'allow', overrideBrowserWindowOptions: { webPreferences: {
              session: slotSession, sandbox: true, contextIsolation: true, nodeIntegration: false
            } } }
          : { action: 'deny' });
        parent.webContents.on('did-create-window', popup => { child = popup; });
        await parent.loadURL(origin + '/opener');
        await parent.webContents.executeJavaScript('window.__open()');
        const deadline = Date.now() + 5000;
        let received = null;
        while (Date.now() < deadline) {
          if (child && !child.isDestroyed()) {
            received = await parent.webContents.executeJavaScript('window.__popupResult');
            if (received) break;
          }
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.deepEqual(received, { nonce: 'slot-popup-nonce', origin, source: true });
        assert.ok(child && !child.isDestroyed());
        assert.strictEqual(child.webContents.session, slotSession);
        assert.strictEqual(parent.webContents.session, slotSession);
        const name = `synthetic_popup_slot_${slotNumber}`;
        await slotSession.cookies.set({ url: origin, name, value: 'synthetic-only', path: '/' });
        assert.equal((await child.webContents.session.cookies.get({ url: origin, name })).length, 1);
        assert.equal((await legacy.cookies.get({ url: origin, name })).length, 0);
        assert.equal((await (slotNumber === 2 ? slot3 : slot2).cookies.get({ url: origin, name })).length, 0);
        parent.destroy();
      }
    } finally { server.close(); }
    console.log('Electron slot isolation + real popup opener/postMessage PASS (synthetic pages/cookies only)');
    app.exit(0);
  } catch (error) {
    console.error('Electron synthetic partition isolation FAILED:', error?.message ?? String(error));
    app.exit(1);
  }
}).catch(error => {
  console.error('Electron synthetic partition test could not start:', error?.message ?? String(error));
  app.exit(1);
});
