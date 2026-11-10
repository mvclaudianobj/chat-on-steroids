// Isolated Electron Chromium screenshot of an image-only clipboard paste.
const {app,BrowserWindow}=require('electron');
const fs=require('fs'),path=require('path'),assert=require('assert/strict');
const root=path.resolve(__dirname,'..'),out=path.join(root,'outputs/paste-image');
const {fixtureConfigSource}=require('./fixtures/app-defaults.cjs');
fs.mkdirSync(out,{recursive:true});
app.setPath('userData',path.join(out,'profile'));
app.disableHardwareAcceleration();
let server,win;
app.whenReady().then(async()=>{
 const {createServer}=await import('vite');
 const fixture=fixtureConfigSource()+fs.readFileSync(path.join(root,'scripts/fixtures/composer-ui.js'),'utf8')+`
 const original=window.api, ok=data=>Promise.resolve({ok:true,data});
 const attachment={id:'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',name:'clipboard.png',size:4,mimeType:'image/png',preview:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ucEAAAAASUVORK5CYII='};
 window.api=new Proxy({
   getState:async()=>{const r=await original.getState();r.data.config=fixtureMerge(fixtureDefaults,r.data.config);return r;},
   hasClipboardImage:()=>ok(false),readClipboardImage:()=>ok(null),
   composerCaptureSupport:()=>ok({enabled:true,reason:null}),
   captureComposerScreen:()=>ok({name:'screen-capture.png',mime:'image/png',bytes:new Uint8Array([137,80,78,71])}),
   dropFiles:()=>ok([attachment])
 },{get:(target,key)=>key in target?target[key]:original[key]});
 `;
 server=await createServer({configFile:false,root:path.join(root,'src/renderer'),cacheDir:path.join(out,'vite'),logLevel:'error',server:{host:'127.0.0.1',port:0,hmr:false,fs:{allow:[root,fs.realpathSync(path.join(root,'node_modules/@phosphor-icons/web/src'))]}},resolve:{alias:{'@phosphor-icons/web':path.join(root,'node_modules/@phosphor-icons/web/src')}},plugins:[{name:'paste-fixture',transformIndexHtml:html=>html.replace('</head>','<script src="/paste-fixture.js"></script></head>'),configureServer(vite){vite.middlewares.use((req,res,next)=>{if(req.url!=='/paste-fixture.js')return next();res.setHeader('Content-Type','text/javascript');res.end(fixture)})}}]});
 await server.listen();win=new BrowserWindow({show:false,width:1200,height:800,webPreferences:{sandbox:true,offscreen:true,backgroundThrottling:false}});
 const js=code=>win.webContents.executeJavaScript(code);
 await win.loadURL(server.resolvedUrls.local[0]);
 for(let i=0;i<160&&!await js('!!document.querySelector("#chatInput") && !!document.querySelector("#pasteImage")');i++)await new Promise(r=>setTimeout(r,50));
 for(let i=0;i<160&&!await js('!!document.querySelector("#sessionList .sess[data-id]")');i++)await new Promise(r=>setTimeout(r,50));
 await js(`document.querySelector('#sessionList .sess[data-id]')?.click()`);
 await new Promise(r=>setTimeout(r,400));
 await js(`document.querySelector('#attachmentMenu').open=true;`);
 await new Promise(r=>setTimeout(r,400));
 assert.equal(await js('document.querySelector("#pasteImage").disabled'),false);
 await js(`document.querySelector('#pasteImage').click()`);
 for(let i=0;i<80&&!await js('document.body.textContent.includes("clipboard") || document.body.textContent.includes("área de transferência")');i++)await new Promise(r=>setTimeout(r,40));
 console.log('warning diagnostics:',await js(`({toast:[...document.querySelectorAll('[role="status"],[role="alert"],.toast')].map(n=>n.textContent?.slice(0,170)).filter(Boolean).slice(-8),pasteEnabled:!document.querySelector('#pasteImage').disabled})`));
 assert.equal(await js('document.body.textContent.includes("No image in the clipboard") || document.body.textContent.includes("Não há imagem na área de transferência")'),true);
 fs.writeFileSync(path.join(out,'empty-clipboard-warning.png'),(await win.webContents.capturePage()).toPNG());
 await js(`document.querySelector('#attachmentMenu').open=true;`);
 await new Promise(r=>setTimeout(r,200));
 assert.equal(await js('document.querySelector("#captureScreen").disabled'),false);
 await js(`document.querySelector('#captureScreen').click()`);
 for(let i=0;i<160&&!await js('document.querySelectorAll("#composerImages .composer-image").length===1');i++)await new Promise(r=>setTimeout(r,50));
 console.log('Electron paste diagnostics:',await js(`({fixture:!!window.composerFixture,selection:document.querySelector('#sessionList .sess.is-sel')?.dataset.id,composer:document.querySelector('#composerImages').innerHTML.slice(0,250),pasteButton:document.querySelector('#pasteImage').disabled,tab:document.querySelector('[data-panel="chat"]')?.className,api:!!window.api.dropFiles})`));
 assert.equal(await js('document.querySelectorAll("#composerImages .composer-image").length'),1);
 await js(`document.querySelector('#attachmentMenu').open=true;`);
 await new Promise(r=>setTimeout(r,400));
 assert.equal(await js('document.querySelector("#pasteImage").disabled'),false);
 fs.writeFileSync(path.join(out,'pasted-attachment.png'),(await win.webContents.capturePage()).toPNG());
 console.log('PASS Electron: empty clipboard warning and direct Capture screen attachment preview; screenshots saved');
 win.destroy();await server.close();app.exit(0);
}).catch(async e=>{console.error(e);if(win&&!win.isDestroyed())fs.writeFileSync(path.join(out,'failure.png'),(await win.webContents.capturePage()).toPNG());await server?.close();app.exit(1)});
