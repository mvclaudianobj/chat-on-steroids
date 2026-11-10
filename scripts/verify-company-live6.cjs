// COMPANY-LIVE3: real copied sessions, isolated Electron, synthetic MarksPanel login.
// No production writes, no real provider/worker connections, private screenshots only.
const {app,BrowserWindow,safeStorage}=require('electron');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const assert=require('node:assert/strict');
const {buildSync}=require('esbuild');
const root=path.resolve(__dirname,'..');
const phase=process.env.COS_LIVE6_PHASE==='after'?'after':'before';
const chairs=process.env.COS_LIVE6_CHAIRS==='20'?20:10;
const width=chairs===20?1120:1780;
const output=path.resolve(root,'../.private/evidence-company-live3/part6',phase);
const source=path.join(os.homedir(),'.config/chat-on-steroids');
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'marks-company-live3-'));
const {fixtureConfigSource}=require('./fixtures/app-defaults.cjs');
const {installPetMarkspanelLogin}=require('./fixtures/pet-markspanel-login.cjs');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Sustained measurement of this isolated Electron app (all child processes).
// No interaction or IPC refresh is injected during the 25-second idle window.
async function idleCpuSample(){
  const samples=[];const started=Date.now();
  for(let i=0;i<25;i++){
    await pause(1000);
    const metrics=app.getAppMetrics();
    samples.push({cpuPercent:metrics.reduce((sum,row)=>sum+Math.max(0,row.cpu.percentCPUUsage||0),0),
      processCount:metrics.length});
  }
  const sorted=samples.map(sample=>sample.cpuPercent).sort((a,b)=>a-b);
  const round=value=>Math.round(value*100)/100;
  return {durationSeconds:round((Date.now()-started)/1000),samples:samples.length,
    cpuMeanPercent:round(sorted.reduce((a,b)=>a+b,0)/sorted.length),
    cpuP95Percent:round(sorted[Math.ceil(sorted.length*.95)-1]),
    cpuMaxPercent:round(sorted.at(-1)),maxProcessCount:Math.max(...samples.map(row=>row.processCount)),
    note:'Whole Electron process family in a dev copy, 25 one-second samples; not production CPU'};
}
let server,window;
fs.chmodSync(profile,0o700);
for(const name of ['sessions','company','config.json']){
  const src=path.join(source,name),stat=fs.lstatSync(src);
  assert.equal(stat.isSymbolicLink(),false,'No source symlinks allowed');
  if(name==='sessions'){
    const dest=path.join(profile,name);
    fs.mkdirSync(dest,{mode:0o700});
    let vanished=0;
    for(const entry of fs.readdirSync(src,{withFileTypes:true})){
      if(!entry.isDirectory())continue;
      try{fs.cpSync(path.join(src,entry.name),path.join(dest,entry.name),
        {recursive:true,preserveTimestamps:true});}
      catch(error){if(error?.code!=='ENOENT')throw error;vanished++;}
    }
    if(vanished)console.log('COMPANY_LIVE6_COPY_RACE',{vanished});
  }else fs.cpSync(src,path.join(profile,name),{recursive:stat.isDirectory(),preserveTimestamps:true});
}
app.setPath('userData',profile);
app.setAppPath(root);
app.disableHardwareAcceleration();
app.on('window-all-closed',()=>{});
const loginAssert=installPetMarkspanelLogin({app,BrowserWindow,safeStorage});
const entry=path.join(root,'.tmp/company-live3-store.cjs');
fs.mkdirSync(path.dirname(entry),{recursive:true});
process.once('exit',()=>{
  if(profile.startsWith(path.join(os.tmpdir(),'marks-company-live3-')))
    fs.rmSync(profile,{recursive:true,force:true});
  fs.rmSync(entry,{force:true});
});
buildSync({stdin:{contents:[
  "export {initSessionStore,indexedSessions} from './src/main/session/store.ts';",
  "export {initCompanyStore} from './src/main/company-store.ts';",
  "export {companySnapshotSchema} from './src/shared/company.ts';",
  "export {reconcileCompanyChats,companyLinkedSessions} from './src/main/company-live.ts';",
  "export {initializeCompanyObservability,createCompanyObserver} from './src/main/company-observability.ts';",
  "export {initSecretsPath} from './src/main/secrets.ts';",
  "export {requireMarkspanelLogin} from './src/main/markspanel-auth.ts';"
].join('\n'),resolveDir:root},outfile:entry,bundle:true,platform:'node',format:'cjs',packages:'external',external:['electron'],logLevel:'error'});
const logic=require(entry);
try{
  const sourceState=JSON.parse(fs.readFileSync(path.join(profile,'company/company.json'),'utf8'));
  const validation=logic.companySnapshotSchema.safeParse(sourceState);
  if(!validation.success)console.error('COMPANY_LIVE3_SCHEMA_DIAGNOSTIC',
    JSON.stringify(validation.error.issues.map(issue=>({path:issue.path.join('.'),code:issue.code,
      keys:issue.code==='unrecognized_keys'?issue.keys:undefined}))));
}catch(error){console.error('COMPANY_LIVE3_SCHEMA_DIAGNOSTIC','unavailable: '+(error?.code??'parse'));}
logic.initSessionStore(profile);
logic.initCompanyStore(profile);
logic.initializeCompanyObservability(profile);
logic.initSecretsPath(profile);
const loginPreload=path.join(profile,'markspanel-login.cjs');
buildSync({entryPoints:[path.join(root,'src/preload/markspanel-login.ts')],outfile:loginPreload,bundle:true,platform:'node',format:'cjs',external:['electron'],logLevel:'error'});
async function measureLayout(view){
  const value=await window.webContents.executeJavaScript(`(()=>{
    const root=${JSON.stringify(view)}==='office'?document.getElementById('companyOffice'):document.getElementById('companyRpg');
    const elements=[...root.querySelectorAll(${JSON.stringify(view)}==='office'?'.company-desk[data-seat],.company-rest-worker[data-seat]':'.company-rpg-actor')];
    const rects=elements.map(el=>({seat:el.dataset.seat,x:el.getBoundingClientRect().x,y:el.getBoundingClientRect().y,w:el.getBoundingClientRect().width,h:el.getBoundingClientRect().height}));
    let overlaps=0,overflow=0;
    rects.forEach((a,i)=>{const node=elements[i],parent=node.closest(${JSON.stringify(view)}==='office'?'.company-room':'.company-rpg-room');const room=parent?.getBoundingClientRect();
      if(room&&(a.x<room.x-2||a.x+a.w>room.right+2||a.y<room.y-2||a.y+a.h>room.bottom+2))overflow++;
      rects.slice(i+1).forEach(b=>{if(Math.min(a.x+a.w,b.x+b.w)-Math.max(a.x,b.x)>2&&Math.min(a.y+a.h,b.y+b.h)-Math.max(a.y,b.y)>2)overlaps++;});
    });
    return {actorCount:root.querySelectorAll('.company-rpg-actor').length,seatCount:elements.length,
      deskSlots:root.querySelector('[data-room-key="common:desks"]')?.querySelectorAll('.company-rpg-slot[data-slot-seat]').length??0,
      sharedRoomSlots:root.querySelectorAll('.company-rpg-slot[data-slot-seat]').length,
      overlaps,overflow,scrollWidth:root.scrollWidth,clientWidth:root.clientWidth};
  })()` ).catch(error=>{throw Error('Layout measure '+view+': '+error.message);});
  return value;
}
async function main(){
  const catalog=await logic.indexedSessions(),company=await logic.reconcileCompanyChats();
  const links=logic.companyLinkedSessions(company,catalog);
  assert.equal(company.demo,false);
  assert.equal(company.company.seats.length,10);
  assert.ok(company.company.seats.every(seat=>links[seat]?.conversationId));
  assert.ok(company.requests.length>=10);
  const observation=await logic.createCompanyObserver().snapshot(Date.now(),false);
  const suggestions=Object.fromEntries(company.company.seats.map(seat=>[seat,{sessionId:links[seat].id,conversationId:links[seat].conversationId}]));
  const initial={...company,suggestedChatBindings:suggestions,company:{...company.company,seats:Array.from({length:chairs},(_,i)=>'marks'+(i+1)),seatCount:chairs}};
  // 10 copied real seats + 10 unverified synthetic capacity seats. Never invent live workers.
  assert.equal(initial.company.seats.length,chairs);
  const target='marks5';
  const fixture=`(() => {
    localStorage.setItem('cos.ui.language','en');
    const original=window.api,ok=data=>Promise.resolve({ok:true,data:structuredClone(data)});
    const initial=${JSON.stringify(initial)},baseline=${JSON.stringify(observation)};
    let phase='baseline';
    const states={working:'working',approval:'approval-wait',review:'review',rest:'unverified'};
    const methods={
      getState:async()=>{const reply=await original.getState();reply.data.config=fixtureMerge(fixtureDefaults,
        {readOnly:true,ui:{language:'en',theme:'dark',autoConnect:false},multiAgent:{enabled:false,recoverAgentTabs:false},goal:{enabled:false}});return reply;},
      company:async request=>request.action==='get'?ok(initial):{ok:false,error:'Read-only real-copy verify'},
      companyObserve:async()=>{const state=structuredClone(baseline);if(phase!=='baseline'){
        const seat=state.seats.find(row=>row.seat==='marks5');
        seat.state=states[phase];seat.source='session';seat.sessionId=${JSON.stringify(links[target].id)};
        seat.observedAt=phase==='rest'?null:Date.now();seat.statusSince=Date.now();seat.error=false;
      }return ok(state);},
      markWhatsNewSeen:()=>ok(null)
    };
    window.api=new Proxy(methods,{get:(target,key)=>key in target?target[key]:original[key]});
    window.live3Verify={setPhase(next){phase=next;window.composerFixture.emit('onSessionChanged',${JSON.stringify(links[target].id)});},get phase(){return phase;}};
  })();`;
  const {createServer}=await import('vite');
  server=await createServer({configFile:false,root:path.join(root,'src/renderer'),cacheDir:path.join(profile,'vite'),logLevel:'error',
    resolve:{alias:{'@phosphor-icons/web':path.join(root,'node_modules/@phosphor-icons/web/src')}},
    server:{host:'127.0.0.1',port:0,fs:{allow:[root,fs.realpathSync(path.join(root,'node_modules/@phosphor-icons/web/src'))]}},
    plugins:[{name:'company-live3-isolated',transformIndexHtml:html=>html.replace('</head>','<script src="/live3-fixture.js"></script></head>'),
      configureServer(vite){vite.middlewares.use((request,response,next)=>{
        if(request.url!=='/live3-fixture.js')return next();
        response.setHeader('Content-Type','text/javascript');
        response.end(fixtureConfigSource()+fs.readFileSync(path.join(root,'scripts/fixtures/composer-ui.js'),'utf8')+fixture);
      });}}]});
  await server.listen();
  const loginUrl=new URL('/markspanel-login.html',server.resolvedUrls.local[0]).toString();
  assert.equal(await logic.requireMarkspanelLogin({loginUrl,preload:loginPreload}),true);
  loginAssert();
  window=new BrowserWindow({show:false,width,height:1120,webPreferences:{sandbox:true,offscreen:true,backgroundThrottling:false}});
  const js=expression=>window.webContents.executeJavaScript(expression).catch(error=>{throw Error('UI expression '+expression.slice(0,90)+' failed: '+error.message);});
  const until=async(expression,subject,ms=15000)=>{for(let end=Date.now()+ms;Date.now()<end;){
    if(await js(expression))return;await pause(70);
  }throw Error('Timeout in isolated Company verify: '+subject);};
  const shot=async name=>{await pause(400);fs.writeFileSync(path.join(output,name),(await window.webContents.capturePage()).toPNG(),{mode:0o600});};
  await window.loadURL(server.resolvedUrls.local[0]);
  await until('Boolean(document.getElementById("sidebarCompany"))','Company sidebar');
  window.show();window.focus();window.webContents.focus();
  await js("document.getElementById('sidebarCompany').click()");
  await until('document.querySelectorAll(".company-ticket").length>=10','real ticket board');
  await shot('01-real-board.png');
  await js("document.getElementById('companyOfficeTab').click()");
  await until('!document.getElementById("companyOffice").hidden','office');
  await shot('live-'+chairs+'.png');
  const layoutOffice=await measureLayout('office');
  await js("document.getElementById('companyRpgTab').click()");
  await until('document.querySelectorAll(".company-rpg-actor").length==='+chairs,'RPG configured chairs');
  await shot('rpg-'+chairs+'.png');
  const layoutRpg=await measureLayout('rpg');
  await js('document.querySelectorAll(".company-rpg-room").forEach(el=>{if(el.dataset.roomKey==="common:desks")el.scrollIntoView({block:"center"})})');
  await shot('rpg-desks-'+chairs+'.png');
  const idleCpu=phase==='after'?await idleCpuSample():null;
  const metrics={phase,chairs,copiedRealSeats:10,fixtureSeats:chairs-10,office:layoutOffice,rpg:layoutRpg,idleCpu};
  fs.writeFileSync(path.join(output,'metrics-'+chairs+'.json'),JSON.stringify(metrics,null,2),{mode:0o600});
  console.log('COMPANY_LIVE6_MEASURE',JSON.stringify(metrics));
  if(phase==='after'){
    assert.equal(layoutRpg.actorCount,chairs);
    assert.equal(layoutRpg.deskSlots,chairs);
    assert.equal(layoutRpg.overlaps,0,'RPG actors overlap');
    assert.equal(layoutOffice.seatCount,chairs);
    assert.equal(layoutOffice.overlaps,0,'Live Company seats overlap');
    assert.equal(layoutOffice.overflow,0,'Live Company seats overflow their room');
    assert.ok(idleCpu.durationSeconds>=20,'CPU sample too short');
  }

}
async function finalize(code){
  try{if(window&&!window.isDestroyed())window.destroy();}catch{}
  try{await server?.close();}catch{}
  assert.ok(profile.startsWith(path.join(os.tmpdir(),'marks-company-live3-')));
  fs.rmSync(profile,{recursive:true,force:true});
  app.exit(code);
}
fs.mkdirSync(output,{recursive:true,mode:0o700});
app.whenReady().then(main).then(()=>finalize(0)).catch(async error=>{
  console.error('COMPANY_LIVE3_VERIFY_ERROR',error instanceof Error?error.message:'unknown error');
  await finalize(1);
});
