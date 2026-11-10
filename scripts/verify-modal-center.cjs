// Isolated Electron visual regression: synthetic approvals, never real authorization.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const output = path.resolve(process.env.COS_UI_OUTPUT || path.join(root, '.tmp/modal-center'));
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
let win;
app.whenReady().then(async () => {
  win = new BrowserWindow({show:false,width:1150,height:760,webPreferences:{sandbox:true,offscreen:true}});
  const shot = async (name) => fs.writeFileSync(path.join(output,name), (await win.webContents.capturePage()).toPNG());
  const css = fs.readFileSync(path.join(root,'src/renderer/styles.css'),'utf8');
  const escape = (v) => v.replace(/<\/style/gi, '<\\/style');
  for (const kind of ['full-access','remote-access']) {
    const caption = kind==='full-access' ? 'Full access permission required' : 'Remote command approvals';
    const buttons = kind==='full-access' ? '<button>Deny</button><button>Allow once</button>' : '<button>Deny</button><button>Allow in this chat</button>';
    for (const state of ['before','after']) {
      const body = state==='before'
        ? `<aside style="position:fixed;top:64px;right:16px;width:530px;padding:20px;background:#262a32;color:white;border:1px solid #777;border-radius:12px"><h2>${caption}</h2><p>Synthetic approval: no permission is granted.</p>${buttons}</aside>`
        : `<dialog class="plugin-dialog decision-modal" id="approval"><h2>${caption}</h2><p>Synthetic approval: no permission is granted.</p>${buttons}</dialog>`;
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<html><style>${escape(css)}</style><style>body{background:#181b22;color:#fff;font:16px sans-serif;padding:24px}button{margin:8px;padding:10px}dialog{color:#fff!important;background:#262a32!important}</style><body><h1>Chat Marks — isolated modal fixture</h1><p>Visual QA, no live permissions.</p>${body}</body></html>`));
      if(state==='after') await win.webContents.executeJavaScript("document.getElementById('approval').showModal()");
      const bounds = await win.webContents.executeJavaScript(`(() => {const r=document.querySelector('${state==='before'?'aside':'dialog'}').getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height,cx:r.x+r.width/2,cy:r.y+r.height/2,vw:innerWidth,vh:innerHeight}})()`);
      if (state==='after') { assert(Math.abs(bounds.cx-bounds.vw/2)<8, JSON.stringify(bounds)); assert(Math.abs(bounds.cy-bounds.vh/2)<8,JSON.stringify(bounds)); }
      await shot(`${kind}-${state}.png`);
      console.log(`${kind} ${state}: ${JSON.stringify(bounds)}`);
    }
  }
  win.destroy();app.quit();
}).catch(error=>{console.error(error);win?.destroy();app.exit(1)});
