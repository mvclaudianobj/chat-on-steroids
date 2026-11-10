// Setup's access step in the production renderer: isolated Electron, no tunnel, credentials or user data.
// Checks that the step and Workspace share one set of permission switches, and captures its states.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const { fixtureConfigSource } = require('./fixtures/app-defaults.cjs');
const output = path.join(root, 'outputs/setup-access');
app.setPath('userData', path.join(output, 'runtime'));
app.whenReady().then(async () => {
  const { createServer } = await import('vite');
  // Read-only with the historical narrow permissions: what a pre-2.0 config or a recovered settings file loads as.
  const fixture = `
    localStorage.removeItem('cos.ui.language');
    ${fixtureConfigSource()}
    const config = fixtureConfig({
      roots:[{name:'fixture',path:'C:/fixture'}],readOnly:true,
      capabilities:{browse:true,search:true,read:true,metadata:true,create:false,edit:false,move:false,deleteFile:false,command:false,screen:false,control:false,clipboardRead:false,clipboardWrite:false},
      tunnel:{kind:'openai',tunnelId:'',desktopTunnelId:'',binaryPath:''},
      // The isolated fixture has already seen this version: What's New must not
      // hide the access radio card and invalidate a physical-click screenshot.
      ui:{theme:'dark',autoConnect:false,lastSeenVersion:'2.1.30'}
    });
    const state = {config,hasApiKey:false,hasGoalKey:false,resolvedBinary:null,bundledTunnelVersion:null,settingsRecovered:true,
      platform:{family:'windows',desktopAutomation:true},
      status:{state:'disconnected',detail:'',publicUrl:null,localUrl:null,handshakeAt:null,lastRequestAt:null,lastToolCallAt:null,health:null,surfaces:[]},
      bridge:{running:false,port:0,paired:false,present:false,lastSeenAt:null,extensionVersion:null},
      update:{current:'2.1.30',latest:null,stage:'idle',error:null,checkedAt:null}};
    const ok=data=>Promise.resolve({ok:true,data:structuredClone(data)});
    window.saves=[];
    window.remoteDecisions=[];
    window.remoteFixturePending=[];
    window.remoteApprovalsChanged=()=>{};
    window.api = new Proxy({
      getState:()=>ok(state),getLog:()=>ok([]),listProjects:()=>ok([]),
      listSessions:()=>ok({sessions:[],total:0,nextCursor:null,activeId:null,pressure:[],blocked:[]}),
      getSwarm:()=>ok({running:false,runId:null,agents:[],maxWorkers:2,pendingReports:0}),
      getChatModels:()=>ok({state:'unknown',models:[]}),
      remoteHosts:(action,data)=>{
        if(action==='pending') return ok(window.remoteFixturePending);
        if(action==='list') return ok([]);
        if(action==='decide') {
          window.remoteDecisions.push(structuredClone(data));
          window.remoteFixturePending=window.remoteFixturePending.filter(item=>item.id!==data.id);
          window.remoteApprovalsChanged();
          return ok(true);
        }
        return Promise.resolve({ok:false,error:'Fixture does not execute remote commands.'});
      },
      onRemoteApprovalsChanged:listener=>{window.remoteApprovalsChanged=listener;return ()=>{window.remoteApprovalsChanged=()=>{};};},
      saveSettings:patch=>{
        window.saves.push(structuredClone(patch));
        Object.assign(state.config,structuredClone(patch));
        if(!state.config.readOnly) state.settingsRecovered=false;
        return ok(state);
      }
    },{get:(target,key)=>key in target?target[key]:()=>ok(null)});
    await import('/main.ts');
    window.fixtureReady=true;
  `;
  const server = await createServer({configFile:false,root:path.join(root,'src/renderer'),
    server:{host:'127.0.0.1',port:0},plugins:[{name:'setup-access-fixture',configureServer(vite) {
      vite.middlewares.use('/fixture.html',async (_req,res)=>{
        // The page's one script tag, by its exact text: the fixture loads main.ts itself, after the API.
        const entry='<script type="module" src="./main.ts"></script>';
        const page=fs.readFileSync(path.join(root,'src/renderer/index.html'),'utf8');
        if(!page.includes(entry)) throw new Error('index.html no longer loads main.ts as this check expects');
        const html=page.replace(entry,'').replace('</body>','<script type="module">'+fixture+'</script></body>');
        res.setHeader('Content-Type','text/html');res.end(await vite.transformIndexHtml('/fixture.html',html));
      });
    }}]});
  let win;
  try {
    await server.listen();
    win=new BrowserWindow({show:false,width:1100,height:900,webPreferences:{sandbox:true,backgroundThrottling:false}});
    await win.loadURL(server.resolvedUrls.local[0]+'fixture.html');
    const js=code=>win.webContents.executeJavaScript(code);
    const frame=()=>js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    for(let i=0;i<200 && !(await js('!!window.fixtureReady'));i++) await new Promise(resolve=>setTimeout(resolve,25));
    assert.equal(await js('!!window.fixtureReady'),true);
    fs.mkdirSync(output,{recursive:true});
    const capture=async name=>{
      // A hidden window can hold an entrance animation at its first frame, so they are finished here.
      await new Promise(resolve=>setTimeout(resolve,300)); await js('document.getAnimations().forEach(animation=>{if(animation.effect?.getTiming().iterations!==Infinity)animation.finish();})'); await frame();
      fs.writeFileSync(path.join(output,name+'.png'),(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG());
    };
    const nativeClick=async selector=>{
      const point=await js(`(() => {const node=document.querySelector(${JSON.stringify(selector)});node.scrollIntoView({block:'center',inline:'center'});const r=node.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
      await frame();
      const hit=await js(`(() => {const node=document.querySelector(${JSON.stringify(selector)});const r=node.getBoundingClientRect();return node===document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) || node.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})()`);
      assert.equal(hit,true,`Target ${selector} must be actually hittable, not covered by another dialog`);
      win.webContents.sendInputEvent({type:'mouseMove',x:point.x,y:point.y});
      win.webContents.sendInputEvent({type:'mouseDown',button:'left',x:point.x,y:point.y,clickCount:1});
      win.webContents.sendInputEvent({type:'mouseUp',button:'left',x:point.x,y:point.y,clickCount:1});
    };
    const openAccess=`document.querySelector('[data-tab="setup"]').click();document.querySelector('[data-rail-step="access"]').click();document.querySelector('[data-step="access"]').scrollIntoView({block:'start'});`;

    // The assertions read English copy; the fixture otherwise follows this machine's language.
    await js(`document.querySelector('[data-language="en"]').click();${openAccess}`);
    assert.deepEqual(await js(`(() => ({open:document.querySelector('[data-step="access"]').classList.contains('is-open'),
      done:document.querySelector('[data-step="access"]').classList.contains('is-done'),
      chosen:[...document.querySelectorAll('[data-access]')].filter(o=>o.getAttribute('aria-checked')==='true').map(o=>o.dataset.access),
      recovered:!document.getElementById('accessRecovered').hidden}))()`),{open:true,done:true,chosen:['read'],recovered:true});
    // One set of switches, now in Setup: Workspace's own surface, not a copy.
    assert.deepEqual(await js(`(() => ({switches:document.querySelectorAll('[data-cap]').length,
      inSetup:!!document.querySelector('#accessFineSlot > .settings-surface #groups'),
      inWorkspace:!!document.querySelector('.workspace-permissions #groups')}))()`),{switches:13,inSetup:true,inWorkspace:false});
    await capture('read-only-dark');

    // Read-only still finishes the step, and Ready says what is limited and leads back to change it.
    await js(`document.querySelector('[data-rail-step="ready"]').click();document.querySelector('[data-step="ready"]').scrollIntoView({block:'start'})`);
    assert.deepEqual(await js(`(() => ({limited:!document.getElementById('readyLimited').hidden,
      row:document.querySelector('#readyChecks .ready-check.is-limited')?.textContent}))()`),{limited:true,row:'ChatGPT can only read files'});
    await capture('ready-limited-dark');
    await js(`document.getElementById('readyChangeAccess').click()`);
    assert.equal(await js(`document.querySelector('[data-step="access"]').classList.contains('is-open')`),true);

    // The fine control is the Workspace list: turning one switch on saves the same config.
    await js(`document.getElementById('accessFine').open=true;document.getElementById('accessFine').scrollIntoView({block:'start'})`);
    await capture('fine-control-open-dark');

    assert.equal(await js(`document.querySelector('#whatsNewDialog').open`),false,'What\'s New must be closed');
    await js(`window.nativeAccessClickTrusted=false;document.querySelector('[data-access="full"]').addEventListener('click',e=>window.nativeAccessClickTrusted=e.isTrusted,{once:true})`);
    await nativeClick('[data-access="full"]');
    for(let i=0;i<100 && !(await js('window.saves.length'));i++) await new Promise(resolve=>setTimeout(resolve,25));
    const saved=await js('window.saves.at(-1)');
    assert.equal(saved.readOnly,false);
    assert.equal(await js('window.nativeAccessClickTrusted'),true,'Full access must receive real Electron mouse input');
    assert.ok(Object.values(saved.capabilities).every(Boolean),'Full access turns every permission on');
    await frame();
    assert.deepEqual(await js(`(() => ({done:document.querySelector('[data-step="access"]').classList.contains('is-done'),
      chosen:[...document.querySelectorAll('[data-access]')].filter(o=>o.getAttribute('aria-checked')==='true').map(o=>o.dataset.access),
      recovered:!document.getElementById('accessRecovered').hidden,
      command:document.querySelector('[data-cap="command"]').checked}))()`),{done:true,chosen:['full'],recovered:false,command:true});
    await js(`document.querySelector('[data-step="access"]').scrollIntoView({block:'start'})`);
    await capture('full-access-dark');

    // Actual renderer modal driven by the same pending-change callback as the
    // preload IPC. Only synthetic permission data is supplied; no SSH is touched.
    await js(`(() => {window.remoteFixturePending=[{id:'fixture-only-remote',chat:'fixture-chat',host:'fixture-host',command:'echo fixture-only'}];window.remoteApprovalsChanged();})()`);
    for(let i=0;i<100 && !(await js('!!document.querySelector("#remoteApprovalBanner[open]")'));i++) await new Promise(resolve=>setTimeout(resolve,25));
    const remoteProof=await js(`(() => {const dialog=document.querySelector('#remoteApprovalBanner');const r=dialog.getBoundingClientRect();return {open:dialog.open,buttons:[...dialog.querySelectorAll('button')].map(b=>b.textContent),rows:dialog.querySelectorAll('.pane').length,centerX:r.x+r.width/2,centerY:r.y+r.height/2,viewW:innerWidth,viewH:innerHeight,whatsNew:document.querySelector('#whatsNewDialog').open,modal:dialog.matches(':modal')};})()`);
    assert.equal(remoteProof.open,true);
    assert.equal(remoteProof.whatsNew,false);
    assert.equal(remoteProof.modal,true);
    assert.equal(remoteProof.rows,1);
    assert.deepEqual(remoteProof.buttons,['Allow once','Allow in this chat until app exits','Deny']);
    assert.ok(Math.abs(remoteProof.centerX-remoteProof.viewW/2)<8,JSON.stringify(remoteProof));
    assert.ok(Math.abs(remoteProof.centerY-remoteProof.viewH/2)<8,JSON.stringify(remoteProof));
    await capture('remote-approval-centered');
    await nativeClick('#remoteApprovalBanner button:last-of-type');
    for(let i=0;i<100 && !(await js('window.remoteDecisions.length===1'));i++) await new Promise(resolve=>setTimeout(resolve,25));
    assert.deepEqual(await js('window.remoteDecisions'),[{id:'fixture-only-remote',choice:'deny'}]);
    for(let i=0;i<100 && !(await js('!document.querySelector("#remoteApprovalBanner").open'));i++) await new Promise(resolve=>setTimeout(resolve,25));
    assert.equal(await js('document.querySelector("#remoteApprovalBanner").open'),false);
    console.log('Native Electron mouse proof: Full access trusted click, persisted settings; remote modal centered, one synthetic request, Deny routed to fixture IPC.');

    // A switch in the fine control is a Workspace edit: Files and terminal minus delete is custom.
    await js(`document.querySelector('[data-access="files"]').click()`);
    await frame();
    await js(`(() => {const box=document.querySelector('[data-cap="deleteFile"]');box.checked=false;box.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await frame();
    assert.deepEqual(await js(`[...document.querySelectorAll('[data-access]')].filter(o=>o.getAttribute('aria-checked')==='true').map(o=>o.dataset.access)`),[]);
    assert.equal(await js(`document.getElementById('accessNote').textContent`),'Custom permissions, set in Workspace.');

    // Back in Workspace, the same switches are there and show the same state.
    await js(`document.querySelector('[data-tab="home"]').click()`);
    assert.deepEqual(await js(`(() => ({switches:document.querySelectorAll('[data-cap]').length,
      inWorkspace:!!document.querySelector('.workspace-permissions > .settings-surface #groups'),
      deleteFile:document.querySelector('[data-cap="deleteFile"]').checked,
      screen:document.querySelector('[data-cap="screen"]').checked}))()`),{switches:13,inWorkspace:true,deleteFile:false,screen:false});
    await capture('workspace-after');

    // Other widths and languages over the read-only state the step exists for.
    await js(`document.querySelector('[data-access="read"]').click()`);
    await frame();
    for (const [name,width,height,language] of [['read-only-pt-BR-800',800,760,'pt-BR'],['read-only-de-640',640,900,'de'],['read-only-ja-1100',1100,900,'ja']]) {
      win.setContentSize(width,height);
      await js(`document.querySelector('[data-language="${language}"]').click();${openAccess}`);
      await capture(name);
    }
    console.log('Setup access passed: read-only reason, one shared set of switches, Full access and custom saves, Workspace round trip.');
  } finally {
    win?.destroy();await server.close();
  }
  app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});
