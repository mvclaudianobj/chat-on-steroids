// Tab churn harness (2.1.50.3): real Electron renderers, synthetic pages, temporary userData. It replays
// 30 tab recoveries over 6 workers (the pattern in the 2.1.50.2 log) under two policies and counts the
// pages, the renderer processes and their memory:
//   before: every recovery opens a new page (createTab as it was)
//   after:  the page pool (src/main/cos-browser/tab-pool.ts): one page per conversation, hard cap, LRU
//   node scripts/perf-tab-churn.cjs   (run with the electron binary)
const { app, BrowserWindow, WebContentsView } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const root = path.resolve(__dirname, '..');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'marks-tabchurn-')));
app.disableHardwareAcceleration();
const pause = ms => new Promise(r => setTimeout(r, ms));
const page = '<html><body><script>window.keep=new Array(1e6).fill(1).map((_,i)=>({i}));for(let i=0;i<3000;i++){const d=document.createElement("div");d.textContent="row "+i;document.body.append(d)}</script></body></html>';
app.whenReady().then(async () => {
  const { transformSync } = require('esbuild');
  const code = transformSync(fs.readFileSync(path.join(root, 'src/main/cos-browser/tab-pool.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code;
  const mod = { exports: {} }; new Function('exports', 'module', code)(mod.exports, mod); const pool = mod.exports;
  const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(page); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); const port = server.address().port;
  const win = new BrowserWindow({ show: false, width: 800, height: 600 });
  const run = async (policy) => {
    const tabs = []; const views = new Map(); let nextId = 1; const MAX = 8;
    for (let n = 0; n < 30; n++) {
      const conv = 'worker-' + (n % 6); const url = `http://127.0.0.1:${port}/c/${conv}`;
      // The page serves any path; the pool reads the ChatGPT form of the URL.
      const poolUrl = `https://chatgpt.com/c/${conv}`;
      let reuse = null, evict = [];
      if (policy === 'after') ({ reuse, evict } = pool.planTabOpen({ url: poolUrl, tabs, max: MAX, evictable: () => true }));
      if (reuse !== null) { tabs.find(t => t.id === reuse).lastAccessed = n; continue; }
      for (const id of evict) { tabs.splice(tabs.findIndex(t => t.id === id), 1); const v = views.get(id); win.contentView.removeChildView(v); v.webContents.close(); views.delete(id); }
      const view = new WebContentsView({ webPreferences: { sandbox: true, backgroundThrottling: false } });
      win.contentView.addChildView(view); view.webContents.loadURL(url);
      const id = nextId++; views.set(id, view); tabs.push({ id, url: poolUrl, lastAccessed: n, active: false });
      await pause(150);
    }
    await pause(2500);
    const metrics = app.getAppMetrics().filter(m => m.type === 'Tab');
    const result = { policy, pages: views.size, renderers: metrics.length, rssMb: Math.round(metrics.reduce((s, m) => s + m.memory.workingSetSize, 0) / 1024) };
    for (const v of views.values()) { win.contentView.removeChildView(v); v.webContents.close(); }
    await pause(1500);
    return result;
  };
  const before = await run('before'); const after = await run('after');
  console.log(JSON.stringify({ before, after }, null, 1));
  server.close(); app.exit(0);
});
