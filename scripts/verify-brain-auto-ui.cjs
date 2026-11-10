// Real Electron rendering smoke for Brain auto-save. All content synthetic; no user profile or network service.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const output = process.env.BRAIN_AUTO_UI_OUTPUT || path.resolve(root, '../.private/reports/brain-auto2-ui');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', path.join(output, 'profile'));
app.disableHardwareAcceleration();
let server, window;
const fixture = `
  import { initBrainUi } from '/brain-ui.ts';
  const memory = {id:'aaaaaaaa-1111-4111-8111-111111111111',content:'Prefiro usar Markdown para documentar os projetos.',title:'Preferência declarada',scope:'global',tags:['auto','preference'],type:'semantic',mode:'long_term',importance:0.8,provenance:{source:'chat',sessionId:'fixture-session',engine:'codex'},createdAt:100,updatedAt:100,contentHash:'a'.repeat(64)};
  let records=[memory];
  const settings={autoCapture:true,autoCaptureAskBefore:false,askBeforeSaving:true,chatgptTools:false,apiChatTools:false,autoInject:false,remoteRecall:false,remoteSync:false,enginesEnabled:false,providers:{}};
  const ok=data=>({ok:true,data});
  window.brainFixture = { settings, saved:()=>records, onSave:null };
  const api={
    brain:async (action,payload)=>{
      if(action==='status')return ok({available:true,count:records.length,bytes:4096});
      if(action==='sources')return ok([]);
      if(action==='settings.get')return ok(settings);
      if(action==='settings.set'){Object.assign(settings,payload);return ok(settings);}
      if(action==='memories.list'||action==='memories.autoList')return ok(records);
      if(action==='pending.list')return ok([]);
      if(action==='memories.autoDelete'){records=records.filter(m=>m.id!==payload.id);return ok(true);}
      if(action==='memories.autoUndo'){records=[memory];return ok(memory);}
      if(action==='memories.update'){records=[{...memory,...payload}];return ok(records[0]);}
      return ok(null);
    },
    onBrainApprovalsChanged:()=>()=>{},
    onBrainAutoSaved:fn=>{window.brainFixture.onSave=fn;return()=>{};}
  };
  document.querySelector('.app').style.display='block';
  const panel=document.querySelector('[data-panel="brain"]');
  panel.style.cssText='display:block!important; position:static!important; visibility:visible!important; opacity:1!important; width:100%!important; height:auto!important; overflow:visible!important;';
  const side=document.querySelector('.sidebar');if(side)side.style.display='none';
  document.querySelector('.app-topbar').style.display='none';
  document.querySelector('#brainSettings').style.cssText='display:block!important;visibility:visible!important;';
  const sheet=document.createElement('style');sheet.textContent='body,.app{overflow:auto!important} .app{display:block!important;max-width:900px!important;margin:auto!important} .brain-memory-row{display:flex;gap:16px;align-items:center}'; document.head.append(sheet);
  window.brainUi=initBrainUi(api);
  window.brainFixtureReady=true;
`;
app.whenReady().then(async()=>{
  const { createServer } = await import('vite');
  server=await createServer({configFile:false,root:path.join(root,'src/renderer'),cacheDir:path.join(output,'vite'),logLevel:'error',server:{host:'127.0.0.1',port:0,hmr:false},plugins:[{name:'brain-auto-fixture',configureServer(vite){vite.middlewares.use('/brain-fixture.html',async(_req,res)=>{
    const original=fs.readFileSync(path.join(root,'src/renderer/index.html'),'utf8');
    const html=original.replace('<script type="module" src="./main.ts"></script>','').replace('</body>',`<script type="module">${fixture}</script></body>`);
    res.setHeader('Content-Type','text/html');res.end(await vite.transformIndexHtml('/brain-fixture.html',html));
  });}}]});
  await server.listen();
  window=new BrowserWindow({show:false,width:1100,height:900,webPreferences:{sandbox:true,offscreen:true,backgroundThrottling:false}});
  await window.loadURL(server.resolvedUrls.local[0]+'brain-fixture.html');
  const js=code=>window.webContents.executeJavaScript(code);
  const wait=async expression=>{for(let i=0;i<160;i++){if(await js(expression))return;await new Promise(resolve=>setTimeout(resolve,60));}throw Error('Timed out: '+expression);};
  await wait('window.brainFixtureReady && document.querySelectorAll("#brainAutoSavedList .brain-memory-row").length===1');
  assert.deepEqual(await js('[document.getElementById("brainAutoCapture").checked,document.getElementById("brainAutoCaptureAskBefore").checked,document.getElementById("brainAskBeforeSave").checked]'),[true,false,true]);
  assert.equal(await js('document.querySelector("#brainAutoSavedList").textContent.includes("Markdown")'),true);
  await js('document.querySelector("#brainAutoSavedList button").click()');
  assert.equal(await js('document.getElementById("brainMemoryContent").value.includes("Markdown")'),true);
  await js('document.getElementById("brainAutoCapture").click()');
  await wait('window.brainFixture.settings.autoCapture===false');
  assert.equal(await js('document.getElementById("brainAutoCapture").checked'),false);
  await js('document.getElementById("brainAutoCapture").click()');
  await wait('window.brainFixture.settings.autoCapture===true');
  await js('document.getElementById("brainAutoSavedList").scrollIntoView()');
  fs.writeFileSync(path.join(output,'brain-auto-saved.png'),(await window.webContents.capturePage()).toPNG());
  await js('document.getElementById("brainOptions").scrollIntoView()');
  fs.writeFileSync(path.join(output,'brain-auto-options.png'),(await window.webContents.capturePage()).toPNG());
  console.log('PASS Electron Brain auto-save: on by default, optional approval off, model approval on, editable list, toggle, screenshots.');
  window.destroy();await server.close();app.exit(0);
}).catch(async error=>{console.error(error);if(window&&!window.isDestroyed())fs.writeFileSync(path.join(output,'failure.png'),(await window.webContents.capturePage()).toPNG());await server?.close();app.exit(1);});
