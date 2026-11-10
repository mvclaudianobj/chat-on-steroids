// Production renderer and real Chromium layout/input; synthetic data only.
// Mixed mode (2.1.49.3): a ChatGPT web chat's header shows "Enable mixed mode" and the active-engine
// indicator; the button opens the configuration as a modal with three default steps (the other main
// engines), a scrolling body between a sticky header and a sticky Save/Cancel footer, and room to add,
// reorder and remove steps, at 1180x760 and at a smaller 900x600 window.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const root = process.env.COS_UI_ROOT || path.resolve(__dirname, '..');
const output = path.resolve(process.env.COS_UI_OUTPUT || path.join(root, '.tmp', 'mixed-mode-ui'));
const { fixtureConfigSource, BENIGN_RENDERER_ERRORS } = require(path.join(root, 'scripts/fixtures/app-defaults.cjs'));
fs.rmSync(path.join(output, 'profile'), { recursive: true, force: true });
app.setPath('userData', path.join(output, 'profile')); app.disableHardwareAcceleration();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let server, win;
const fixture = `(() => {
 try{localStorage.setItem('cos.ui.language','en');}catch{}
 const old=window.api,ok=data=>Promise.resolve({ok:true,data:structuredClone(data)});
 const row=id=>({id,ownedBy:'openai',modality:'chat',favorite:false,recent:false,availability:null});
 window.mixedFixture={saved:[]};
 const methods={
  getState:async()=>{const r=await old.getState();r.data.config=fixtureMerge(fixtureDefaults,r.data.config);r.data.config.ui={...r.data.config.ui,language:'en',theme:'dark'};return r;},
  apiChatEngines:()=>ok([{id:'cliproxy',label:'CLIProxy',available:true,enabled:true,detail:'',terminal:null},
   {id:'opencode',label:'OpenCode',available:true,enabled:true,detail:'',terminal:'live'},
   {id:'codex',label:'Codex',available:true,enabled:true,detail:'',terminal:'live'},
   {id:'claude',label:'Claude Code',available:false,enabled:true,detail:'Claude Code is not signed in',terminal:'handover'}]),
  apiChatModels:(_q,_o,_l,_r,engine)=>ok({models:[row(engine+'-default-model'),row(engine+'-large')],total:2}),
  apiChatMixedGet:()=>ok(null),
  apiChatMixedSet:(_id,value)=>{window.mixedFixture.saved.push(value);return ok(value);}
 };
 window.api=new Proxy(methods,{get:(target,key)=>key in target?target[key]:old[key]});
})();`;
app.whenReady().then(async () => {
  const { createServer } = await import('vite');
  server = await createServer({ configFile:false, root:path.join(root,'src/renderer'), cacheDir:path.join(output,'vite'), logLevel:'error',
    resolve:{alias:{'@phosphor-icons/web':path.join(root,'node_modules/@phosphor-icons/web/src')}},
    server:{host:'127.0.0.1',port:0,fs:{allow:[root,fs.realpathSync(path.join(root,'node_modules/@phosphor-icons/web/src'))]}},
    plugins:[{name:'mixed-mode-ui-fixture',transformIndexHtml:html=>html.replace('</head>','<script src="/timeline-fixture.js"></script></head>'),
      configureServer(vite){vite.middlewares.use((req,res,next)=>{if(req.url!=='/timeline-fixture.js')return next();res.setHeader('Content-Type','text/javascript');res.end(fixtureConfigSource()+fs.readFileSync(path.join(root,'scripts/fixtures/composer-ui.js'),'utf8')+fixture);});}}] });
  await server.listen();
  win = new BrowserWindow({show:false,width:1180,height:760,useContentSize:true,webPreferences:{sandbox:true,offscreen:true,backgroundThrottling:false}});
  const errors=[];
  win.webContents.on('console-message',e=>{if(e.level==='error'&&!BENIGN_RENDERER_ERRORS.includes(e.message))errors.push(e.message);});
  const js=code=>win.webContents.executeJavaScript(code);
  const until=async expression=>{for(const deadline=Date.now()+15000;Date.now()<deadline;){if(await js(expression))return;await pause(40);}throw new Error('Timed out: '+expression);};
  const settle=async()=>{await js(`document.getAnimations().forEach(a=>{if(a.effect.getTiming().iterations!==Infinity)a.finish()})`);await pause(220);};
  const capture=async name=>{await settle();fs.mkdirSync(output,{recursive:true});fs.writeFileSync(path.join(output,name),(await win.webContents.capturePage()).toPNG());};
  const inView=selector=>`(()=>{const n=document.querySelector('${selector}');if(!n)return false;const r=n.getBoundingClientRect();return r.width>0&&r.height>0&&r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth;})()`;
  await win.loadURL(server.resolvedUrls.local[0]);
  await until(`!!document.querySelector('.sess[data-id="composer-preview"]')`);
  win.show(); win.focus(); win.webContents.focus(); await pause(100);
  await js(`document.querySelector('.sess[data-id="composer-preview"] .sess-top, .sess[data-id="composer-preview"]').click()`);
  await until(`document.getElementById('chatMixedMode')&&!document.getElementById('chatMixedMode').hidden`);
  assert.equal(await js(`document.getElementById('chatMixedMode').textContent`),'Enable mixed mode');
  assert.equal(await js(`document.getElementById('chatMixedIndicator').textContent`),'Active engine: ChatGPT web');
  assert.equal(await js(`!!document.querySelector('.api-chat-mixed')`),false,'No configuration panel inside the chat screen');
  await capture('mixed-mode-header.png');
  for (const [width,height] of [[1180,760],[900,600]]) {
    win.setContentSize(width,height); await pause(250);
    await js(`document.getElementById('chatMixedMode').click()`);
    await until(`document.querySelector('dialog.mixed-mode-dialog')?.open===true`);
    const first=width===1180;
    await until(`document.querySelectorAll('.mixed-step').length===${first?2:5}`);
    if (first) {
      assert.deepEqual(await js(`[...document.querySelectorAll('.mixed-step select[aria-label="Engine"]')].map(s=>s.value)`),['codex','opencode'],'Defaults: the other available main engines');
      await until(`[...document.querySelectorAll('.mixed-step-toggle')].every(b=>!b.textContent.endsWith('Select a model'))`);
      await capture('mixed-mode-defaults.png');
    }
    for (let i=0;i<(first?4:1);i++) await js(`document.querySelector('.mixed-mode-add').click()`);
    await js(`document.querySelectorAll('.mixed-step-toggle[aria-expanded="false"]').forEach(b=>b.click())`);
    await until(`document.querySelectorAll('.mixed-step').length===6`);
    for (const selector of ['.mixed-mode-save','.mixed-mode-add','.mixed-mode-head h2']) assert.equal(await js(inView(selector)),true,selector+' stays on screen at '+width+'x'+height);
    assert.equal(await js(`(()=>{const b=document.querySelector('.mixed-mode-body');return b.scrollHeight>b.clientHeight;})()`),true,'The body scrolls');
    assert.equal(await js(`document.documentElement.scrollWidth<=innerWidth`),true,'No horizontal overflow');
    await js(`document.querySelector('.mixed-mode-body').scrollTop=1e6`);
    await capture(`mixed-mode-${width}x${height}.png`);
    await js(`document.querySelectorAll('.mixed-step')[1].querySelector('[aria-label="Move step up"]').click()`);
    await js(`document.querySelectorAll('.mixed-step')[5].querySelector('[aria-label="Remove step"]').click()`);
    await until(`document.querySelectorAll('.mixed-step').length===5`);
    await js(`document.querySelector('.mixed-mode-save').click()`);
    await until(`!document.querySelector('dialog.mixed-mode-dialog')`);
  }
  const saved=await js(`window.mixedFixture.saved`);
  assert.equal(saved.length,2);
  assert.equal(saved[0].steps.length,5);
  assert.equal(saved[0].steps[0].engine,'opencode','Reordered before saving');
  assert.deepEqual(errors,[]);
  console.log('PASS: Mixed mode opens from the chat header as a modal with default steps, scrolls with Save/Add on screen at 1180x760 and 900x600, and saves added, reordered and removed steps');
  win.destroy();await server.close();app.exit(0);
}).catch(async error=>{fs.mkdirSync(output,{recursive:true});if(win&&!win.isDestroyed())fs.writeFileSync(path.join(output,'failure.png'),(await win.webContents.capturePage()).toPNG());console.error(error);await server?.close();app.exit(1);});
