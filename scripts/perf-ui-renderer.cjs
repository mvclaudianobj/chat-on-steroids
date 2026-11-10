// Reproducible renderer performance harness (2.1.50.3). Synthetic data only: its own Electron instance,
// its own temporary userData, no bridge, no provider, never the person's real profile.
//   node scripts/perf-ui-renderer.cjs [--label before] [--seconds 60] [--out report.md] [--profile file.cpuprofile]
// It serves the production renderer through Vite, replaces window.api with an in-page backend of 40
// sessions (four of them ~3200 events: 200-400k tokens, with tool calls and diffs), then for the run time:
//   - pushes `session:changed` ~20 times a second across random sessions and streams text into them,
//   - keeps approval cards on a few chats, switches chats every few seconds and scrolls the timeline.
// --state-rate N models N `state:changed` pushes a second from the main process (default 0; the app's bridge
// reports a change per tool call and tab poll, and before 2.1.50.3 each one was pushed).
// It records main-thread CPU (CDP Performance.getMetrics TaskDuration), long tasks, RSS/heap, DOM nodes,
// time to switch chat, scroll jank, and a CDP CPU profile (top self-time functions).
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const root = path.resolve(__dirname, '..');
const arg = (name, fallback) => { const at = process.argv.indexOf('--' + name); return at > 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback; };
const label = arg('label', 'run'), seconds = Number(arg('seconds', '60'));
const STATE_RATE = Number(arg('state-rate', '0')), SESSIONS_N = Number(arg('sessions', '40')), reportPath = arg('out', ''), profilePath = arg('profile', '');
const { withoutScripts } = require('./ui-check-page.cjs');
const { fixtureConfigSource } = require('./fixtures/app-defaults.cjs');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'marks-perf-userdata-'));
app.setPath('userData', userData);
app.commandLine.appendSwitch('remote-debugging-port', arg('port', '0')); // our own instance only
app.disableHardwareAcceleration();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const rssOf = pid => { try { return Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) / 1024; } catch { return 0; } };

const fixtureSource = () => `
${fixtureConfigSource()}
const config = fixtureConfig({ roots:[{name:'fixture',path:'C:/fixture'}], readOnly:true, capabilities:{read:true,browse:true},
  tunnel:{kind:'openai',tunnelId:'',desktopTunnelId:'',binaryPath:''}, ui:{theme:'dark',autoConnect:false},
  sessions:{record:true,retainDays:30,advisoryTokens:300000,limitTokens:400000}, compaction:{auto:true,autoTokens:300000},
  multiAgent:{enabled:false,maxWorkers:2}, goal:{enabled:false,model:'fixture',reasoning:'default',prompt:'Fixture'} });
const state = {config,hasApiKey:false,hasGoalKey:false,resolvedBinary:null,status:{state:'disconnected',surfaces:[]},
  bridge:{running:false,paired:false,present:false},update:{current:'fixture',latest:null,stage:'idle'}};
const SESSIONS=${SESSIONS_N}, LONG=[0,1,2,3], NOW=Date.now();
let rng=12345; const rand=()=>{rng=(rng*1103515245+12345)&0x7fffffff;return rng/0x7fffffff;};
const text=value=>({text:value,truncated:false,chars:value.length});
const para=(n)=>('Recorded reasoning about the module, its callers and the invariant that must hold. \`const x = compute(items)\` returns **sorted** rows. ').repeat(n);
const markdown=(i)=>'## Step '+i+'\\n\\n'+para(6)+'\\n\\n- first point '+i+'\\n- second point with \`inline code\`\\n- third point\\n\\n\`\`\`ts\\nexport function f'+i+'(a: number) {\\n  return a * '+i+';\\n}\\n\`\`\`\\n\\n| a | b |\\n|---|---|\\n| '+i+' | '+(i*2)+' |\\n';
const makeEvents=(id,count)=>{
  const events=[];let seq=0;const add=e=>{seq++;events.push({seq,time:NOW-(count-seq)*1000,source:'extension',...e});};
  add({kind:'session_start',conversationId:'conv-'+id,title:'Chat '+id});
  for(let turn=0;events.length<count;turn++){
    const turnId='t-'+id+'-'+turn;
    add({kind:'user_message',turnId,messageId:'u-'+id+'-'+turn,message:text('Question '+turn+' of '+id+'. '+para(8))});
    add({kind:'turn_start',turnId});
    for(let k=0;k<6;k++){
      const changes=k%3===0?[{path:'src/mod'+k+'.ts',added:12+k,removed:3,approximate:false}]:undefined;
      add({kind:'tool_call',source:'mcp',turnId,call:{callId:'c-'+id+'-'+turn+'-'+k,tool:k%3===0?'apply_patch':'exec_command',
        attribution:'request_id',requestId:'r',conversationId:'conv-'+id,attributionMethod:'request_id',
        args:text(JSON.stringify({cmd:'rg -n pattern src',workdir:'/work'})),
        result:text(k%3===0?'Edited src/mod'+k+'.ts\\n'+('+ added line of code here\\n- removed line of code\\n').repeat(60):'Output line of a command run\\n'.repeat(60)),
        outcome:'ok',durationMs:120,summary:{kind:k%3===0?'edit':'read',title:(k%3===0?'Edited ':'Ran ')+'src/mod'+k+'.ts',tone:'neutral'},changes}});
      add({kind:'page_tool',turnId,messageId:'p-'+id+'-'+turn+'-'+k,label:'Inspected file '+k});
    }
    add({kind:'assistant_message',turnId,messageId:'a-'+id+'-'+turn,message:text(markdown(turn)),state:'final',final:true});
    add({kind:'turn_end',turnId,outcome:'completed'});
  }
  return events;
};
const store=new Map();
const summaries=[];
for(let n=0;n<SESSIONS;n++){
  const id='perf-'+n, long=LONG.includes(n), count=long?3200:40+Math.floor(rand()*260);
  const events=makeEvents(id,count);
  // The last assistant message carries END-<id> so a switch can prove the tail rendered.
  for(let i=events.length-1;i>=0;i--) if(events[i].kind==='assistant_message'){events[i].message=text('Final answer END-'+id);break;}
  store.set(id,events);
  summaries.push({id,title:'Chat '+n+(long?' (long transcript)':''),conversationId:'conv-'+id,chatIds:['conv-'+id],startedAt:NOW-3600e3*(n+1),
    updatedAt:NOW-n*60e3,endedAt:null,events:events.length,userMessages:Math.floor(events.length/16),toolCalls:Math.floor(events.length/2),
    lastToolCallAt:null,estimatedTokens:long?320000:2000+Math.floor(rand()*8000),contextTokens:long?250000:1500,errors:0,lastHandoffId:null,
    lastTurnOutcome:null,activeTurnId:null,agents:[],origin:null});
}
const byId=id=>summaries.find(s=>s.id===id);
const approval=['conv-perf-5','conv-perf-9','conv-perf-12','conv-perf-30'];
window.perf={state,reads:{},store,summaries,bytesRead:0,frames:[],longtasks:[]};
const ok=data=>Promise.resolve({ok:true,data});
const count=name=>{window.perf.reads[name]=(window.perf.reads[name]||0)+1;};
const detail=(id,o={})=>{
  const all=store.get(id)||[];const pos=e=>e.origin??e.seq;let list;
  if(o.from!==undefined){list=all.filter(e=>e.seq>=o.from).slice(0,o.limit||30);}
  else if(o.after!==undefined){list=all.filter(e=>pos(e)>o.after).slice(0,o.limit||30);}
  else{list=all.filter(e=>o.before===undefined||pos(e)<o.before).slice(-(o.limit||30));}
  const body={summary:byId(id),total:all.length,events:structuredClone(list),nextFrom:list.reduce((n,e)=>Math.max(n,e.seq+1),o.from??0)};
  window.perf.bytesRead+=JSON.stringify(body).length;return body;
};
window.changed=null;
window.api=new Proxy({
  getState:()=>ok(structuredClone(state)),getLog:()=>ok([]),listProjects:()=>ok([]),
  listSessions:(o={})=>{count('listSessions');const rows=summaries.slice().sort((a,b)=>b.updatedAt-a.updatedAt);
    const start=o.cursor?Number(o.cursor):0,page=rows.slice(start,start+(o.limit||60));
    return ok(structuredClone({sessions:page,total:rows.length,nextCursor:start+page.length<rows.length?String(start+page.length):null,
      activeId:null,pressure:[],blocked:[],recoveryStopped:[],trusted:[],approval,approvalNotice:[]}));},
  getSession:(id,o)=>{count('getSession');return ok(detail(id,o||{}));},
  turnTraces:()=>{count('turnTraces');return ok({});},
  getSessionControls:()=>ok({automation:'off',objective:'',blocked:'',job:null}),
  listInputs:()=>ok([]),runningTools:()=>ok([]),listPausedHelpers:()=>ok([]),
  onSessionChanged:listener=>{window.changed=listener;return()=>{}},
  onStateChanged:listener=>{window.stateChanged=listener;return()=>{}},
  getSwarm:()=>ok({running:false,agents:[],pendingReports:0}),getChatModels:()=>ok({state:'unknown',models:[]})
},{get:(target,key)=>key in target?target[key]:(...a)=>{count('other');return ok(null);}});
// The "live" side: bump a session (as a recorded event would) and push the change.
window.perf.tick=(id)=>{const s=byId(id);const events=store.get(id);const seq=events.length+1;
  events.push({seq,time:Date.now(),source:'extension',kind:'progress',progressId:'live-'+seq,message:text('Streaming commentary live '+id+' '+seq+' '+para(2))});
  s.events=events.length;s.updatedAt=Date.now();};
try{new PerformanceObserver(list=>{for(const e of list.getEntries())window.perf.longtasks.push(Math.round(e.duration));}).observe({entryTypes:['longtask']});}catch{}
await import('/main.ts');
window.fixtureReady=true;
`;

app.whenReady().then(async () => {
  const { createServer } = await import('vite');
  const cacheDir = path.join(userData, 'vite');
  const server = await createServer({ configFile: false, root: path.join(root, 'src/renderer'), cacheDir, logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false }, plugins: [{ name: 'perf-fixture', configureServer(vite) {
      vite.middlewares.use('/fixture.html', async (_req, res) => {
        const html = withoutScripts(fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8'))
          .replace('</body>', '<script type="module">' + fixtureSource() + '</script></body>');
        res.setHeader('Content-Type', 'text/html'); res.end(await vite.transformIndexHtml('/fixture.html', html));
      });
    } }] });
  let win;
  const fail = async error => { console.error(error.stack || error); try { win?.destroy(); await server.close(); } catch {} fs.rmSync(userData, { recursive: true, force: true }); app.exit(1); };
  try {
    await server.listen();
    win = new BrowserWindow({ show: false, width: 1400, height: 900, webPreferences: { sandbox: true, offscreen: true, backgroundThrottling: false } });
    const errors = [];
    win.webContents.on('console-message', e => { if (e.level === 'error') errors.push(e.message.slice(0, 200)); });
    const js = code => win.webContents.executeJavaScript(code);
    const dbg = win.webContents.debugger; dbg.attach('1.3');
    const cdp = (m, p) => dbg.sendCommand(m, p);
    await win.loadURL(server.resolvedUrls.local[0] + 'fixture.html');
    const until = async (predicate, ms = 30000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await js(predicate)) return; await pause(40); } throw new Error('Timed out: ' + predicate + ' errors ' + JSON.stringify(errors.slice(0, 3))); };
    await until('window.fixtureReady && document.querySelectorAll("#sessionList [data-id]").length>=10');
    if (SESSIONS_N > 60) { for (let i = 0; i < 12; i++) { await js(`(()=>{const l=document.getElementById('sessionList');l.scrollTop=l.scrollHeight;document.querySelectorAll('.show-more,.project-show-more,[data-more]').forEach(b=>b.click());})()`); await pause(150); } }
    await cdp('Performance.enable'); await cdp('Profiler.enable'); await cdp('Profiler.setSamplingInterval', { interval: 1000 });
    const metrics = async () => Object.fromEntries((await cdp('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
    const pid = win.webContents.getOSProcessId();
    const switches = [], jank = []; let current = 'perf-0';
    const open = async id => { // click the row, wait until the tail marker is painted
      const t0 = Date.now(); current = id;
      await js(`document.querySelector('#sessionList [data-id="${id}"]')?.click()`);
      try { await until(`(t=>t.includes('END-${id}')||t.includes('live ${id} '))(document.getElementById('timeline').textContent)`, 20000); switches.push({ id, ms: Date.now() - t0 }); }
      catch { switches.push({ id, ms: -1 }); }
    };
    const scrollTest = () => js(`new Promise(resolve=>{const pane=document.getElementById('chatBody');const deltas=[];let last=performance.now(),n=0,dir=-1;
      (function step(){const t=performance.now();deltas.push(t-last);last=t;pane.scrollTop+=dir*220;if(++n%40===0)dir=-dir;
      if(n<240)requestAnimationFrame(step);else resolve({frames:deltas.length,over50:deltas.filter(d=>d>50).length,over100:deltas.filter(d=>d>100).length,worst:Math.round(Math.max(...deltas))});})();})`);
    const start = await metrics(); const wall0 = Date.now();
    await js('window.perf.longtasks.length=0');
    await cdp('Profiler.start');
    const ids = Array.from({ length: SESSIONS_N }, (_, n) => 'perf-' + n);
    const driver = process.argv.includes('--idle') ? 0 : setInterval(() => { // ~20 session:changed per second across random sessions
      js(`(()=>{const ids=${JSON.stringify(ids)};for(let i=0;i<3;i++){const id=i===0?${JSON.stringify(current)}:ids[Math.floor(Math.random()*ids.length)];window.perf.tick(id);window.changed({sessionIds:[id]});}window.perf.n=(window.perf.n||0)+1;if(window.stateChanged&&${STATE_RATE}>0&&window.perf.n%${Math.max(1, Math.round(6.67 / (STATE_RATE || 1)))}===0)window.stateChanged(structuredClone(window.perf.state));})()`).catch(() => {});
    }, 150);
    const end = wall0 + seconds * 1000; let step = 0;
    if (process.argv.includes('--idle')) { await open('perf-0'); await pause(Math.max(0, end - Date.now())); }
    while (Date.now() < end) {
      const visible = await js(`[...document.querySelectorAll('#sessionList [data-id]')].map(r=>r.dataset.id)`);
      const pickFrom = (step % 2 === 0 ? visible.filter(v => ['perf-0','perf-1','perf-2','perf-3'].includes(v)) : []);
      const pool = pickFrom.length ? pickFrom : visible;
      await open(pool[(step++ * 7) % pool.length]);
      await pause(1500);
      if (step % 2 === 0) jank.push(await scrollTest());
      await pause(1500);
    }
    clearInterval(driver);
    const wall = (Date.now() - wall0) / 1000; const stop = await metrics();
    const profile = (await cdp('Profiler.stop')).profile;
    const dom = await js(`({nodes:document.getElementsByTagName('*').length,timelineRows:document.querySelectorAll('#timeline > *').length,sessionRows:document.querySelectorAll('#sessionList [data-id]').length,
      longtasks:window.perf.longtasks.slice(),reads:window.perf.reads,bytes:window.perf.bytesRead})`);
    const appMetrics = app.getAppMetrics().find(m => m.pid === pid);
    const rssMb = rssOf(pid);
    const self = new Map(); const byId = new Map(profile.nodes.map(n => [n.id, n]));
    const dts = profile.timeDeltas; let total = 0;
    profile.samples.forEach((id, i) => { const dt = dts[i] || 0; total += dt; const cf = byId.get(id).callFrame;
      const key = `${cf.functionName || '(anonymous)'} ${cf.url.replace(/^.*\/src\/renderer\//, '').replace(/\?.*$/, '')}:${cf.lineNumber + 1}`;
      self.set(key, (self.get(key) || 0) + dt); });
    const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => ({ fn: k, ms: Math.round(v / 1000), pct: +(100 * v / total).toFixed(1) }));
    const cpuPct = +(100 * (stop.TaskDuration - start.TaskDuration) / wall).toFixed(1);
    const sw = switches.filter(s => s.ms >= 0).map(s => s.ms).sort((a, b) => a - b);
    const result = {
      label, sessions: SESSIONS_N, seconds: +wall.toFixed(1), cpuPct, scriptPct: +(100 * (stop.ScriptDuration - start.ScriptDuration) / wall).toFixed(1),
      layoutPct: +(100 * (stop.LayoutDuration - start.LayoutDuration) / wall).toFixed(1), stylePct: +(100 * (stop.RecalcStyleDuration - start.RecalcStyleDuration) / wall).toFixed(1),
      longTasks: dom.longtasks.length, longTasksOver200: dom.longtasks.filter(d => d > 200).length, longTaskWorstMs: Math.max(0, ...dom.longtasks), longTaskTotalMs: dom.longtasks.reduce((a, b) => a + b, 0),
      rssMb: +rssMb.toFixed(0), workingSetMb: appMetrics ? +(appMetrics.memory.workingSetSize / 1024).toFixed(0) : null, jsHeapMb: +(stop.JSHeapUsedSize / 1048576).toFixed(0),
      domNodes: dom.nodes, cdpNodes: stop.Nodes, timelineRows: dom.timelineRows, sessionRows: dom.sessionRows,
      switchCount: switches.length, switchFailed: switches.filter(s => s.ms < 0).length, switchMedianMs: sw[Math.floor(sw.length / 2)] ?? null, switchWorstMs: sw.at(-1) ?? null, switches,
      scroll: { runs: jank.length, frames: jank.reduce((a, j) => a + j.frames, 0), over50: jank.reduce((a, j) => a + j.over50, 0), over100: jank.reduce((a, j) => a + j.over100, 0), worstMs: Math.max(0, ...jank.map(j => j.worst)) },
      reads: dom.reads, mbRead: +(dom.bytes / 1048576).toFixed(1), rendererErrors: errors.slice(0, 5), topSelf: top
    };
    if (profilePath) fs.writeFileSync(profilePath, JSON.stringify(profile));
    const md = [`# Renderer perf harness: ${label}`, '', '```json', JSON.stringify(result, null, 1), '```', ''].join('\n');
    if (reportPath) { fs.mkdirSync(path.dirname(reportPath), { recursive: true }); fs.writeFileSync(reportPath, md); }
    console.log(JSON.stringify({ ...result, switches: undefined, topSelf: top.slice(0, 14) }, null, 1));
    win.destroy(); await server.close(); fs.rmSync(userData, { recursive: true, force: true }); app.exit(0);
  } catch (error) { await fail(error); }
});
