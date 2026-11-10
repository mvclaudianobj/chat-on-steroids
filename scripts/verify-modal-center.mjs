/** Optional real Chromium smoke of native top-layer layout and keyboard behavior.
 * One short-lived headless browser for ALL viewport/theme cases; no production profile,
 * network, app account, remote debugging port exposed outside loopback, or extra tabs per case.
 * Run: node scripts/verify-modal-center.mjs (COS_TEST_CHROMIUM may override the binary). */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const profile = await mkdtemp(path.join(tmpdir(), 'chatmarks-modal-center-'));
const browser = spawn(process.env.COS_TEST_CHROMIUM || '/usr/bin/chromium', [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  '--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
  `--user-data-dir=${profile}`, 'about:blank'
], { stdio: 'ignore' });
let socket;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
try {
  let debuggerInfo;
  for (let attempt = 0; attempt < 80; attempt++) {
    if (browser.exitCode !== null) throw Error(`Chromium quit (${browser.exitCode})`);
    try { debuggerInfo = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n'); break; }
    catch { await sleep(100); }
  }
  if (!debuggerInfo) throw Error('Chromium did not expose its temporary DevTools port');
  const [port, endpoint] = debuggerInfo;
  socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener('message', event => {
    const reply = JSON.parse(event.data);
    if (!reply.id || !pending.has(reply.id)) return;
    const { resolve, reject } = pending.get(reply.id);
    pending.delete(reply.id);
    if (reply.error) reject(Error(`${reply.error.message} (${reply.id})`));
    else resolve(reply.result);
  });
  const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  const page = (await call('Target.createTarget', { url: 'about:blank' })).targetId;
  const session = (await call('Target.attachToTarget', { targetId: page, flatten: true })).sessionId;
  await call('Page.enable', {}, session);
  await call('Runtime.enable', {}, session);
  const fixture = pathToFileURL(path.join(root, 'test/fixtures/modal-center.html')).href;
  await call('Page.navigate', { url: fixture }, session);
  const evaluate = async expression => {
    const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
    if (result.exceptionDetails) throw Error(`Browser evaluation: ${result.exceptionDetails.text}`);
    return result.result.value;
  };
  for (let tries = 0; tries < 30 && !(await evaluate('document.readyState === "complete"')); tries++) await sleep(100);
  assert.equal(await evaluate('document.readyState'), 'complete');
  const ids = ['resume', 'search', 'shortcuts', 'whatsnew', 'plugin', 'settings', 'company', 'tool', 'brain', 'brain-recall', 'file'];
  let checks = 0;
  for (const { width, height } of [{width:1280,height:800},{width:390,height:540}]) {
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, session);
    for (const theme of ['dark', 'light']) {
      await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] }, session);
      for (const id of ids) {
        const result = await evaluate(`(() => {
          document.documentElement.dataset.theme=${JSON.stringify(theme)};
          for(const old of document.querySelectorAll('dialog[open]'))old.close();
          const dialog=document.getElementById(${JSON.stringify(id)});
          dialog.showModal();
          const rect=dialog.getBoundingClientRect();
          const actions=dialog.querySelector('.resume-unfinished-actions');
          const first=dialog.querySelector('.resume-unfinished-row-actions');
          const rows=dialog.querySelector('.resume-unfinished-rows');
          const inside=r=>!r||r.left>=rect.left-1&&r.right<=rect.right+1&&r.top>=rect.top-1&&r.bottom<=rect.bottom+1;
          return { width:innerWidth, height:innerHeight, left:rect.left, right:rect.right,
            top:rect.top, bottom:rect.bottom,
            dx:rect.left+rect.width/2-innerWidth/2, dy:rect.top+rect.height/2-innerHeight/2,
            topLayer:dialog.matches(':modal'), actionsInside:inside(actions?.getBoundingClientRect()),
            firstRowInside:inside(first?.getBoundingClientRect()), scrolls:!rows||rows.scrollHeight>rows.clientHeight+20,
            style:getComputedStyle(dialog).position };
        })()`);
        const label = `${id} ${theme} ${width}x${height}`;
        assert.equal(result.topLayer, true, `${label}: showModal not in top layer`);
        assert.equal(result.style, 'fixed', `${label}: not fixed to viewport`);
        assert.ok(Math.abs(result.dx) <= 3, `${label}: horizontal displacement ${result.dx}`);
        assert.ok(Math.abs(result.dy) <= 3, `${label}: vertical displacement ${result.dy}`);
        assert.ok(result.left >= -1 && result.right <= result.width + 1, `${label}: horizontal clipping`);
        assert.ok(result.top >= -1 && result.bottom <= result.height + 1, `${label}: vertical clipping`);
        assert.equal(result.actionsInside, true, `${label}: Resume all controls invisible`);
        assert.equal(result.firstRowInside, true, `${label}: per-row Resume invisible`);
        assert.equal(result.scrolls, true, `${label}: long list not scrollable`);
        checks++;
      }
    }
  }
  await evaluate(`(() => { for(const old of document.querySelectorAll('dialog[open]'))old.close();
    document.getElementById('resume').showModal();document.getElementById('all').focus();return true; })()`);
  const key = async (value, code, virtualKey) => {
    for (const type of ['keyDown','keyUp']) await call('Input.dispatchKeyEvent', {
      type, key: value, code, windowsVirtualKeyCode:virtualKey, nativeVirtualKeyCode:virtualKey
    }, session);
  };
  await key('Tab','Tab',9);
  assert.equal(await evaluate(`document.getElementById('resume').contains(document.activeElement)`), true,
    'Tab escaped native modal focus trap');
  await key('Escape','Escape',27);
  assert.equal(await evaluate(`document.getElementById('resume').open`), false,
    'Esc failed to close native modal');
  console.log(`Modal layout PASS: ${checks} real Chromium layout/theme/viewport checks + Tab/Esc`);
} finally {
  socket?.close();
  browser.kill('SIGTERM');
  await sleep(300);
  if (browser.exitCode === null) browser.kill('SIGKILL');
  await rm(profile, { recursive:true, force:true, maxRetries:4, retryDelay:100 });
}
